import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
    globalIgnores([".worktrees/", "dist/", "coverage/"]),
    {
        files: ["**/*.ts"],
        extends: [
            js.configs.recommended,
            tseslint.configs.recommendedTypeChecked,
        ],
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
        linterOptions: {
            reportUnusedDisableDirectives: "error",
            reportUnusedInlineConfigs: "error",
        },
        rules: {
            complexity: ["error", 8],
            "max-classes-per-file": ["error", 1],
            "@typescript-eslint/switch-exhaustiveness-check": "error",
            "padding-line-between-statements": [
                "error",
                {
                    blankLine: "always",
                    prev: "*",
                    next: ["block-like", "return"],
                },
                {
                    blankLine: "always",
                    prev: ["block-like", "multiline-const", "multiline-let"],
                    next: "*",
                },
                { blankLine: "always", prev: "import", next: "*" },
                { blankLine: "any", prev: "import", next: "import" },
            ],
        },
    },
    {
        files: ["**/*.test.ts"],
        rules: {
            "@typescript-eslint/require-await": "off",
            "@typescript-eslint/no-floating-promises": [
                "error",
                {
                    ignoreVoid: false,
                    allowForKnownSafeCalls: [
                        { from: "package", package: "node:test", name: "test" },
                    ],
                },
            ],
            "no-restricted-syntax": [
                "error",
                {
                    selector:
                        "CallExpression[callee.object.name=/^(test|it|describe|suite|t|context)$/][callee.property.name=/^(only|skip|todo)$/]",
                    message: "Run the complete test suite in CI.",
                },
                {
                    selector:
                        "CallExpression[callee.name=/^(test|it|describe|suite)$/] > ObjectExpression.arguments > Property[key.name=/^(only|skip|todo)$/]",
                    message: "Run the complete test suite in CI.",
                },
                {
                    selector:
                        "CallExpression[callee.property.name='test'] > ObjectExpression.arguments > Property[key.name=/^(only|skip|todo)$/]",
                    message: "Run the complete test suite in CI.",
                },
                {
                    selector:
                        ":matches(CallExpression[callee.name=/^(test|it|describe|suite)$/], CallExpression[callee.object.name='t'][callee.property.name='test']) > :matches(ArrowFunctionExpression, FunctionExpression).arguments > BlockStatement[body.length=0]",
                    message: "A test needs an implementation.",
                },
                {
                    selector:
                        ":matches(CallExpression[callee.name=/^(test|it|describe|suite)$/], CallExpression[callee.object.name='t'][callee.property.name='test']) > :matches(Literal, TemplateLiteral, ObjectExpression).arguments:last-child",
                    message: "A test needs an implementation.",
                },
            ],
        },
    },
);
