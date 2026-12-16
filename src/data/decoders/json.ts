import { DataError } from "../protocol.ts";
import { bufferedBytes, type Decoder } from "./decoder.ts";

function text(bytes: Uint8Array): string {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function decodeJson(bytes: Uint8Array): unknown {
    return JSON.parse(text(bytes));
}

export const decode: Decoder<object> = async (source, signal) => {
    const value = decodeJson(await bufferedBytes(source, signal));
    if (value === null || typeof value !== "object")
        throw new DataError(
            "unsupported-response",
            "Expected a JSON object or array.",
        );

    return value;
};

export const decodeLines: Decoder<object[]> = async (source, signal) => {
    const records: object[] = [];

    for (const [line] of text(await bufferedBytes(source, signal)).matchAll(
        /[^\r\n]+/gu,
    )) {
        if (!line.trim()) continue;
        if (records.length >= 5_000)
            throw new DataError(
                "byte-limit",
                "JSON Lines exceeds 5,000 records.",
            );
        const record: unknown = JSON.parse(line);
        if (record === null || typeof record !== "object")
            throw new DataError(
                "unsupported-response",
                "Expected an object or array on each JSON line.",
            );
        records.push(record);
    }

    return records;
};
