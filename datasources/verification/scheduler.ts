type Pending = {
  readyAt: number;
  priority: number;
  start: () => Promise<void>;
  reject: (cause: unknown) => void;
};

export class HostBudgetError extends Error {}

type Host = { active: number; blockedUntil: number; pending: Pending[]; error?: HostBudgetError };

export class RequestScheduler {
  private readonly hosts = new Map<string, Host>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private cause: unknown;
  private readonly limit: number;
  active = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  deferHost(hostname: string, until: number): void {
    const host = this.hosts.get(hostname);
    if (host) host.blockedUntil = Math.max(host.blockedUntil, until);
  }

  closeHost(hostname: string, error: HostBudgetError): void {
    const host = this.hosts.get(hostname);
    if (!host || host.error) return;
    host.error = error;
    for (const attempt of host.pending) attempt.reject(error);
    host.pending.length = 0;
  }

  hostError(hostname: string): HostBudgetError | undefined {
    return this.hosts.get(hostname)?.error;
  }

  run<T>(hostname: string, readyAt: number, priority: number, work: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(this.cause);
    let host = this.hosts.get(hostname);
    if (!host) {
      host = { active: 0, blockedUntil: 0, pending: [] };
      this.hosts.set(hostname, host);
    }
    if (host.error) return Promise.reject(host.error);
    return new Promise((resolve, reject) => {
      host.pending.push({ readyAt, priority, reject, start: async () => {
        try {
          resolve(await work());
        } catch (cause) {
          this.stop(cause);
          reject(cause);
        } finally {
          host.active--;
          this.active--;
          this.pump();
        }
      } });
      this.pump();
    });
  }

  stop(cause: unknown): void {
    if (this.stopped) return;
    this.stopped = true;
    this.cause = cause;
    clearTimeout(this.timer);
    for (const host of this.hosts.values()) {
      for (const attempt of host.pending) attempt.reject(cause);
      host.pending.length = 0;
    }
  }

  private pump(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    while (this.active < this.limit) {
      const now = performance.now();
      let next = Infinity;
      let started = false;
      for (const [hostname, host] of this.hosts) {
        if (host.active >= 4 || !host.pending.length) continue;
        let selected = -1;
        for (const [index, attempt] of host.pending.entries()) {
          const readyAt = Math.max(attempt.readyAt, host.blockedUntil);
          if (readyAt > now) next = Math.min(next, readyAt);
          else if (selected === -1 || attempt.priority < host.pending[selected].priority) selected = index;
        }
        if (selected === -1) continue;
        const [attempt] = host.pending.splice(selected, 1);
        this.hosts.delete(hostname);
        this.hosts.set(hostname, host);
        host.active++;
        this.active++;
        void attempt.start();
        started = true;
        break;
      }
      if (started) continue;
      if (Number.isFinite(next)) this.timer = setTimeout(() => this.pump(), Math.min(2_147_483_647, Math.ceil(next - now)));
      return;
    }
  }
}
