import type { HostBudgetError } from "./host-budget-error.ts";

type Pending = {
    readyAt: number;
    priority: number;
    start: () => Promise<void>;
    reject: (cause: Error) => void;
};

type Host = {
    active: number;
    blockedUntil: number;
    pending: Pending[];
    error?: HostBudgetError;
};

function readyAttempt(host: Host, now: number) {
    let next = Infinity;
    let index = -1;
    let priority = Infinity;

    for (const [candidate, attempt] of host.pending.entries()) {
        const readyAt = Math.max(attempt.readyAt, host.blockedUntil);

        if (readyAt > now) next = Math.min(next, readyAt);
        else if (index === -1 || attempt.priority < priority) {
            index = candidate;
            priority = attempt.priority;
        }
    }

    return { index, next };
}

function asError(cause: unknown): Error {
    return cause instanceof Error ? cause : new Error(String(cause), { cause });
}

export class RequestScheduler {
    private readonly hosts = new Map<string, Host>();
    private timer?: ReturnType<typeof setTimeout>;
    private cause?: Error;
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

    run<T>(
        hostname: string,
        readyAt: number,
        priority: number,
        work: () => Promise<T>,
    ): Promise<T> {
        if (this.cause) return Promise.reject(this.cause);
        let host = this.hosts.get(hostname);

        if (!host) {
            host = { active: 0, blockedUntil: 0, pending: [] };
            this.hosts.set(hostname, host);
        }

        if (host.error) return Promise.reject(host.error);

        return new Promise((resolve, reject) => {
            host.pending.push({
                readyAt,
                priority,
                reject,
                start: async () => {
                    try {
                        resolve(await work());
                    } catch (cause) {
                        const error = asError(cause);
                        this.stop(error);
                        reject(error);
                    } finally {
                        host.active--;
                        this.active--;
                        this.pump();
                    }
                },
            });
            this.pump();
        });
    }

    stop(cause: unknown): void {
        if (this.cause) return;
        this.cause = asError(cause);
        clearTimeout(this.timer);

        for (const host of this.hosts.values()) {
            for (const attempt of host.pending) attempt.reject(this.cause);
            host.pending.length = 0;
        }
    }

    private pump(): void {
        if (this.cause) return;
        clearTimeout(this.timer);

        while (this.active < this.limit) {
            const now = performance.now();
            const next = this.startNext(now);
            if (next === undefined) continue;
            if (Number.isFinite(next))
                this.timer = setTimeout(
                    () => this.pump(),
                    Math.min(2_147_483_647, Math.ceil(next - now)),
                );

            return;
        }
    }

    private startNext(now: number): number | undefined {
        let next = Infinity;

        for (const [hostname, host] of this.hosts) {
            if (host.active >= 4 || !host.pending.length) continue;
            const ready = readyAttempt(host, now);
            next = Math.min(next, ready.next);
            if (ready.index === -1) continue;
            const [attempt] = host.pending.splice(ready.index, 1);
            if (!attempt)
                throw new Error("The selected request is no longer pending.");
            this.hosts.delete(hostname);
            this.hosts.set(hostname, host);
            host.active++;
            this.active++;
            void attempt.start();

            return undefined;
        }

        return next;
    }
}
