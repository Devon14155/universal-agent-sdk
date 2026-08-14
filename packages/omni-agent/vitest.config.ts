import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.d.ts",
        "src/index.ts", // pure re-exports
      ],
      reporter: ["text"],
      thresholds: {
        lines: 60,
        branches: 70,
        functions: 75,
        statements: 60,
      },
    },
  },
});
