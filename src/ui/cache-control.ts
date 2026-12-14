import { CACHE_VERSION } from "../common/version.ts";

export async function registerCacheWorker(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  await navigator.serviceWorker.register(`./service-worker.js?v=${CACHE_VERSION}`, { scope: "./" });
}

export function mountCacheReset(button: HTMLButtonElement): void {
  button.addEventListener("click", () => {
    button.disabled = true;
    button.textContent = "Clearing…";
    void clearCachesAndReload();
  });
}

async function clearCachesAndReload(): Promise<void> {
  const keys = await caches.keys();
  await Promise.all(keys.filter(key => key.startsWith("wiggle-")).map(key => caches.delete(key)));
  const registration = await navigator.serviceWorker.getRegistration("./");
  await registration?.update();
  location.reload();
}
