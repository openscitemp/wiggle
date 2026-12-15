export type Bounds = readonly [west: number, south: number, east: number, north: number];
export type Resource = Readonly<{
  kind: "file" | "directory" | "service";
  url: string;
  provider: string;
  formats: readonly string[];
  references: readonly string[];
  metadata?: Readonly<Record<string, unknown>>;
  probes?: readonly Readonly<{ kind: "file" | "directory" | "json" | "range" | "tiff"; url: string }>[];
}>;
interface Entry {
  readonly id: string;
  readonly name: string;
  readonly categories: readonly (readonly string[])[];
}
export type Dataset = Entry & { readonly kind: "dataset"; readonly resources: readonly Resource[] };
export type Model = Entry & {
  readonly kind: "model";
  readonly inputs: readonly Quantity[];
  readonly outputs: readonly Quantity[];
  readonly parameters: readonly { readonly id: string }[];
  readonly profiles: readonly Profile[];
};
interface Quantity {
  readonly id: string;
  readonly units: string;
}
interface Profile {
  readonly id: string;
  readonly bindings: Readonly<Record<string, { readonly dataset: string; readonly variable: string; readonly units: readonly string[] }>>;
}
export type Catalog = ReadonlyMap<string, Dataset | Model>;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected a catalog object.");
  return value as Record<string, unknown>;
}
function array<T>(value: unknown, read: (item: unknown) => T): readonly T[] {
  if (!Array.isArray(value)) throw new TypeError("Expected a catalog list.");
  return Object.freeze(value.map(read));
}
function string(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Expected a catalog string.");
  return value;
}

export function publicUrl(value: unknown): string {
  const address = string(value);
  const url = new URL(address);
  if (url.protocol !== "https:" || url.username || url.password) throw new TypeError("Expected an anonymous HTTPS resource.");
  return address;
}

function resource(value: unknown): Resource {
  const { kind, url, provider, formats, references, metadata, probes } = object(value);
  if (kind !== "file" && kind !== "directory" && kind !== "service") throw new TypeError("Unknown resource kind.");
  const types = array(formats, string);
  if (!types.length) throw new TypeError("A resource needs a format.");
  const checks: Resource["probes"] = probes === undefined ? undefined : array(probes, value => {
    const { kind, url } = object(value);
    if (kind !== "file" && kind !== "directory" && kind !== "json" && kind !== "range" && kind !== "tiff") {
      throw new TypeError("Unknown resource access route.");
    }
    return Object.freeze({ kind, url: publicUrl(url) });
  });
  if (kind === "service" && !checks?.length) throw new TypeError("Service has no concrete access route.");
  return Object.freeze({ kind, url: publicUrl(url), provider: string(provider), formats: types, probes: checks,
    references: array(references, publicUrl), metadata: metadata === undefined ? undefined : object(metadata) });
}
function quantity(value: unknown): Quantity {
  const { id, units } = object(value);
  return Object.freeze({ id: string(id), units: string(units) });
}
function profile(value: unknown): Profile {
  const entry = object(value);
  const bindings = Object.fromEntries(Object.entries(object(entry.bindings)).map(([name, value]) => {
    const binding = object(value);
    return [name, Object.freeze({ ...binding, dataset: string(binding.dataset), variable: string(binding.variable),
      units: array(binding.units, string) })];
  }));
  return Object.freeze({ ...entry, id: string(entry.id), bindings: Object.freeze(bindings) });
}
function entry(value: unknown): Dataset | Model {
  const item = object(value);
  const identity = { id: string(item.id), name: string(item.name), categories: array(item.categories, path => array(path, string)) };
  if (item.kind === "dataset") {
    const resources = array(item.resources, resource);
    if (!resources.length) throw new TypeError("Dataset has no resources: " + identity.id);
    return Object.freeze({ ...item, ...identity, kind: "dataset", resources });
  }
  if (item.kind !== "model") throw new TypeError("Unknown entry kind.");
  return Object.freeze({ ...item, ...identity, kind: "model", inputs: array(item.inputs, quantity),
    outputs: array(item.outputs, quantity), profiles: array(item.profiles, profile),
    parameters: array(item.parameters, value => Object.freeze({ ...object(value), id: string(object(value).id) })) });
}

export function parseCatalog(value: unknown): Catalog {
  const root = object(value);
  if (root.version !== 2) throw new TypeError("Unsupported catalog version.");
  const index = new Map<string, Dataset | Model>();
  for (const item of array(root.entries, entry)) {
    if (index.has(item.id)) throw new TypeError("Duplicate catalog ID: " + item.id);
    index.set(item.id, item);
  }
  for (const item of index.values()) {
    if (item.kind !== "model") continue;
    for (const profile of item.profiles) {
      if (Object.keys(profile.bindings).length !== item.inputs.length
        || item.inputs.some(input => !Object.hasOwn(profile.bindings, input.id))) {
        throw new TypeError("Missing model input: " + profile.id);
      }
      for (const binding of Object.values(profile.bindings)) {
        if (index.get(binding.dataset)?.kind !== "dataset") throw new TypeError("Unknown model dataset: " + binding.dataset);
      }
    }
  }
  return index;
}
