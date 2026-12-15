/// <reference types="vite/client" />

if (import.meta.env.PROD && "serviceWorker" in navigator && globalThis.isSecureContext) {
  const workerUrl = new URL("./service-worker.js", document.baseURI);
  void navigator.serviceWorker.register(workerUrl).catch((error: unknown) => {
    window.dispatchEvent(new CustomEvent("wiggle-offline-error", { detail: error }));
  });
}
