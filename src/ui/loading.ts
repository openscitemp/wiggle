const pending = new Set<symbol>();

function loadingElement(): HTMLProgressElement {
  const element = document.querySelector<HTMLProgressElement>("#loading");
  if (!element) throw new Error("The loading indicator is missing.");
  return element;
}

export async function duringLoad<Result>(work: () => Promise<Result>): Promise<Result> {
  const key = Symbol("load");
  pending.add(key);
  loadingElement().hidden = false;
  try {
    return await work();
  } finally {
    pending.delete(key);
    loadingElement().hidden = pending.size === 0;
  }
}
