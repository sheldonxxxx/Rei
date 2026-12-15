import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "browser-extension",
    include: ["test/**/*.test.ts"],
  },
});
