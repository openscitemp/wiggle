import { text } from "../common/validation.ts";
import { POWER_CLIMATOLOGY } from "../data/scientific-catalog.ts";
import { ImageServiceDataset, imageServiceDocument } from "./image-service.ts";
import { FieldError } from "./protocols.ts";

export async function openPowerClimatology(signal?: AbortSignal): Promise<ImageServiceDataset> {
  try {
    const item = await imageServiceDocument(new URL(POWER_CLIMATOLOGY.catalogUrl), 2 * 1024 * 1024, signal);
    const description = text(item.description, "Climatology description").replace(/<[^>]*>/gu, " ")
      .replace(/&(?:nbsp|#160);/giu, " ").replace(/\s+/gu, " ");
    const period = /Time\s*Extent\s*:\s*(\d{4})\/01\/01\s+to\s+(\d{4})\/12\/31/iu.exec(description);
    if (item.url !== POWER_CLIMATOLOGY.serviceUrl || item.access !== "public" || !period
      || Number(period[1]) !== POWER_CLIMATOLOGY.period[0] || Number(period[2]) !== POWER_CLIMATOLOGY.period[1]) {
      throw new FieldError("invalid-metadata", "NASA POWER's published climatology period or service changed; review the scenario profile before running it.");
    }
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof FieldError) throw error;
    throw new FieldError("invalid-metadata", `NASA POWER catalog could not be verified: ${String(error)}`);
  }
  const dataset = await ImageServiceDataset.open(POWER_CLIMATOLOGY.serviceUrl, signal);
  dataset.metadata.name = "NASA POWER monthly climatology · 2001–2025 · LST";
  dataset.metadata.provenance = [{ id: POWER_CLIMATOLOGY.serviceUrl, label: dataset.metadata.name,
    url: POWER_CLIMATOLOGY.catalogUrl }];
  return dataset;
}
