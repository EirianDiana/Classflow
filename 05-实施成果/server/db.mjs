import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 课脉 ClassFlow 本地事实源（SQLite）。
 * 所有课堂数据（名单、出勤、弹幕、题目、答卷、点名、AI 答疑、审计、归档作业）均落在此库。
 */
export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS classrooms (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  code         TEXT NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token        TEXT PRIMARY KEY,
  role         TEXT NOT NULL CHECK (role IN ('teacher', 'student')),
  classroom_id TEXT,
  student_id   TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS students (
  id           TEXT PRIMARY KEY,
  classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  student_no   TEXT NOT NULL,
  name         TEXT NOT NULL,
  major        TEXT NOT NULL DEFAULT '未填写',
  attendance   TEXT NOT NULL DEFAULT '正常'
                 CHECK (attendance IN ('正常', '请假', '缺勤', '迟到', '早退', '其他')),
  note         TEXT NOT NULL DEFAULT '',
  device_fp    TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  UNIQUE (classroom_id, student_no)
);
CREATE INDEX IF NOT EXISTS idx_students_room ON students(classroom_id, student_no);

CREATE TABLE IF NOT EXISTS import_batches (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id  TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  ok_count      INTEGER NOT NULL,
  skipped_count INTEGER NOT NULL,
  issues_json   TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  student_id   TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  content      TEXT NOT NULL,
  hidden       INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  warned       INTEGER NOT NULL DEFAULT 0 CHECK (warned IN (0, 1)),
  warn_reason  TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(classroom_id, id);

CREATE TABLE IF NOT EXISTS questions (
  id           TEXT PRIMARY KEY,
  classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  stem         TEXT NOT NULL,
  options_json TEXT NOT NULL,
  answer_key   TEXT NOT NULL,
  explain      TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'withdrawn')),
  created_at   INTEGER NOT NULL,
  closed_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_questions_room ON questions(classroom_id, created_at);

CREATE TABLE IF NOT EXISTS responses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id  TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  student_id   TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  choice       TEXT NOT NULL,
  answer_ms    INTEGER NOT NULL DEFAULT 0,
  device_fp    TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  UNIQUE (question_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_responses_question ON responses(question_id);

CREATE TABLE IF NOT EXISTS call_rounds (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id      TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  seed              TEXT NOT NULL,
  pool_json         TEXT NOT NULL,
  picked_student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  picked_no         TEXT NOT NULL,
  picked_name       TEXT NOT NULL,
  verify            TEXT NOT NULL,
  confirmed         INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
  created_at        INTEGER NOT NULL,
  confirmed_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_rollcalls_room ON call_rounds(classroom_id, id);

CREATE TABLE IF NOT EXISTS audit_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id TEXT NOT NULL,
  kind         TEXT NOT NULL,
  actor        TEXT NOT NULL,
  detail_json  TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_room ON audit_events(classroom_id, id);

CREATE TABLE IF NOT EXISTS archive_jobs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  dir_name     TEXT NOT NULL,
  digest       TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('local', 'pushed', 'failed', 'unchanged')),
  commit_sha   TEXT NOT NULL DEFAULT '',
  message      TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_archive_room ON archive_jobs(classroom_id, id);

CREATE TABLE IF NOT EXISTS ai_qa (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  student_id   TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  question     TEXT NOT NULL,
  answer       TEXT NOT NULL,
  model        TEXT NOT NULL DEFAULT '',
  latency_ms   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_qa_room ON ai_qa(classroom_id, id);
CREATE INDEX IF NOT EXISTS idx_ai_qa_student ON ai_qa(student_id, created_at);

CREATE TABLE IF NOT EXISTS bonus_batches (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  classroom_id   TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  content_key    TEXT NOT NULL,
  content        TEXT NOT NULL,
  trigger_count  INTEGER NOT NULL,
  threshold      INTEGER NOT NULL,
  window_ms      INTEGER NOT NULL,
  triggered_by   TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  created_at     INTEGER NOT NULL,
  UNIQUE (classroom_id, content_key)
);
CREATE INDEX IF NOT EXISTS idx_bonus_batches_room ON bonus_batches(classroom_id, id);

CREATE TABLE IF NOT EXISTS bonus_awards (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id     INTEGER NOT NULL REFERENCES bonus_batches(id) ON DELETE CASCADE,
  classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  student_id   TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  rank         INTEGER NOT NULL,
  points       INTEGER NOT NULL,
  message_id   INTEGER NOT NULL,
  content      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (batch_id, student_id),
  UNIQUE (batch_id, rank)
);
CREATE INDEX IF NOT EXISTS idx_bonus_awards_room ON bonus_awards(classroom_id, id);
CREATE INDEX IF NOT EXISTS idx_bonus_awards_student ON bonus_awards(student_id, created_at);
`;

/** 打开数据库并确保表结构存在；file 可为路径或 ':memory:' */
export function openDb(file) {
  if (file !== ":memory:") {
    const dir = path.dirname(file);
    if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec(SCHEMA_SQL);
  if (file !== ":memory:") {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
    } catch {
      /* 某些文件系统不支持 WAL，忽略 */
    }
  }
  return db;
}

/** 简单事务包装：回调抛错则回滚 */
export function tx(db, fn) {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
