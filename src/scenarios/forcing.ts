import { FieldError, type FieldMetadata, type FieldSelection, type FieldSource, type OpenFieldResult, type ScalarTile,
  type ScientificFieldService } from "../fields/protocols.ts";
import { scenarioInterval, utcHour } from "./calendar.ts";
import type { ScenarioDefinition, ScenarioForcingMetadata, ScenarioInput, ScenarioStep } from "./protocols.ts";

export function inputProvenance(input: ScenarioInput): FieldMetadata["provenance"] {
  if ("field" in input) return input.field.metadata.provenance;
  return [...new Map(input.forcing.frames.map(frame => [sourceKey(frame.source), frame.source])).values()].map(source => ({
    id: sourceKey(source), label: source.kind === "url" ? source.url : source.id,
    url: source.kind === "url" ? source.url : undefined,
  }));
}

function sourceKey(source?: Exclude<FieldSource, { kind: "file" }>): string {
  return source === undefined ? "" : source.kind === "url" ? source.url : `provider:${source.id}`;
}

export class ScenarioForcingProvider {
  private owned?: { key: string; field: OpenFieldResult };

  constructor(private readonly fields: ScientificFieldService, private readonly definition: ScenarioDefinition) {
    if (Object.keys(definition.inputs).length > 16) throw new FieldError("size-limit", "A scenario supports at most 16 forcing inputs.");
    for (const input of Object.values(definition.inputs)) {
      if ("field" in input) continue;
      const forcing = input.forcing;
      if (forcing.calendar !== "gregorian" || forcing.kind !== "dated" && forcing.kind !== "climatology") {
        throw new FieldError("unsupported", "Scenario forcing requires an explicit Gregorian dated or climatological calendar.");
      }
      if (forcing.frames.length < 1 || forcing.frames.length > 512) {
        throw new FieldError("size-limit", "A forcing series requires 1 to 512 explicit frames.");
      }
      for (const frame of forcing.frames) {
        if (Object.keys(frame.coordinates ?? {}).length > 8 || Object.entries(frame.coordinates ?? {}).some(([axis, value]) =>
          axis.length === 0 || !Number.isFinite(value) || Object.hasOwn(frame.selection.indices ?? {}, axis))) {
          throw new FieldError("invalid-request", "Forcing coordinates must be finite and use distinct named axes from index selections (at most eight).");
        }
        if (frame.source.kind === "provider") {
          if (typeof frame.source.id !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/u.test(frame.source.id)) {
            throw new FieldError("invalid-request", "A forcing frame needs a valid registered provider identifier.");
          }
          continue;
        }
        let url: URL;
        try { url = new URL(frame.source.url); }
        catch { throw new FieldError("invalid-request", "A forcing frame needs a public HTTP(S) source URL."); }
        if (frame.source.kind !== "url" || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
          throw new FieldError("invalid-request", "A forcing frame needs a public HTTP(S) source URL.");
        }
      }
      if (forcing.kind === "dated") {
        let previousEnd = Number.NEGATIVE_INFINITY;
        for (const frame of forcing.frames) {
          const start = utcHour(frame.start);
          const end = utcHour(frame.end);
          if (start >= end || start < previousEnd) throw new FieldError("invalid-request", "Dated forcing frames must be ordered, non-overlapping intervals.");
          previousEnd = end;
        }
      } else {
        const [first, last] = forcing.period;
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last > 9999 || first > last
          || forcing.frames.length !== 12 || new Set(forcing.frames.map(frame => frame.month)).size !== 12
          || forcing.frames.some(frame => !Number.isSafeInteger(frame.month) || frame.month < 1 || frame.month > 12)) {
          throw new FieldError("invalid-request", "Climatology requires its reference period and exactly twelve distinct calendar months.");
        }
      }
    }
  }

  async read(step: ScenarioStep, signal: AbortSignal): Promise<{
    inputs: Record<string, ScalarTile>; metadata: Record<string, ScenarioForcingMetadata>;
  }> {
    signal.throwIfAborted();
    const interval = scenarioInterval(step);
    const start = new Date(interval.start).toISOString().replace(".000Z", "Z");
    const end = new Date(interval.end).toISOString().replace(".000Z", "Z");
    const resolved = Object.entries(this.definition.inputs).map(([name, input]) => {
      if ("field" in input) return { name, input, field: input.field,
        selection: { ...input.selection, ...step.selections?.[name] },
        temporal: { kind: "field" as const, start, end } };
      if (step.selections?.[name]) throw new FieldError("invalid-request", `Managed forcing ${name} owns its frame selection.`);
      const forcing = input.forcing;
      const frame = forcing.kind === "dated"
        ? forcing.frames.find(value => utcHour(value.start) === interval.start && utcHour(value.end) === interval.end)
        : step.months === 1 ? forcing.frames.find(value => value.month === new Date(interval.start).getUTCMonth() + 1) : undefined;
      if (!frame) throw new FieldError("invalid-request", `Forcing ${name} has no frame matching the complete scenario interval.`);
      return { name, input, source: frame.source, selection: frame.selection, coordinates: frame.coordinates,
        temporal: { calendar: forcing.calendar, kind: forcing.kind, start, end,
          ...(forcing.kind === "climatology" ? { period: forcing.period } : {}) } };
    });
    // Keep reads for the same dataset together while retaining at most one owned source handle.
    resolved.sort((first, second) => sourceKey(first.source).localeCompare(sourceKey(second.source)));
    const inputs: Record<string, ScalarTile> = {};
    const metadata: Record<string, ScenarioForcingMetadata> = {};
    try {
      for (const item of resolved) {
        signal.throwIfAborted();
        let field = item.field;
        if (!field && item.source) {
          if (this.owned?.key !== sourceKey(item.source)) {
            await this.close();
            field = await this.fields.open(item.source, signal);
            this.owned = { key: sourceKey(item.source), field };
            signal.throwIfAborted();
          } else field = this.owned.field;
        }
        if (!field) throw new FieldError("invalid-request", "A forcing input needs a field or a managed source.");
        let selection: FieldSelection = item.selection;
        const variable = selection.variableId === undefined ? field.metadata.variables[0]
          : field.metadata.variables.find(value => value.id === selection.variableId);
        if (item.coordinates) {
          const indices = { ...selection.indices };
          for (const [name, coordinate] of Object.entries(item.coordinates)) {
            const axes = variable?.axes.filter(axis => axis.name === name);
            const axis = axes?.length === 1 ? axes[0] : undefined;
            const matches = axis?.coordinates?.flatMap((value, index) => value === coordinate ? [index] : []) ?? [];
            if (matches.length !== 1 || matches[0] >= (axis?.length ?? 0)) {
              throw new FieldError("invalid-metadata", `Forcing ${item.name} needs one declared ${name} coordinate equal to ${coordinate}.`);
            }
            indices[name] = matches[0];
          }
          selection = { ...selection, indices };
        }
        if (variable?.axes.some(axis => axis.role === "time" && axis.calendar
          && !["standard", "gregorian", "proleptic_gregorian"].includes(axis.calendar))) {
          throw new FieldError("unsupported", `Forcing ${item.name} declares an unsupported source calendar.`);
        }
        const { width, height, bounds } = this.definition.grid;
        const batch = await this.fields.read(field.fieldId, { ...selection, bounds, width, height,
          kind: "scalar", resampling: item.input.resampling }, signal);
        if (batch.kind !== "scalar" || batch.width !== width || batch.height !== height
          || batch.values.length !== width * height || batch.mask.length !== width * height
          || batch.bounds.length !== 4 || batch.bounds.some((value, index) => value !== bounds[index])) {
          throw new FieldError("invalid-metadata", `Scenario input ${item.name} must be scalar and match the scenario grid.`);
        }
        inputs[item.name] = batch;
        metadata[item.name] = structuredClone({ ...item.temporal, provenance: field.metadata.provenance, selection });
      }
      signal.throwIfAborted();
      return { inputs, metadata };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.owned) {
      await this.fields.close(this.owned.field.fieldId);
      this.owned = undefined;
    }
  }
}
