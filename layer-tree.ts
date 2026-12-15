export const surfaces = ["map", "globe", "section"] as const;
export type Surface = typeof surfaces[number];
interface Node {
  readonly id: string;
  readonly visible?: boolean;
}
export interface Group extends Node {
  readonly kind: "group";
  readonly children: readonly LayerNode[];
}
export interface Layer extends Node {
  readonly kind: "layer";
  readonly source: Readonly<{ kind: "dataset" | "model"; id: string; variable: string }>;
  readonly surfaces?: readonly Surface[];
  readonly opacity?: number;
}
export type LayerNode = Group | Layer;

export class LayerTree {
  readonly roots: readonly LayerNode[];

  constructor(roots: readonly LayerNode[] = []) {
    const ids = new Set<string>();
    function clone(nodes: readonly LayerNode[], depth: number): readonly LayerNode[] {
      if (depth > 64 || ids.size + nodes.length > 10_000) throw new RangeError("Layer tree exceeds its structural budget.");
      return Object.freeze(nodes.map(node => {
        if (!node.id.trim() || ids.has(node.id)) throw new Error("Duplicate or empty layer ID: " + node.id);
        ids.add(node.id);
        if (node.kind === "group") return Object.freeze({ ...node, children: clone(node.children, depth + 1) });
        if (!node.source.id || !node.source.variable) throw new TypeError("Layer needs a source and variable.");
        if (node.opacity !== undefined && (!Number.isFinite(node.opacity) || node.opacity < 0 || node.opacity > 1)) {
          throw new RangeError("Layer opacity must be between zero and one.");
        }
        if (node.surfaces?.some(surface => !surfaces.includes(surface))) throw new TypeError("Unknown surface.");
        return Object.freeze({ ...node, source: Object.freeze({ ...node.source }),
          surfaces: node.surfaces && Object.freeze([...node.surfaces]) });
      }));
    }
    this.roots = clone(roots, 0);
  }

  visibleOn(surface: Surface): readonly Layer[] {
    function visit(nodes: readonly LayerNode[]): Layer[] {
      return nodes.flatMap(node => {
        if (node.visible === false) return [];
        if (node.kind === "group") return visit(node.children);
        return !node.surfaces || node.surfaces.includes(surface) ? [node] : [];
      });
    }
    return visit(this.roots);
  }
}
