import assert from "node:assert/strict";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { test } from "vitest";

const eslint = new ESLint({ cwd: new URL("..", import.meta.url).pathname,
  overrideConfig: tseslint.configs.disableTypeChecked });

async function violations(source: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(source, { filePath });
  return (result?.messages ?? []).filter(message => message.severity === 2).map(message => message.message);
}

void test("architecture lint allows contracts and rejects decoder-to-renderer coupling in both directions", async () => {
  const view = "test/architecture-fixtures/src/views/flat-map.ts";
  assert.deepEqual(await violations(`import type { FieldBatch } from "../../../../src/fields/protocols.ts";\n`
    + "export type Allowed = FieldBatch;\n", view), []);
  assert.ok((await violations(`import type { FieldglassDataset } from "../../../../src/fields/fieldglass.ts";\n`
    + "export type Forbidden = FieldglassDataset;\n", view)).some(message => message.includes("shared field batches")));

  const controls = "src/ui/field-controls.tsx";
  assert.deepEqual(await violations('import type { FieldLayer } from "../fields/protocols.ts";\n'
    + "export type Allowed = FieldLayer;\n", controls), []);
  assert.ok((await violations('import type { FieldglassDataset } from "../fields/fieldglass.ts";\n'
    + "export type Forbidden = FieldglassDataset;\n", controls)).some(message => message.includes("shared field batches")));
  assert.ok((await violations('import type { Snow17 } from "../scenarios/snow17.ts";\n'
    + "export type Forbidden = Snow17;\n", controls)).some(message => message.includes("shared field batches")));
  assert.ok((await violations('import type { PddSnow } from "../scenarios/pdd.ts";\n'
    + "export type Forbidden = PddSnow;\n", controls)).some(message => message.includes("shared field batches")));
  assert.ok((await violations('import type { ImageServiceDataset } from "../fields/image-service.ts";\n'
    + "export type Forbidden = ImageServiceDataset;\n", controls)).some(message => message.includes("shared field batches")));

  const decoder = "test/architecture-fixtures/src/fields/fieldglass.ts";
  assert.deepEqual(await violations(`import type { FieldDataset } from "../../../../src/fields/protocols.ts";\n`
    + "export type Allowed = FieldDataset;\n", decoder), []);
  assert.ok((await violations(`import type { FlatMapView } from "../../../../src/views/flat-map.ts";\n`
    + "export type Forbidden = FlatMapView;\n", decoder)).some(message => message.includes("cannot depend on renderers")));
  for (const path of ["src/data/loader.ts", "src/data/source-clients.ts", "src/fields/open.ts", "src/domain/geo.ts", "src/common/fetch.ts"]) {
    assert.ok((await violations('import type { FlatMapView } from "../views/flat-map.ts";\nexport type Forbidden = FlatMapView;\n', path))
      .some(message => message.includes("cannot depend on renderers")), path);
    assert.ok((await violations('export const forbidden = document.body;\n', path))
      .some(message => message.includes("document")), path);
  }
  assert.ok((await violations('import { TerrainDataset } from "../data/terrain-dataset.ts";\nexport { TerrainDataset };\n', "src/views/flat-map.ts"))
    .some(message => message.includes("shared field batches")));
  assert.deepEqual(await violations('import type { DataLoader } from "../data/index.ts";\nexport type Allowed = DataLoader;\n', "src/views/flat-map.ts"), []);
}, 15_000);
