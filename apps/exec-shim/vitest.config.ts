import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "exec-shim",
    include: ["test/**/*.test.ts"],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
