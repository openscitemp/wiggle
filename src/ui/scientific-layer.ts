import type {
  FieldLayer, FieldReadRequest, OpenFieldResult, ScientificFieldService,
} from "../fields/protocols.ts";
import { ATLANTIC } from "../domain/geo.ts";
import type { ViewName } from "./widgets.ts";

const MAX_FILE_BYTES = 100 * 1_024 * 1_024;

function required<ElementType extends HTMLElement>(id: string): ElementType {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing scientific-layer element: #${id}`);
  return element as ElementType;
}

export class ScientificLayerController {
  private abort?: AbortController;
  private animation?: number;
  private field?: OpenFieldResult;
  private readonly file = required<HTMLInputElement>("field-file");
  private readonly load = required<HTMLButtonElement>("field-load");
  private readonly status = required<HTMLElement>("field-status");
  private readonly provenance = required<HTMLElement>("field-provenance");
  private readonly source = required<HTMLAnchorElement>("field-source");
  private readonly url = required<HTMLInputElement>("field-url");
  private readonly variable = required<HTMLSelectElement>("field-variable");
  private readonly vector = required<HTMLSelectElement>("field-vector");
  private readonly axes = required<HTMLElement>("field-axes");
  private readonly animate = required<HTMLInputElement>("field-animate");
  private readonly contours = required<HTMLInputElement>("field-contours");
  private readonly visible = required<HTMLInputElement>("field-visible");

  constructor(
    private readonly service: ScientificFieldService,
    private readonly view: () => ViewName,
    private readonly render: (layer: FieldLayer) => void,
    private readonly layerId = "interactive-field",
  ) {
    this.load.addEventListener("click", () => void this.open());
    this.variable.addEventListener("change", () => {
      this.mountAxes();
      void this.refresh();
    });
    this.vector.addEventListener("change", () => void this.refresh());
    this.contours.addEventListener("change", () => void this.refresh());
    this.animate.addEventListener("change", () => this.updateAnimation());
    this.visible.addEventListener("change", () => {
      if (this.visible.checked) void this.refresh();
      else {
        this.abort?.abort();
        this.render({ id: this.layerId });
      }
    });
  }

  async refresh(): Promise<void> {
    const opened = this.field;
    if (!opened) return;
    if (!this.visible.checked) {
      this.render({ id: this.layerId });
      return;
    }
    this.abort?.abort();
    const abort = this.abort = new AbortController();
    const indices = Object.fromEntries(Array.from(this.axes.querySelectorAll<HTMLInputElement>("input[type=range]"))
      .map(input => [input.name, input.valueAsNumber]));
    const currentView = this.view();
    const request: FieldReadRequest = { indices, variableId: this.variable.value || undefined };
    if (opened.metadata.defaultKind === "features") request.kind = "features";
    else if (opened.metadata.defaultKind === "points") {
      request.kind = "points";
      request.width = 1000;
      request.height = 500;
    } else if (currentView === "section") {
      request.bounds = [ATLANTIC.west, ATLANTIC.latitude - 1, ATLANTIC.east, ATLANTIC.latitude + 1];
      request.kind = "section";
      request.width = 720;
    }
    else {
      request.bounds = [-180, -90, 180, 90];
      request.width = 720;
      request.height = 360;
      if (this.vector.value) {
        request.kind = "vector";
        request.vectorVariableId = this.vector.value;
      } else if (this.contours.checked) {
        request.kind = "contours";
        request.contourLevels = [];
      } else request.kind = "scalar";
    }
    this.status.textContent = "Reading field…";
    try {
      const batch = await this.service.read(opened.fieldId, request, abort.signal);
      if (abort !== this.abort) return;
      this.render({ batch, id: this.layerId, metadata: opened.metadata });
      this.status.textContent = `${opened.metadata.name} · ${batch.kind}`;
    } catch (error) {
      if (abort.signal.aborted) return;
      this.render({ id: this.layerId });
      this.status.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private async open(): Promise<void> {
    this.load.disabled = true;
    try {
      const selected = this.file.files?.[0];
      if (!selected && this.url.value.trim() === "") throw new Error("Choose a file or enter a data URL.");
      if (selected && selected.size > MAX_FILE_BYTES) throw new Error("Scientific files may not exceed 100 MB.");
      const source = selected
        ? { bytes: await selected.arrayBuffer(), kind: "file" as const, name: selected.name }
        : { kind: "url" as const, url: new URL(this.url.value.trim(), document.baseURI).href };
      if (this.field) {
        const { fieldId } = this.field;
        this.abort?.abort();
        this.field = undefined;
        this.render({ id: this.layerId });
        this.provenance.hidden = true;
        this.mountVariables();
        this.mountAxes();
        this.updateAnimation();
        await this.service.close(fieldId);
      }
      this.status.textContent = "Opening field…";
      this.field = await this.service.open(source);
      this.visible.checked = true;
      const provenance = this.field.metadata.provenance[0];
      this.source.textContent = provenance?.label ?? this.field.metadata.name;
      const sourceUrl = provenance?.url ?? (source.kind === "url" ? source.url : undefined);
      if (sourceUrl) this.source.href = sourceUrl;
      else this.source.removeAttribute("href");
      this.provenance.hidden = false;
      this.mountVariables();
      this.mountAxes();
      this.updateAnimation();
      await this.refresh();
    } catch (error) {
      this.status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.load.disabled = false;
    }
  }

  private mountVariables(): void {
    const variables = this.field?.metadata.variables ?? [];
    const vectors = variables.filter(variable => variable.kind === "vector-component");
    this.variable.replaceChildren(...variables.map(variable => new Option(variable.name, variable.id)));
    this.vector.replaceChildren(new Option("Scalar", ""), ...vectors.map(variable => new Option(variable.name, variable.id)));
    this.variable.hidden = variables.length === 0;
    this.vector.hidden = vectors.length < 2;
    for (const label of this.vector.labels) label.hidden = this.vector.hidden;
    this.contours.disabled = variables.length === 0;
  }

  private mountAxes(): void {
    const variable = this.field?.metadata.variables.find(candidate => candidate.id === this.variable.value);
    const controls = (variable?.axes ?? []).filter(axis => axis.role !== "x" && axis.role !== "y" && axis.length > 1)
      .map(axis => {
        const label = document.createElement("label");
        label.textContent = `${axis.name} `;
        const output = document.createElement("output");
        const input = document.createElement("input");
        input.type = "range";
        input.name = axis.name;
        input.min = "0";
        input.max = String(axis.length - 1);
        input.value = "0";
        const update = (): void => {
          const coordinate = axis.coordinates?.[input.valueAsNumber];
          output.textContent = `${coordinate ?? input.valueAsNumber}${coordinate !== undefined && axis.units ? ` ${axis.units}` : ""}`;
        };
        input.addEventListener("input", () => {
          update();
          void this.refresh();
        });
        update();
        label.append(input, output);
        return label;
      });
    this.axes.replaceChildren(...controls);
  }

  private updateAnimation(): void {
    if (this.animation !== undefined) window.clearInterval(this.animation);
    this.animation = undefined;
    if (!this.animate.checked) return;
    const time = Array.from(this.axes.querySelectorAll<HTMLInputElement>("input[type=range]"))
      .find(input => this.field?.metadata.variables.find(variable => variable.id === this.variable.value)
        ?.axes.some(axis => axis.name === input.name && axis.role === "time"));
    if (!time) {
      this.animate.checked = false;
      return;
    }
    this.animation = window.setInterval(() => {
      time.valueAsNumber = time.valueAsNumber >= Number(time.max) ? Number(time.min) : time.valueAsNumber + 1;
      time.dispatchEvent(new Event("input"));
    }, 800);
  }
}
