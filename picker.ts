import { catalogAssets, listAsset, loadCatalog, openAsset, type Asset } from "./data.ts";

function required<T extends HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error("Picker template is missing " + selector);
  return element;
}

const form = required<HTMLFormElement>("#picker");
const search = required<HTMLInputElement>("#search");
const dataset = required<HTMLSelectElement>("#dataset");
const resource = required<HTMLSelectElement>("#resource");
const load = required<HTMLButtonElement>("#load");
const cancel = required<HTMLButtonElement>("#cancel");
const parent = required<HTMLButtonElement>("#parent");
const status = required<HTMLParagraphElement>("#status");
const number = new Intl.NumberFormat();
let operation: AbortController | undefined;
let visible: readonly Asset[] = [];
const roots: Array<readonly Asset[]> = [];

function list(assets: readonly Asset[]): void {
  visible = assets;
  resource.replaceChildren(...assets.map((asset, index) => {
    const url = new URL(asset.url);
    const name = url.pathname.split("/").filter(Boolean).at(-1) ?? url.hostname;
    return new Option(`${url.hostname} · ${name}`, String(index));
  }));
  resource.disabled = !assets.length;
  load.disabled = !assets.length;
  parent.hidden = !roots.length;
}

async function loadChoice(asset: Asset, signal: AbortSignal): Promise<void> {
  if (asset.kind === "directory") {
    const entries = await listAsset(asset, signal);
    signal.throwIfAborted();
    roots.push(visible);
    list(entries);
    status.textContent = `${number.format(entries.length)} ${entries.length === 1 ? "resource" : "resources"} in this directory.`;
    return;
  }

  const response = await openAsset(asset, signal);
  const reader = response.body!.getReader();
  let bytes = 0;
  let lastUpdate = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (performance.now() - lastUpdate >= 1000) {
        lastUpdate = performance.now();
        status.textContent = `Loaded ${number.format(bytes)} bytes…`;
      }
    }
  } finally { await reader.cancel(); }
  const expected = response.headers.get("content-length");
  if (!response.headers.get("content-encoding") && expected !== null && Number(expected) !== bytes) {
    throw new Error("The resource ended before the declared length.");
  }
  if (!bytes) throw new Error("The resource was empty.");
  signal.throwIfAborted();
  status.textContent = `Loaded ${number.format(bytes)} bytes.`;
  form.dispatchEvent(new CustomEvent("wiggle-resource-loaded", { bubbles: true, detail: { asset, bytes } }));
}

function stop(): void {
  operation?.abort();
  operation = undefined;
  cancel.disabled = true;
}

form.addEventListener("submit", event => {
  event.preventDefault();
  const asset = visible[Number(resource.value)];
  if (!asset) return;
  stop();
  const current = new AbortController();
  operation = current;
  cancel.disabled = false;
  load.disabled = true;
  status.textContent = "Loading resource…";
  void loadChoice(asset, current.signal).catch((error: unknown) => {
    if (operation === current) status.textContent = String(error);
  }).finally(() => {
    if (operation !== current) return;
    operation = undefined;
    cancel.disabled = true;
    load.disabled = !visible.length;
  });
});
cancel.addEventListener("click", () => {
  stop();
  load.disabled = !visible.length;
  status.textContent = "Loading canceled.";
});
parent.addEventListener("click", () => {
  stop();
  list(roots.pop() ?? []);
  status.textContent = "Select a resource to load.";
});

async function start(): Promise<void> {
  const catalog = await loadCatalog(new URL("./catalog.json", document.baseURI));
  const datasets = [...catalog.values()].filter(entry => entry.kind === "dataset")
    .sort((first, second) => first.name.localeCompare(second.name));
  const byDataset = new Map<string, Asset[]>();
  for (const asset of catalogAssets(catalog)) {
    for (const id of asset.datasets) {
      const group = byDataset.get(id) ?? [];
      group.push(asset);
      byDataset.set(id, group);
    }
  }
  const updateResources = () => {
    stop();
    roots.length = 0;
    list(byDataset.get(dataset.value) ?? []);
    status.textContent = visible.length ? "Select a resource to load." : "No matching datasets.";
  };
  function filter(): void {
    const needle = search.value.trim().toLowerCase();
    const previous = dataset.value;
    const matches = datasets.filter(entry => `${entry.name} ${entry.id} ${entry.categories.flat().join(" ")}`
      .toLowerCase().includes(needle));
    dataset.replaceChildren(...matches.map(entry => new Option(entry.name, entry.id)));
    if (matches.some(entry => entry.id === previous)) dataset.value = previous;
    dataset.disabled = !matches.length;
    updateResources();
  }
  search.addEventListener("input", filter);
  dataset.addEventListener("change", updateResources);
  resource.addEventListener("change", () => {
    stop();
    load.disabled = !visible.length;
    status.textContent = "Select a resource to load.";
  });
  search.disabled = false;
  filter();
}

void start().catch((error: unknown) => { status.textContent = String(error); });
