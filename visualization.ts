import type { Selection } from "./data.ts";
import { LayerTree, surfaces, type Surface } from "./layer-tree.ts";
import { Scene, type Frame, type LayerReader, type Layout } from "./scene.ts";

export * from "./layer-tree.ts";
export * from "./scene.ts";

export interface Renderer {
  present(frame: Frame): void;
  dispose(): void;
}
export type RendererFactory = (target: HTMLElement) => Renderer;
const mobileQuery = "(max-width: 640px), (pointer: coarse)";

export class VisualizationContainer extends HTMLElement {
  readonly #viewport: HTMLElement;
  readonly #targets = new Map<Surface, HTMLElement>();
  #media?: MediaQueryList;
  #surface: Surface = "map";
  #tree = new LayerTree();
  #viewportSelection: Omit<Selection, "variable"> = {};
  #reader?: LayerReader;
  #renderers: ReadonlyMap<Surface, RendererFactory> = new Map();
  #renderer?: Renderer;
  #scene?: Scene;

  constructor() {
    super();
    this.#viewport = this.ownerDocument.createElement("main");
    this.#viewport.dataset.viewport = "";
    for (const surface of surfaces) {
      const target = this.ownerDocument.createElement("div");
      target.dataset.surface = surface;
      target.hidden = surface !== this.#surface;
      this.#targets.set(surface, target);
      this.#viewport.append(target);
    }
    this.attachShadow({ mode: "open" }).append(this.#viewport);
  }

  connectedCallback(): void {
    this.#media = this.ownerDocument.defaultView?.matchMedia(mobileQuery);
    this.#media?.addEventListener("change", this.#refresh);
    this.#mount();
  }

  disconnectedCallback(): void {
    this.#media?.removeEventListener("change", this.#refresh);
    this.#media = undefined;
    this.#dispose();
  }

  get surface(): Surface { return this.#surface; }
  set surface(surface: Surface) {
    if (!surfaces.includes(surface)) throw new TypeError("Unknown visualization surface.");
    if (surface === this.#surface) return;
    this.#surface = surface;
    for (const [id, target] of this.#targets) target.hidden = surface !== id;
    if (this.isConnected) this.#mount();
  }

  get layerTree(): LayerTree { return this.#tree; }
  set layerTree(tree: LayerTree) {
    this.#tree = tree;
    this.#refresh();
  }

  setViewport(selection: Omit<Selection, "variable">): void {
    this.#viewportSelection = structuredClone(selection);
    this.#refresh();
  }

  connect(reader: LayerReader, renderers: ReadonlyMap<Surface, RendererFactory>): void {
    this.#reader = reader;
    this.#renderers = new Map(renderers);
    if (this.isConnected) this.#mount();
  }

  #mount(): void {
    this.#dispose();
    const target = this.#targets.get(this.#surface);
    const renderer = target && this.#renderers.get(this.#surface)?.(target);
    if (renderer && this.#reader) {
      this.#renderer = renderer;
      this.#scene = new Scene(this.#reader, frame => renderer.present(frame));
    }
    this.#refresh();
  }

  #dispose(): void {
    this.#scene?.cancel();
    this.#scene = undefined;
    this.#renderer?.dispose();
    this.#renderer = undefined;
  }

  readonly #refresh = (): void => {
    const layout: Layout = this.#media?.matches ? "compact" : "wide";
    this.#viewport.dataset.layout = layout;
    void this.#scene?.update(this.#surface, layout, this.#tree, this.#viewportSelection).catch(error => {
      this.dispatchEvent(new CustomEvent("visualization-error", { detail: error }));
    });
  };
}
