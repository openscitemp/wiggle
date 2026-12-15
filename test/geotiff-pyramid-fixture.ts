import { writeArrayBuffer } from "geotiff";

// Join independently encoded TIFF pages, relocating their directory and strip offsets.
export function terrainPyramid(): ArrayBuffer {
  const pages = [1024, 64].map((size, index) => writeArrayBuffer(new Float32Array(size * size).fill(index ? 5000 : 9000), {
    width: size, height: size, Orientation: 1,
    GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [1 / size, 1 / size, 0], ModelTiepoint: [0, 0, 0, 0, 1, 0],
  }));
  const output = new Uint8Array(pages.reduce((sum, page) => sum + page.byteLength, 0));
  const sizes: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 12: 8 };
  let offset = 0;
  for (const [index, page] of pages.entries()) {
    output.set(new Uint8Array(page), offset);
    const view = new DataView(output.buffer, offset, page.byteLength);
    const little = view.getUint16(0) === 0x4949;
    const directory = view.getUint32(4, little);
    const count = view.getUint16(directory, little);
    for (let item = 0; item < count; item++) {
      const entry = directory + 2 + item * 12;
      const tag = view.getUint16(entry, little);
      const type = view.getUint16(entry + 2, little);
      const length = view.getUint32(entry + 4, little);
      const pointer = view.getUint32(entry + 8, little);
      if (tag === 274) {
        view.setUint16(entry, 254, little);
        view.setUint16(entry + 2, 4, little);
        view.setUint32(entry + 8, index ? 1 : 0, little);
      }
      if (tag === 273 || tag === 324) {
        if (length === 1) view.setUint32(entry + 8, pointer + offset, little);
        else for (let strip = 0; strip < length; strip++) {
          const address = pointer + strip * 4;
          view.setUint32(address, view.getUint32(address, little) + offset, little);
        }
      }
      if (length * sizes[type] > 4) view.setUint32(entry + 8, pointer + offset, little);
    }
    if (index + 1 < pages.length) {
      const next = new DataView(pages[index + 1]);
      view.setUint32(directory + 2 + count * 12,
        offset + page.byteLength + next.getUint32(4, next.getUint16(0) === 0x4949), little);
    }
    offset += page.byteLength;
  }
  return output.buffer;
}
