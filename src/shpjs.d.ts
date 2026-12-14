declare module "shpjs" {
  export default function parse(bytes: ArrayBuffer | Uint8Array): Promise<unknown>;
}
