// Browser execution lease: exactly one controller at a time.
//
// There is one mouse, one keyboard and one active tab, so concurrent
// control (two planner tasks, or a task racing direct MCP/REST actions)
// would interleave input and corrupt both. Every controlling operation
// therefore runs under this lease:
//
//   - a planner task holds the lease for its whole run (released when it
//     completes, fails, or parks in waiting_human);
//   - a direct action holds it for that single action;
//
// Waiters queue FIFO. A waiter that cannot get the lease within
// timeoutMs fails with a structured `browser_busy` error instead of
// hanging forever or interleaving.

export class BrowserBusyError extends Error {
  constructor(owner, timeoutMs) {
    super(`browser is busy (held by ${owner || 'another controller'}); ` +
      `waited ${timeoutMs}ms in queue. Retry later or poll the running task.`);
    this.code = 'browser_busy';
    this.owner = owner || null;
  }
}

export class BrowserLease {
  constructor({ timeoutMs = 30000, maxQueue = 20 } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxQueue = maxQueue;
    this.owner = null;
    this.queue = []; // FIFO of {owner, resolve, reject, timer}
  }

  get busy() { return this.owner !== null; }
  get queueLength() { return this.queue.length; }

  // Resolves to a release() function. Rejects with BrowserBusyError on
  // queue timeout.
  acquire(owner = 'direct', timeoutMs = this.timeoutMs) {
    if (this.owner === null && this.queue.length === 0) {
      this.owner = owner;
      return Promise.resolve(this.makeRelease(owner));
    }
    if (this.queue.length >= this.maxQueue) {
      const err = new BrowserBusyError(this.owner, 0);
      err.code = 'queue_full';
      err.message = `browser lease queue is full (${this.maxQueue} waiters); retry later`;
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const waiter = { owner, resolve, reject, timer: null };
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          const i = this.queue.indexOf(waiter);
          if (i >= 0) this.queue.splice(i, 1);
          reject(new BrowserBusyError(this.owner, timeoutMs));
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      this.queue.push(waiter);
    });
  }

  makeRelease(owner) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.owner !== owner) return; // stale release; lease moved on
      this.owner = null;
      const next = this.queue.shift();
      if (next) {
        clearTimeout(next.timer);
        this.owner = next.owner;
        next.resolve(this.makeRelease(next.owner));
      }
    };
  }

  async run(owner, fn, timeoutMs) {
    const release = await this.acquire(owner, timeoutMs);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export function leaseFromEnv(env = process.env) {
  const ms = Number(env.BROWSER_LEASE_TIMEOUT_MS || 30000);
  const maxQueue = Number(env.BROWSER_LEASE_MAX_QUEUE || 20);
  return new BrowserLease({
    timeoutMs: Number.isFinite(ms) && ms >= 0 ? ms : 30000,
    maxQueue: Number.isInteger(maxQueue) && maxQueue > 0 ? maxQueue : 20,
  });
}
