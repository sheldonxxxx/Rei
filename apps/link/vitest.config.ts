import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "link",
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
