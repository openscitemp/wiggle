import type { ElevationFrame, ElevationGridQuery, TerrainModel } from "../data/protocols.ts";

export type TerrainViewState =
  | { phase: "idle" | "moving" | "rendering" | "ready" }
  | { phase: "loading"; percentage: number }
  | { phase: "error"; error: unknown };

/** Owns view generations and presentation feedback; the loader owns all data decisions. */
export class TerrainViewport {
  private current?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private acceptedKey?: string;
  private pendingKey?: string;
  private disposed = false;
  state: TerrainViewState = { phase: "idle" };

  constructor(
    private readonly data: Pick<TerrainModel, "sampleGrid">,
    private readonly render: (frame: ElevationFrame, grid: ElevationGridQuery) => void,
    private readonly changed: (state: TerrainViewState) => void,
    private readonly delay = 150,
    private readonly constrain?: (signal: AbortSignal) => Promise<void>,
  ) {}

  moving(): void {
    clearTimeout(this.timer);
    this.current?.abort();
    this.current = undefined;
    if (!this.disposed) this.publish({ phase: "moving" });
  }

  settled(grid?: ElevationGridQuery): void {
    if (this.disposed) return;
    this.moving();
    const key = grid ? JSON.stringify(grid) : undefined;
    if (key && this.acceptedKey === key) { this.publish({ phase: "ready" }); return; }
    const current = this.current = new AbortController();
    this.timer = setTimeout(() => {
      this.publish({ phase: "loading", percentage: 0 });
      const data = grid ? this.data.sampleGrid(grid, current.signal, percentage => {
        if (this.current === current && !current.signal.aborted) this.publish({ phase: "loading", percentage });
      }) : Promise.resolve(undefined);
      void Promise.all([data, this.constrain?.(current.signal)]).then(([frame]) => {
        if (this.current !== current || current.signal.aborted) return;
        if (!frame || !grid) { this.publish({ phase: "idle" }); return; }
        this.acceptedKey = undefined;
        this.render(frame, grid);
        if (frame.issues?.length) {
          this.acceptedKey = undefined;
          this.publish({ phase: "error", error: new Error(frame.issues.map(issue => issue.message).join(" ")) });
          return;
        }
        this.pendingKey = key;
        this.publish({ phase: "rendering" });
      }).catch((error: unknown) => {
        if (this.current === current && !current.signal.aborted) {
          this.publish({ phase: "error", error });
          current.abort();
        }
      });
    }, this.delay);
  }

  presented(): void {
    if (this.state.phase === "rendering") {
      this.acceptedKey = this.pendingKey;
      this.publish({ phase: "ready" });
    }
  }

  invalidate(): void {
    this.acceptedKey = undefined;
    this.moving();
  }

  dispose(): void {
    this.disposed = true;
    this.moving();
  }

  private publish(state: TerrainViewState): void {
    this.state = state;
    this.changed(state);
  }
}
