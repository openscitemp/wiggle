import type { ProgressReporter } from "../data/protocols.ts";

const pending = new Map<symbol, number>();
let hideTimer: number | undefined;

function required<ElementType extends HTMLElement>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (!element) throw new Error(`The loading indicator is missing ${selector}.`);
  return element;
}

function render(): void {
  const container = required<HTMLElement>("#loading");
  const progress = required<HTMLProgressElement>("#loading-progress");
  const output = required<HTMLOutputElement>("#loading-percent");
  const percentage = pending.size === 0
    ? 100
    : Math.round(Array.from(pending.values()).reduce((sum, value) => sum + value, 0) / pending.size);
  progress.value = percentage;
  output.value = `${percentage}%`;
  container.hidden = false;
}

export async function duringLoad<Result>(work: (progress: ProgressReporter) => Promise<Result>): Promise<Result> {
  const key = Symbol("load");
  window.clearTimeout(hideTimer);
  if (Array.from(pending.values()).every(value => value === 100)) pending.clear();
  pending.set(key, 0);
  render();
  const report: ProgressReporter = percentage => {
    if (!pending.has(key)) return;
    pending.set(key, Math.max(0, Math.min(100, percentage)));
    render();
  };
  try {
    return await work(report);
  } finally {
    report(100);
    if (Array.from(pending.values()).every(value => value === 100)) {
      hideTimer = window.setTimeout(() => {
        if (!Array.from(pending.values()).every(value => value === 100)) return;
        pending.clear();
        required<HTMLElement>("#loading").hidden = true;
      }, 100);
    }
  }
}
