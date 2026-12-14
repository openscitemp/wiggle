export class ViewLoadController {
  private constraint?: AbortController;
  private tile = new AbortController();
  private timeout: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly updateConstraint: () => void, private readonly delayMilliseconds = 150) {}

  get signal(): AbortSignal {
    return this.tile.signal;
  }

  cancel(): void {
    if (this.timeout !== undefined) clearTimeout(this.timeout);
    this.timeout = undefined;
    this.constraint?.abort();
    this.tile.abort();
    this.tile = new AbortController();
  }

  schedule(): void {
    this.constraint?.abort();
    if (this.timeout !== undefined) clearTimeout(this.timeout);
    this.timeout = setTimeout(() => {
      this.timeout = undefined;
      this.updateConstraint();
    }, this.delayMilliseconds);
  }

  start(): AbortController {
    this.constraint?.abort();
    return this.constraint = new AbortController();
  }

  isCurrent(request: AbortController): boolean {
    return request === this.constraint && !request.signal.aborted;
  }
}
