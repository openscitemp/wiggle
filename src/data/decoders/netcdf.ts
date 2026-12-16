import { open, type Handle } from "@fieldglass/wasm/full";
import { DataError } from "../protocol.ts";
import { bufferedBytes, type Decoder } from "./decoder.ts";
import { initializeFieldglass } from "./fieldglass.ts";

export const decode: Decoder<Handle> = async (bytes, signal) => {
    await initializeFieldglass();
    signal?.throwIfAborted();
    const handle = open(await bufferedBytes(bytes, signal));
    if (handle.format() === "netcdf") return handle;
    handle.close();
    throw new DataError("unsupported-response", "Expected a NetCDF file.");
};
