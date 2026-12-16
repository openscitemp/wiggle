/// <reference lib="webworker" />
/// <reference types="vite/client" />

import {
    operationError,
    replyMatches,
    requestLimit,
    requestTimeoutMs,
    type AccessPayload,
    type Command,
    type Operation,
    type OperationExecutor,
    type OperationKind,
    type Reply,
} from "../data/protocol.ts";
import { DataSession } from "../data/session.ts";

function payloadTransfers(payload: AccessPayload): ArrayBuffer[] {
    if (payload.kind === "range") return [payload.bytes.buffer];
    if (payload.kind === "grid")
        return [payload.value.values.buffer, payload.value.mask.buffer];

    return [];
}

function replyTransfers(reply: Reply): ArrayBuffer[] {
    if (replyMatches(reply, "access") && reply.ok)
        return payloadTransfers(reply.value.data);
    if (replyMatches(reply, "read") && reply.ok)
        return payloadTransfers(reply.value);

    return [];
}

interface WorkerDispatcher {
    receive(command: Command): void;
}

class DataWorker implements WorkerDispatcher {
    readonly #port: DedicatedWorkerGlobalScope;
    readonly #session: OperationExecutor;
    readonly #pending = new Map<number, AbortController>();

    constructor(port: DedicatedWorkerGlobalScope, session: OperationExecutor) {
        this.#port = port;
        this.#session = session;
    }

    receive(command: Command): void {
        const { id, kind } = command;

        if (kind === "cancel") {
            this.#pending.get(id)?.abort();

            return;
        }

        if (this.#pending.has(id)) return;

        if (this.#pending.size >= requestLimit) {
            this.#port.postMessage({
                id,
                kind,
                ok: false,
                code: "capacity",
                message: "Datasource worker is at capacity.",
            } satisfies Reply);

            return;
        }

        const controller = new AbortController();
        this.#pending.set(id, controller);
        void this.#execute(command, controller.signal);
    }

    async #execute<K extends OperationKind>(
        command: Operation<K> & { id: number },
        cancellation: AbortSignal,
    ): Promise<void> {
        const { id, kind } = command;
        const signal = AbortSignal.any([
            cancellation,
            AbortSignal.timeout(requestTimeoutMs),
        ]);

        try {
            const value = await this.#session.execute<K>(command, signal);
            signal.throwIfAborted();
            const reply: Reply<K> = { id, kind, ok: true, value };
            this.#port.postMessage(reply, replyTransfers(reply));
        } catch (cause) {
            const { code, message } = operationError(cause);
            this.#port.postMessage({
                id,
                kind,
                ok: false,
                code,
                message,
            } satisfies Reply);
        } finally {
            this.#pending.delete(id);
        }
    }
}

const worker = self as DedicatedWorkerGlobalScope;
const dispatcher: WorkerDispatcher = new DataWorker(
    worker,
    new DataSession(worker.location.origin, import.meta.env.PROD),
);

worker.addEventListener("message", ({ data }: MessageEvent<Command>) =>
    dispatcher.receive(data),
);
