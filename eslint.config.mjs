import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/.venv/**",
      "**/.next/**",
      "apps/web/next-env.d.ts",
      "tests/fixtures/golden/**",
      "docs/html/**",
      // Step 12：k6 脚本（k6 运行时全局 __ENV/http）与 node 运维脚本不进 TS lint
      "perf/k6/**",
      "scripts/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_" },
      ],
    },
  },
);
