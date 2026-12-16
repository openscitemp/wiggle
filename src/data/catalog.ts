type ObjectRecord = Readonly<Record<string, unknown>>;
type ProbeKind = "file" | "directory" | "json" | "range" | "tiff";
export type Probe = Readonly<{ kind: ProbeKind; url: string }>;
export type Resource = ObjectRecord &
  Readonly<{
    kind: "file" | "directory" | "service";
    url: string;
    formats: readonly string[];
    provider: string;
    references: readonly string[];
    metadata?: ObjectRecord;
    probes?: readonly Probe[];
    verificationGroup?: string;
    canonicalProbe?: Probe;
  }>;
type Identity = ObjectRecord &
  Readonly<{
    id: string;
    name: string;
    categories: readonly (readonly string[])[];
  }>;
type Binding = ObjectRecord & Readonly<{ dataset: string }>;
type Profile = ObjectRecord &
  Readonly<{ id: string; bindings: Readonly<Record<string, Binding>> }>;
export type Dataset = Identity &
  Readonly<{ kind: "dataset"; resources: readonly Resource[] }>;
export type Model = Identity &
  Readonly<{
    kind: "model";
    profiles: readonly Profile[];
    inputs: readonly ObjectRecord[];
    outputs: readonly ObjectRecord[];
    parameters: readonly ObjectRecord[];
  }>;
export type CatalogEntry = Dataset | Model;
export type CatalogSummary = Readonly<{
  sourceSha256: string;
  datasets: number;
  models: number;
  resources: number;
}>;
export type EntrySummary = Readonly<
  Pick<CatalogEntry, "id" | "name" | "kind" | "categories">
>;
export type Catalog = Readonly<{
  summary: CatalogSummary;
  entries: readonly CatalogEntry[];
  byId: ReadonlyMap<string, CatalogEntry>;
}>;

function requireValue(condition: unknown, at: string): asserts condition {
  if (!condition) throw new TypeError(`Invalid catalog metadata at ${at}`);
}

function record(value: unknown, at: string): ObjectRecord {
  requireValue(value && typeof value === "object" && !Array.isArray(value), at);
  return value as ObjectRecord;
}

function list(value: unknown, at: string): readonly unknown[] {
  requireValue(Array.isArray(value), at);
  return value;
}

function identifier(value: unknown, at: string): asserts value is string {
  requireValue(typeof value === "string" && value.trim(), at);
}

function strings(value: unknown, at: string): void {
  for (const item of list(value, at)) identifier(item, at);
}

function publicUrl(value: unknown, at: string): void {
  const url = typeof value === "string" ? URL.parse(value) : null;
  requireValue(
    url?.protocol === "https:" && !url.username && !url.password,
    at,
  );
}

function probe(value: unknown, at: string): void {
  const { kind, url } = record(value, at);
  requireValue(
    kind === "file" ||
      kind === "directory" ||
      kind === "json" ||
      kind === "range" ||
      kind === "tiff",
    at,
  );
  publicUrl(url, at);
}

function resource(value: unknown, at: string): void {
  const item = record(value, at);
  const {
    kind,
    url,
    provider,
    formats,
    references,
    metadata,
    probes,
    verificationGroup,
    canonicalProbe,
  } = item;
  requireValue(
    kind === "file" || kind === "directory" || kind === "service",
    at,
  );
  publicUrl(url, `${at}.url`);
  identifier(provider, `${at}.provider`);
  strings(formats, `${at}.formats`);
  for (const reference of list(references, `${at}.references`))
    publicUrl(reference, `${at}.references`);
  if (metadata !== undefined) record(metadata, `${at}.metadata`);
  const checks = probes === undefined ? [] : list(probes, `${at}.probes`);
  if (kind === "service") requireValue(checks.length, `${at}.probes`);
  for (const check of checks) probe(check, `${at}.probes`);
  verificationGroupFields(verificationGroup, canonicalProbe, checks.length, at);
}

function verificationGroupFields(
  verificationGroup: unknown,
  canonicalProbe: unknown,
  checkCount: number,
  at: string,
): void {
  if (verificationGroup !== undefined) {
    identifier(verificationGroup, `${at}.verificationGroup`);
    requireValue(
      verificationGroup === verificationGroup.trim() && checkCount <= 1,
      `${at}.verificationGroup`,
    );
  }
  if (canonicalProbe !== undefined) {
    requireValue(verificationGroup, `${at}.canonicalProbe`);
    probe(canonicalProbe, `${at}.canonicalProbe`);
  }
}

function modelFields(entry: ObjectRecord, id: string): Model {
  requireValue(entry.kind === "model", `${id}.kind`);
  const inputs = new Set<string>();
  for (const field of ["inputs", "outputs", "parameters"] as const) {
    for (const item of list(entry[field], `${id}.${field}`)) {
      const itemId = record(item, `${id}.${field}`).id;
      identifier(itemId, `${id}.${field}.id`);
      if (field === "inputs") {
        requireValue(
          !inputs.has(itemId),
          `${id}.inputs (${itemId} is duplicated)`,
        );
        inputs.add(itemId);
      }
    }
  }
  for (const item of list(entry.profiles, `${id}.profiles`)) {
    const profile = record(item, `${id}.profiles`);
    identifier(profile.id, `${id}.profiles.id`);
    const bindings = Object.entries(record(profile.bindings, `${id}.bindings`));
    requireValue(
      bindings.length === inputs.size &&
        bindings.every(([input]) => inputs.has(input)),
      `${id}.${profile.id}.bindings (expected declared inputs)`,
    );
    for (const [, binding] of bindings) {
      identifier(
        record(binding, `${id}.bindings`).dataset,
        `${id}.bindings.dataset`,
      );
    }
  }
  return entry as Model;
}

function checkBindings(
  models: readonly Model[],
  byId: ReadonlyMap<string, CatalogEntry>,
): void {
  for (const model of models) {
    for (const profile of model.profiles) {
      for (const { dataset } of Object.values(profile.bindings)) {
        requireValue(
          byId.get(dataset)?.kind === "dataset",
          `${model.id}.${profile.id}.bindings (${dataset})`,
        );
      }
    }
  }
}

export function parseCatalog(value: unknown): Catalog {
  const root = record(value, "catalog");
  const { sourceSha256 } = root;
  requireValue(root.version === 2, "version");
  requireValue(
    typeof sourceSha256 === "string" && /^[a-f0-9]{64}$/u.test(sourceSha256),
    "sourceSha256",
  );
  const entries = list(root.entries, "entries");
  const byId = new Map<string, CatalogEntry>();
  const models: Model[] = [];
  let datasets = 0;
  let resources = 0;
  for (const raw of entries) {
    const entry = record(raw, "entry");
    identifier(entry.id, "entry.id");
    const { id } = entry;
    requireValue(!byId.has(id), `${id}.id (duplicate)`);
    identifier(entry.name, `${id}.name`);
    for (const path of list(entry.categories, `${id}.categories`))
      strings(path, `${id}.categories`);
    if (entry.kind === "dataset") {
      const items = list(entry.resources, `${id}.resources`);
      requireValue(items.length, `${id}.resources`);
      for (const [index, item] of items.entries())
        resource(item, `${id}.resources[${index}]`);
      datasets++;
      resources += items.length;
    } else models.push(modelFields(entry, id));
    byId.set(id, entry as CatalogEntry);
  }
  requireValue(datasets > 0, "entries (empty dataset catalog)");
  checkBindings(models, byId);
  return {
    summary: { sourceSha256, datasets, models: models.length, resources },
    entries: entries as readonly CatalogEntry[],
    byId,
  };
}
