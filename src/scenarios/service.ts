import { FieldError, type ScalarTile, type ScientificFieldService } from "../fields/protocols.ts";
import type { ScenarioDefinition, ScenarioFactory, ScenarioModel, ScenarioResult, ScenarioService, ScenarioStep } from "./protocols.ts";

interface Slot {
  current?: AbortController;
  definition: ScenarioDefinition;
  epoch: number;
  lifetime: AbortController;
  model: ScenarioModel;
  tail: Promise<void>;
}

export class ScenarioManager implements ScenarioService {
  private readonly slots = new Map<number, Slot>();
  private nextId = 0;
  private opening = 0;

  constructor(private readonly fields: ScientificFieldService, private readonly models: Readonly<Record<string, ScenarioFactory>>) {}

  async open(definition: ScenarioDefinition, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.slots.size + this.opening >= 2) throw new FieldError("size-limit", "Close a scenario before opening another one.");
    const { bounds, height, width } = definition.grid;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 2 || height < 2
      || width * height > 262_144 || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] < -180 || bounds[2] > 180 || bounds[1] < -90 || bounds[3] > 90
      || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
      throw new FieldError("invalid-request", "A scenario needs ordered geographic bounds and 4 to 262,144 grid cells.");
    }
    const factory = Object.hasOwn(this.models, definition.model) ? this.models[definition.model] : undefined;
    if (!factory) throw new FieldError("unsupported", `Unknown scenario model: ${definition.model}.`);
    definition = structuredClone(definition);
    this.opening++;
    try {
      const model = await factory(definition, signal);
      if (signal?.aborted) { model.close(); signal.throwIfAborted(); }
      const scenarioId = ++this.nextId;
      this.slots.set(scenarioId, { definition, epoch: 0, lifetime: new AbortController(), model, tail: Promise.resolve() });
      return { metadata: model.metadata, scenarioId };
    } finally { this.opening--; }
  }

  advance(scenarioId: number, step: ScenarioStep, signal?: AbortSignal): Promise<ScenarioResult> {
    const slot = this.slot(scenarioId);
    const epoch = slot.epoch;
    const date = Date.parse(step.date);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/u.test(step.date) || !Number.isFinite(date)
      || new Date(date).toISOString().replace(".000Z", "Z") !== step.date
      || !Number.isSafeInteger(step.hours) || step.hours < 1 || step.hours > 24) {
      return Promise.reject(new FieldError("invalid-request", "A scenario step needs an exact UTC hour and 1 to 24 hours."));
    }
    return this.enqueue(slot, async () => {
      if (epoch !== slot.epoch) throw new FieldError("cancelled", "The scenario was reset before this step began.");
      const current = slot.current = new AbortController();
      const combined = AbortSignal.any([slot.lifetime.signal, current.signal, ...(signal ? [signal] : [])]);
      try {
        combined.throwIfAborted();
        const inputs: Record<string, ScalarTile> = {};
        for (const [name, input] of Object.entries(slot.definition.inputs)) {
          const batch = await this.fields.read(input.field.fieldId,
            { ...input.selection, ...step.selections?.[name], ...slot.definition.grid, kind: "scalar", resampling: input.resampling }, combined);
          if (batch.kind !== "scalar") throw new FieldError("invalid-metadata", `Scenario input ${name} must be scalar.`);
          inputs[name] = batch;
        }
        combined.throwIfAborted();
        return await slot.model.advance(inputs, step, combined);
      } finally { if (slot.current === current) slot.current = undefined; }
    });
  }

  reset(scenarioId: number): Promise<void> {
    const slot = this.slot(scenarioId);
    slot.epoch++;
    slot.current?.abort();
    return this.enqueue(slot, () => { slot.model.reset(); return Promise.resolve(); });
  }

  async close(scenarioId: number): Promise<void> {
    const slot = this.slots.get(scenarioId);
    if (!slot) return;
    this.slots.delete(scenarioId);
    slot.lifetime.abort();
    await slot.tail;
    slot.model.close();
  }

  private slot(id: number): Slot {
    const slot = this.slots.get(id);
    if (!slot) throw new FieldError("invalid-request", `Unknown scenario: ${id}.`);
    return slot;
  }

  private enqueue<Result>(slot: Slot, operation: () => Promise<Result>): Promise<Result> {
    const result = slot.tail.then(() => { slot.lifetime.signal.throwIfAborted(); return operation(); });
    slot.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
