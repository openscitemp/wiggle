import { zipSync } from "fflate";

export function zippedPoint(): Uint8Array<ArrayBuffer> {
    const point = new Uint8Array(128);
    const header = new DataView(point.buffer);
    header.setInt32(0, 9994);
    header.setInt32(24, 64);
    header.setInt32(28, 1000, true);
    header.setInt32(32, 1, true);
    header.setInt32(100, 1);
    header.setInt32(104, 10);
    header.setInt32(108, 1, true);
    header.setFloat64(112, 12, true);
    header.setFloat64(120, 45, true);

    return zipSync({ "sample.shp": point });
}
