/// <reference types="vite/client" />

import { catalogPath } from "./data/catalog/cache.ts";
import { createDataLayer } from "./data/client.ts";
import { mountDatasourceSelector } from "./datasource-selector.ts";

const data = createDataLayer(new URL(catalogPath, document.baseURI));
const status = document.getElementById("status")!;
const fields = new Intl.NumberFormat();

window.addEventListener("pagehide", (event) => {
    if (!event.persisted) data.close();
});

if (import.meta.env.PROD && "serviceWorker" in navigator && isSecureContext) {
    void navigator.serviceWorker
        .register(new URL("service-worker.js", document.baseURI), {
            type: "module",
        })
        .catch((error: unknown) =>
            console.warn(
                "Datasource service worker registration failed",
                error,
            ),
        );
}

try {
    const summary = await data.load();
    document.getElementById("source-sha256")!.textContent =
        summary.sourceSha256;
    document.getElementById("datasets")!.textContent = fields.format(
        summary.datasets,
    );
    document.getElementById("models")!.textContent = fields.format(
        summary.models,
    );
    document.getElementById("resources")!.textContent = fields.format(
        summary.resources,
    );
    document.getElementById("metadata")!.hidden = false;
    status.textContent = "Verified catalog loaded.";
    await mountDatasourceSelector(data);
} catch (error) {
    status.textContent =
        error instanceof Error
            ? error.message
            : "Unable to load the verified catalog.";
    data.close();
}
