import type { SourceState, TerrainModel } from "../data/protocols.ts";
import { duringLoad } from "./loading.ts";

interface Control {
  input: HTMLInputElement;
  status: HTMLElement;
}

function stateText(state: SourceState): string {
  if (!state.enabled) return "Disabled";
  const seconds = Math.ceil((state.retryAt - Date.now()) / 1_000);
  if (seconds > 0) return `Retrying in ${seconds}s`;
  return state.failures > 0 ? "Retry available" : "Enabled";
}

export function mountSourceControls(
  container: HTMLElement,
  terrain: TerrainModel,
  changed: () => void,
): () => Promise<void> {
  const controls = new Map<number, Control>();
  let retryTimer: number | undefined;
  terrain.sources.slice(1).forEach((source, index) => {
    const sourceIndex = index + 1;
    const label = document.createElement("label");
    const input = document.createElement("input");
    const description = document.createElement("span");
    const status = document.createElement("small");
    input.type = "checkbox";
    input.checked = true;
    description.textContent = `${source.name} · ${source.arcSeconds < 60
      ? `${source.arcSeconds}″` : `${source.arcSeconds / 60}′`}`;
    status.textContent = "Enabled";
    label.append(input, description, status);
    container.append(label);
    controls.set(sourceIndex, { input, status });
    input.addEventListener("change", () => {
      input.disabled = true;
      void duringLoad(() => terrain.setSourceEnabled(sourceIndex, input.checked)).then(states => {
        render(states);
        changed();
      }).catch(() => refresh()).finally(() => {
        input.disabled = false;
      });
    });
  });

  function render(states: SourceState[]): void {
    window.clearTimeout(retryTimer);
    for (const state of states) {
      const control = controls.get(state.sourceIndex);
      if (!control) continue;
      control.input.checked = state.enabled;
      control.status.textContent = stateText(state);
    }
    const retryAt = Math.min(...states.filter(state => state.enabled && state.retryAt > Date.now())
      .map(state => state.retryAt));
    if (Number.isFinite(retryAt)) retryTimer = window.setTimeout(() => render(states), retryAt - Date.now());
  }

  async function refresh(): Promise<void> {
    render(await terrain.sourceStates());
  }

  new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) void refresh();
  }).observe(container);
  void refresh();
  return refresh;
}
