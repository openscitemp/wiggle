export interface DriverProvider<Definition extends { type: string }, Arguments extends unknown[], Product> {
  create(definition: Definition, ...arguments_: Arguments): Product;
  type: string;
}

export function createDriverFactory<Definition extends { type: string }, Arguments extends unknown[], Product>(
  providers: readonly DriverProvider<Definition, Arguments, Product>[],
  label: string,
): (definition: Definition, ...arguments_: Arguments) => Product {
  const byType = new Map<string, DriverProvider<Definition, Arguments, Product>>();
  for (const provider of providers) {
    if (byType.has(provider.type)) throw new Error(`Duplicate ${label} ${provider.type}.`);
    byType.set(provider.type, provider);
  }
  return (definition, ...arguments_) => {
    const provider = byType.get(definition.type);
    if (!provider) throw new Error(`Unsupported ${label} ${definition.type}.`);
    return provider.create(definition, ...arguments_);
  };
}
