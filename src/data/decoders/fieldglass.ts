import initFieldglass from "@fieldglass/wasm/full";

let initialization: ReturnType<typeof initFieldglass> | undefined;

export function initializeFieldglass() {
    return (initialization ??= initFieldglass().catch((error: unknown) => {
        initialization = undefined;
        throw error;
    }));
}
