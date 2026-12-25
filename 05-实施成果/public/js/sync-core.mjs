/**
 * 轮询同步核心（A2 的可测试实现，浏览器与 Node 测试共用）：
 * 1) 以服务端自增 id 为游标做消息去重（只接受 id > lastId 且未见过的新消息）；
 * 2) 连续失败达到 maxFailures 次后停止自动轮询并进入 degraded（降级为手动刷新）；
 * 3) 失败时退避重试（interval × 2^n，封顶 maxBackoffMs）；
 * 4) schedule() 每次先清理旧定时器，保证任意时刻只有一个待执行定时器，不叠加；
 * 5) wake() 供「窗口重新可见 / 点击立即刷新」调用，立即补拉一次并恢复轮询。
 */

export function createMessageState() {
  return { lastId: 0, seen: new Set(), items: [] };
}

export function mergeMessages(state, incoming, { maxItems = 300 } = {}) {
  const added = [];
  for (const msg of incoming || []) {
    if (!msg || typeof msg.id !== "number") continue;
    if (msg.id <= state.lastId || state.seen.has(msg.id)) continue;
    state.seen.add(msg.id);
    state.items.push(msg);
    added.push(msg);
    if (msg.id > state.lastId) state.lastId = msg.id;
  }
  if (state.items.length > maxItems) {
    const drop = state.items.splice(0, state.items.length - maxItems);
    for (const d of drop) state.seen.delete(d.id);
  }
  return added;
}

export class Poller {
  constructor({
    pull,
    onData = () => {},
    onStatus = () => {},
    intervalMs = 1500,
    maxFailures = 3,
    maxBackoffMs = 5000,
    setTimeoutFn = globalThis.setTimeout.bind(globalThis),
    clearTimeoutFn = globalThis.clearTimeout.bind(globalThis),
  } = {}) {
    if (typeof pull !== "function") throw new Error("Poller 需要 pull 函数");
    this.pull = pull;
    this.onData = onData;
    this.onStatus = onStatus;
    this.intervalMs = intervalMs;
    this.maxFailures = maxFailures;
    this.maxBackoffMs = maxBackoffMs;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timer = null;
    this.started = false;
    this.busy = false;
    this.failures = 0;
    this.state = "idle"; // idle | active | backoff | degraded
  }

  #setState(state, extra = {}) {
    this.state = state;
    this.onStatus({ state, failures: this.failures, ...extra });
  }

  #clearTimer() {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
  }

  /** 始终先清旧定时器再挂新的，避免定时器叠加 */
  #schedule(delay) {
    this.#clearTimer();
    if (!this.started) return;
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      this.#tick();
    }, delay);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.failures = 0;
    this.#setState("active");
    this.#schedule(0);
  }

  stop() {
    this.started = false;
    this.#clearTimer();
    this.state = "idle";
  }

  /** 立即补拉一次：降级状态下会重置失败计数并恢复自动轮询 */
  wake() {
    if (this.busy) return;
    if (!this.started || this.state === "degraded") {
      this.started = true;
      this.failures = 0;
      this.#setState("active");
    }
    this.#schedule(0);
  }

  async #tick() {
    if (this.busy || !this.started) return;
    this.busy = true;
    try {
      const data = await this.pull();
      this.failures = 0;
      if (this.state !== "active") this.#setState("active");
      this.onData(data);
      if (this.started && this.state === "active") this.#schedule(this.intervalMs);
    } catch (e) {
      this.failures += 1;
      const message = e && e.message ? e.message : String(e);
      if (this.failures >= this.maxFailures) {
        this.#clearTimer();
        this.#setState("degraded", { error: message });
      } else {
        const delay = Math.min(this.maxBackoffMs, this.intervalMs * Math.pow(2, this.failures));
        this.#setState("backoff", { error: message, nextDelay: delay });
        this.#schedule(delay);
      }
    } finally {
      this.busy = false;
    }
  }
}
