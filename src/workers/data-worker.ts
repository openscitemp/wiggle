/// <reference lib="webworker" />
/// <reference types="vite/client" />

import {
    operationError,
    requestLimit,
    requestTimeoutMs,
    type AccessPayload,
    type Command,
    type Operation,
    type OperationExecutor,
    type OperationKind,
    type ReplyFor,
    type Result,
} from "../data/protocol.ts";
import { DataSession } from "../data/session.ts";

function payloadTransfers(payload: AccessPayload): ArrayBuffer[] {
    if (payload.kind === "range") return [payload.bytes.buffer];
    if (payload.kind === "grid")
        return [payload.value.values.buffer, payload.value.mask.buffer];

    return [];
}

const transfers: Partial<{
    [K in OperationKind]: (value: Result<K>) => ArrayBuffer[];
}> = {
    access: ({ data }) => payloadTransfers(data),
    read: payloadTransfers,
};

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
            } satisfies ReplyFor<typeof kind>);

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
        const { id } = command;
        const kind: K = command.kind;
        const signal = AbortSignal.any([
            cancellation,
            AbortSignal.timeout(requestTimeoutMs),
        ]);

        try {
            const value = await this.#session.execute<K>(command, signal);
            signal.throwIfAborted();
            const reply: ReplyFor<K> = { id, kind, ok: true, value };
            this.#port.postMessage(reply, transfers[kind]?.(value) ?? []);
        } catch (cause) {
            const { code, message } = operationError(cause);
            this.#port.postMessage({
                id,
                kind,
                ok: false,
                code,
                message,
            } satisfies ReplyFor<K>);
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
