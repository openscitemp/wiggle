import type { Batch, Selection } from "./data.ts";
import type { Layer, LayerTree, Surface } from "./layer-tree.ts";

export type Layout = "wide" | "compact";
export type LayerReader = (layer: Layer, selection: Selection, signal: AbortSignal) => Promise<Batch>;
export type FrameLayer = { readonly layer: Layer } & (
  | { readonly status: "ready"; readonly data: Batch }
  | { readonly status: "failed"; readonly error: unknown }
);
export interface Frame {
  readonly revision: number;
  readonly surface: Surface;
  readonly layout: Layout;
  readonly layers: readonly FrameLayer[];
}

export class Scene {
  #revision = 0;
  #pending?: AbortController;
  #last: Promise<void> = Promise.resolve();

  readonly #read: LayerReader;
  readonly #present: (frame: Frame) => void;

  constructor(read: LayerReader, present: (frame: Frame) => void) {
    this.#read = read;
    this.#present = present;
  }

  update(surface: Surface, layout: Layout, tree: LayerTree, selection: Omit<Selection, "variable">): Promise<void> {
    this.cancel();
    const current = new AbortController();
    this.#pending = current;
    const revision = ++this.#revision;
    const work = this.#last.catch(() => undefined).then(async () => {
      if (current.signal.aborted) return;
      const layers = tree.visibleOn(surface);
      const output = new Array<FrameLayer>(layers.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(4, layers.length) }, async () => {
        while (!current.signal.aborted && cursor < layers.length) {
          const index = cursor++;
          const layer = layers[index];
          try {
            const data = await this.#read(layer, { ...selection, variable: layer.source.variable }, current.signal);
            output[index] = { layer, status: "ready", data };
          } catch (error) {
            output[index] = { layer, status: "failed", error };
          }
        }
      }));
      if (!current.signal.aborted) this.#present({ revision, surface, layout, layers: output });
    });
    this.#last = work;
    return work.finally(() => { if (this.#pending === current) this.#pending = undefined; });
  }

  cancel(): void { this.#pending?.abort(); }
}
