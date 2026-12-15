import { FieldError, type ScientificFieldService } from "../fields/protocols.ts";
import { scenarioInterval } from "./calendar.ts";
import { ScenarioForcingProvider } from "./forcing.ts";
import type { ScenarioDefinition, ScenarioFactory, ScenarioModel, ScenarioResult, ScenarioService, ScenarioStep } from "./protocols.ts";

interface Slot {
  current?: AbortController;
  forcing: ScenarioForcingProvider;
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
      const forcing = new ScenarioForcingProvider(this.fields, definition);
      const model = await factory(definition, signal);
      if (signal?.aborted) { model.close(); signal.throwIfAborted(); }
      const scenarioId = ++this.nextId;
      this.slots.set(scenarioId, { forcing, epoch: 0, lifetime: new AbortController(), model, tail: Promise.resolve() });
      return { metadata: structuredClone(model.metadata), scenarioId };
    } finally { this.opening--; }
  }

  advance(scenarioId: number, step: ScenarioStep, signal?: AbortSignal): Promise<ScenarioResult> {
    const slot = this.slot(scenarioId);
    const epoch = slot.epoch;
    step = structuredClone(step);
    try { scenarioInterval(step); }
    catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
    return this.enqueue(slot, async () => {
      if (epoch !== slot.epoch) throw new FieldError("cancelled", "The scenario was reset before this step began.");
      const current = slot.current = new AbortController();
      const combined = AbortSignal.any([slot.lifetime.signal, current.signal, ...(signal ? [signal] : [])]);
      try {
        combined.throwIfAborted();
        const { inputs, metadata } = await slot.forcing.read(step, combined);
        combined.throwIfAborted();
        const result = await slot.model.advance(inputs, step, combined);
        const outputs = Object.fromEntries(Object.entries(result.outputs).map(([name, batch]) => [name,
          batch.kind === "scalar" || batch.kind === "vector"
            ? { ...batch, bounds: structuredClone(batch.bounds), topology: structuredClone(batch.topology) } : batch]));
        return { ...result, outputs, forcing: metadata };
      } finally { if (slot.current === current) slot.current = undefined; }
    });
  }

  reset(scenarioId: number): Promise<void> {
    const slot = this.slot(scenarioId);
    slot.epoch++;
    slot.current?.abort();
    return this.enqueue(slot, async () => { slot.model.reset(); await slot.forcing.close(); });
  }

  async close(scenarioId: number): Promise<void> {
    const slot = this.slots.get(scenarioId);
    if (!slot) return;
    this.slots.delete(scenarioId);
    slot.lifetime.abort();
    await slot.tail;
    try { await slot.forcing.close(); }
    finally { slot.model.close(); }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.slots.keys()].map(id => this.close(id)));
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
