export class ViewportRequests {
  private constraint?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly delayMilliseconds = 150) {}

  moving(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.constraint?.abort();
  }

  settled(run: () => void): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      run();
    }, this.delayMilliseconds);
  }

  begin(): AbortController {
    this.constraint?.abort();
    return this.constraint = new AbortController();
  }

  isCurrent(request: AbortController): boolean {
    return request === this.constraint && !request.signal.aborted;
  }
}
