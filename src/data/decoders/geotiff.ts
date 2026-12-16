import { fromArrayBuffer, type GeoTIFF } from "geotiff";
import { bufferedBytes, type Decoder } from "./decoder.ts";

export const decode: Decoder<GeoTIFF> = async (source, signal) =>
    fromArrayBuffer((await bufferedBytes(source, signal)).buffer, signal);
