import eslint from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: [".worktrees/**", "dist/**", ".release-*/**", "vendor/**"] },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  { files: ["src/**/*.tsx"], ...reactHooks.configs.flat.recommended },
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-undef": "off",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["**/src/views/**/*.ts", "**/src/ui/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", {
        paths: ["@fieldglass/wasm/full", "copc", "geotiff", "shpjs"].map(name => ({
          message: "Views and UI consume field protocols, never decoder packages.", name,
        })),
        patterns: [{
          group: ["**/fields/fieldglass.ts", "**/fields/features.ts", "**/fields/geotiff.ts",
            "**/data/**", "!**/data/index.ts", "!**/data/protocols.ts",
            "**/fields/open.ts", "**/fields/points.ts", "**/fields/geotiff-http.ts", "**/fields/image-service.ts", "**/fields/terrain.ts", "**/fields/power-climatology.ts",
            "**/scenarios/service.ts", "**/scenarios/snow17.ts", "**/scenarios/pdd.ts"],
          message: "Views and UI consume shared field batches, never source decoders.",
        }],
      }],
    },
  },
  {
    files: ["**/src/data/**/*.ts", "**/src/fields/**/*.ts", "**/src/scenarios/**/*.ts", "**/src/domain/**/*.ts", "**/src/common/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{
        group: ["**/views/**", "**/ui/**", "react", "react-dom", "react-dom/**", "zustand", "zustand/**", "@mui/**", "ol/**", "cesium", "chart.js"],
        message: "Field decoders cannot depend on renderers or UI.",
      }] }],
    },
  },
  {
    files: ["src/data/**/*.ts", "src/fields/**/*.ts", "src/scenarios/**/*.ts", "src/domain/**/*.ts", "src/common/**/*.ts"],
    ignores: ["src/data/worker.ts", "src/data/worker-client.ts"],
    rules: { "no-restricted-globals": ["error", "document", "window", "localStorage", "sessionStorage", "indexedDB", "Worker"] },
  },
);
