import { parse as parseStream } from "csv-parse/browser/esm";
import { CsvError, parse } from "csv-parse/browser/esm/sync";
import { DataError } from "../protocol.ts";
import { boundedStream, type ByteSource } from "../compression/stream.ts";
import { downloadByteLimit, downloadRecordLimit } from "../config.ts";
import type { Decoder } from "./decoder.ts";

export type Table = Readonly<{
    columns: readonly string[];
    rows: readonly (readonly string[])[];
    truncated: boolean;
}>;

function invalid(message: string): never {
    throw new DataError("unsupported-response", message);
}

function tableRecords(
    text: string,
    complete: boolean,
    delimiter: "," | "\t",
    limit: number,
): string[][] {
    const records: string[][] = [];
    const previewFull = new Error("Table preview is full.");

    try {
        parse(text, {
            delimiter,
            record_delimiter: ["\r\n", "\n", "\r"],
            relax_column_count: true,
            raw: true,
            on_record(value: unknown) {
                const { record, raw } = value as {
                    record: string[];
                    raw: string;
                };

                if (
                    (complete || /[\r\n]$/u.test(raw)) &&
                    (record.length !== 1 || record[0] !== "")
                ) {
                    records.push(record);
                    if (records.length > limit + 1) throw previewFull;
                }

                return null;
            },
        });
    } catch (error) {
        if (error !== previewFull) checkTableError(error, complete);
    }

    return records;
}

function checkTableError(error: unknown, complete: boolean): void {
    if (error instanceof CsvError && error.code === "CSV_QUOTE_NOT_CLOSED") {
        if (complete)
            invalid("The delimited table ends inside a quoted field.");

        return;
    }

    invalid("Invalid quoting in the delimited table.");
}

export function parseTable(
    bytes: Uint8Array,
    complete: boolean,
    delimiter: "," | "\t",
    limit: number,
): Table {
    let text: string;

    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
            stream: !complete,
        });
    } catch {
        return invalid("The delimited table is not UTF-8 text.");
    }

    return tablePreview(
        tableRecords(text, complete, delimiter, limit),
        limit,
        !complete,
    );
}

function tablePreview(
    records: readonly string[][],
    limit: number,
    incomplete: boolean,
): Table {
    const [columns, ...rows] = records;

    if (
        !columns ||
        columns.some((column) => !column.trim()) ||
        new Set(columns).size !== columns.length
    ) {
        invalid(
            "The delimited table needs a complete header with distinct column names.",
        );
    }

    const selected = rows.slice(0, limit);
    if (selected.some((row) => row.length !== columns.length))
        invalid("A delimited row does not match the header.");

    return {
        columns,
        rows: selected,
        truncated: incomplete || rows.length > limit,
    };
}

async function decodeDelimited(
    source: ByteSource,
    delimiter: "," | "\t",
    signal?: AbortSignal,
): Promise<string[][]> {
    const rows: string[][] = [];
    let count = 0;
    const parser = parseStream({
        delimiter,
        skip_empty_lines: true,
        on_record(row) {
            if (++count > downloadRecordLimit)
                throw new DataError(
                    "byte-limit",
                    "CSV exceeds its record limit.",
                );

            return row;
        },
    });

    const result = new Promise<string[][]>((resolve, reject) => {
        parser.on("data", (row: string[]) => rows.push(row));
        parser.once("error", reject);
        parser.once("end", () => resolve(rows));
    });

    const sink = new WritableStream<string>({
        write(chunk) {
            return new Promise<void>((resolve, reject) => {
                parser.write(chunk, "utf8", (error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        },
        close() {
            parser.end();
        },
        abort() {
            parser.destroy(
                new DataError("aborted", "The CSV stream was interrupted."),
            );
        },
    });

    const [, records] = await Promise.all([
        boundedStream(source, downloadByteLimit)
            .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
            .pipeTo(sink, signal ? { signal } : undefined),
        result,
    ]);

    return records;
}

export const decodeCsv: Decoder<string[][]> = (source, signal) =>
    decodeDelimited(source, ",", signal);
export const decodeTsv: Decoder<string[][]> = (source, signal) =>
    decodeDelimited(source, "\t", signal);
