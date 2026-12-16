/// <reference lib="webworker" />
/// <reference types="vite/client" />

import {
    operationError,
    requestLimit,
    requestTimeoutMs,
    type Command,
    type Reply,
} from "./protocol.ts";
import { DataSession } from "./session.ts";
import type { AccessResult } from "./resource-access.ts";

const worker = self as DedicatedWorkerGlobalScope;
const session = new DataSession(worker.location.origin, import.meta.env.PROD);
const pending = new Map<number, AbortController>();

worker.addEventListener("message", ({ data }: MessageEvent<Command>) => {
    const { id, kind } = data;

    if (kind === "cancel") {
        pending.get(id)?.abort();

        return;
    }

    if (pending.has(id)) return;

    if (pending.size >= requestLimit) {
        worker.postMessage({
            id,
            ok: false,
            code: "capacity",
            message: "Datasource worker is at capacity.",
        } satisfies Reply);

        return;
    }

    const controller = new AbortController();
    const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(requestTimeoutMs),
    ]);

    pending.set(id, controller);
    void session
        .execute(data, signal)
        .then((value) => {
            signal.throwIfAborted();
            const payload =
                data.kind === "access" ? (value as AccessResult).data : value;

            const transfer =
                payload && "kind" in payload
                    ? payload.kind === "range"
                        ? [payload.bytes.buffer]
                        : payload.kind === "grid"
                          ? [
                                payload.value.values.buffer,
                                payload.value.mask.buffer,
                            ]
                          : []
                    : [];

            worker.postMessage(
                { id, ok: true, value } satisfies Reply,
                transfer,
            );
        })
        .catch((cause: unknown) => {
            const { code, message } = operationError(cause);
            worker.postMessage({
                id,
                ok: false,
                code,
                message,
            } satisfies Reply);
        })
        .finally(() => pending.delete(id));
});
