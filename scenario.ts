import type { Model } from "./catalog.ts";
import type { Batch } from "./data.ts";

export interface Step {
  readonly start: string;
  readonly end: string;
  readonly forcing: Readonly<Record<string, Batch>>;
}
export interface ModelKernel {
  advance(step: Step, signal: AbortSignal): Promise<Readonly<Record<string, Batch>>>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export class ScenarioSession {
  readonly #lifetime = new AbortController();
  #tail: Promise<unknown> = Promise.resolve();
  #end?: number;
  #closed?: Promise<void>;

  readonly #definition: Model;
  readonly #kernel: ModelKernel;

  constructor(definition: Model, kernel: ModelKernel) {
    this.#definition = definition;
    this.#kernel = kernel;
  }

  #queue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  advance(step: Step, signal: AbortSignal): Promise<Readonly<Record<string, Batch>>> {
    return this.#queue(async () => {
      const work = AbortSignal.any([this.#lifetime.signal, signal]);
      work.throwIfAborted();
      const from = Date.parse(step.start);
      const to = Date.parse(step.end);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || this.#end !== undefined && from !== this.#end) {
        throw new RangeError("Model intervals must be ordered and contiguous.");
      }
      for (const input of this.#definition.inputs) {
        if (!Object.hasOwn(step.forcing, input.id)) throw new TypeError("Missing model input: " + input.id);
      }
      // Kernels resolve with the committed result or reject before mutating model state.
      const outputs = await this.#kernel.advance(step, work);
      this.#end = to;
      return outputs;
    });
  }

  reset(): Promise<void> {
    return this.#queue(async () => {
      this.#lifetime.signal.throwIfAborted();
      await this.#kernel.reset();
      this.#end = undefined;
    });
  }

  close(): Promise<void> {
    if (this.#closed) return this.#closed;
    this.#lifetime.abort();
    return this.#closed = this.#queue(() => this.#kernel.close());
  }
}
