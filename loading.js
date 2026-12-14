const pending = new Set();

export function setLoading(key, busy) {
  if (busy) pending.add(key);
  else pending.delete(key);
  document.getElementById("loading").hidden = pending.size === 0;
}

export async function duringLoad(work) {
  const key = Symbol();
  setLoading(key, true);
  try {
    return await work();
  } finally {
    setLoading(key, false);
  }
}
