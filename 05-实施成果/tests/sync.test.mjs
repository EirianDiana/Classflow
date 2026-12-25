import test from "node:test";
import assert from "node:assert/strict";
import { Poller, createMessageState, mergeMessages } from "../public/js/sync-core.mjs";

function makeTimers() {
  let seq = 1;
  const pending = new Map();
  return {
    pending,
    setTimeoutFn: (fn, delay) => {
      const id = seq++;
      pending.set(id, { fn, delay });
      return id;
    },
    clearTimeoutFn: (id) => {
      pending.delete(id);
    },
    fire() {
      const ids = [...pending.keys()];
      assert.equal(ids.length, 1, "任意时刻应只有一个待执行定时器");
      const t = pending.get(ids[0]);
      pending.delete(ids[0]);
      t.fn();
      return t.delay;
    },
  };
}

const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

test("A2 去重合并：只接收 id 大于游标且未出现过的消息", () => {
  const state = createMessageState();
  const first = mergeMessages(state, [
    { id: 1, content: "a" },
    { id: 2, content: "b" },
    { id: 2, content: "b-dup" },
    { id: 0, content: "old" },
  ]);
  assert.deepEqual(first.map((m) => m.id), [1, 2]);
  assert.equal(state.lastId, 2);
  const second = mergeMessages(state, [
    { id: 2, content: "repeat" },
    { id: 3, content: "c" },
    { id: 2, content: "repeat-again" },
  ]);
  assert.deepEqual(second.map((m) => m.id), [3]);
  assert.equal(state.items.length, 3);
  assert.equal(state.lastId, 3);
});

test("A2 轮询：start 多次不会叠加定时器，成功后仅保留一个下一次定时器", async () => {
  const timers = makeTimers();
  let pulls = 0;
  const seen = [];
  const poller = new Poller({
    pull: async () => ({ n: ++pulls }),
    onData: (d) => seen.push(d.n),
    ...timers,
    intervalMs: 1500,
    maxFailures: 3,
  });
  poller.start();
  poller.start();
  assert.equal(timers.pending.size, 1);
  const delay = timers.fire();
  assert.equal(delay, 0);
  await flush();
  assert.deepEqual(seen, [1]);
  assert.equal(timers.pending.size, 1);
  assert.equal([...timers.pending.values()][0].delay, 1500);
  poller.stop();
  assert.equal(timers.pending.size, 0);
});

test("A2 故障降级：连续失败 3 次后停止自动轮询并进入 degraded", async () => {
  const timers = makeTimers();
  const statuses = [];
  let calls = 0;
  const poller = new Poller({
    pull: async () => {
      calls++;
      throw new Error("网络不可达");
    },
    onStatus: (s) => statuses.push(s),
    ...timers,
    intervalMs: 1500,
    maxFailures: 3,
    maxBackoffMs: 5000,
  });
  poller.start();
  assert.equal(timers.fire(), 0);
  await flush();
  assert.equal(poller.failures, 1);
  assert.equal(poller.state, "backoff");
  assert.equal([...timers.pending.values()][0].delay, 3000); // 1500 * 2^1

  timers.fire();
  await flush();
  assert.equal(poller.failures, 2);
  assert.equal([...timers.pending.values()][0].delay, 5000); // min(5000, 6000)

  timers.fire();
  await flush();
  assert.equal(calls, 3);
  assert.equal(poller.failures, 3);
  assert.equal(poller.state, "degraded");
  assert.equal(timers.pending.size, 0, "降级后不应再自动调度");
  const last = statuses[statuses.length - 1];
  assert.equal(last.state, "degraded");
  assert.match(last.error, /网络不可达/);
  // 再等也不会自己空转
  await flush();
  assert.equal(calls, 3);
});

test("A2 窗口重新可见 / 手动刷新：wake() 立即补拉一次并恢复自动轮询", async () => {
  const timers = makeTimers();
  let fail = true;
  let calls = 0;
  const poller = new Poller({
    pull: async () => {
      calls++;
      if (fail) throw new Error("断网");
      return { ok: true, calls };
    },
    ...timers,
    intervalMs: 1500,
    maxFailures: 3,
  });
  poller.start();
  for (let i = 0; i < 3; i++) {
    timers.fire();
    await flush();
  }
  assert.equal(poller.state, "degraded");
  assert.equal(calls, 3);
  assert.equal(timers.pending.size, 0);

  fail = false;
  poller.wake();
  assert.equal(poller.state, "active");
  assert.equal(poller.failures, 0);
  assert.equal(timers.pending.size, 1);
  assert.equal(timers.fire(), 0);
  await flush();
  assert.equal(calls, 4, "wake 后应立即补拉一次");
  assert.equal(poller.state, "active");
  assert.equal([...timers.pending.values()][0].delay, 1500, "恢复后继续按间隔轮询");
});
