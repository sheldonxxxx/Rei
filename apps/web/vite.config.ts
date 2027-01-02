import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileViewerRenderers } from "@file-viewer/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { APP_TITLE } from "./src/lib/brand.ts";

// The dev server proxies the API (including the SSE streams) to the app server. In production the app server serves dist/.
export default defineConfig({
  plugins: [
    {
      name: "rei-title",
      transformIndexHtml: (html) => html.replace(/<title>.*?<\/title>/, `<title>${APP_TITLE}</title>`),
    },
    {
      // Names the service worker's cache after this build's files (see public/sw.js). The Android viewer builds with this
      // config too, without public files.
      name: "rei-sw-build",
      apply: "build",
      writeBundle(options, bundle) {
        const sw = join(options.dir ?? "dist", "sw.js");
        if (!existsSync(sw)) return;
        const id = createHash("sha256").update(Object.keys(bundle).sort().join("\n")).digest("hex").slice(0, 12);
        writeFileSync(sw, readFileSync(sw, "utf8").replace("__REI_BUILD__", id));
      },
    },
    react(),
    tailwindcss(),
    fileViewerRenderers({
      renderers: ["word", "spreadsheet", "presentation", "pdf"],
      inject: false,
      copyAssets: { baseDir: "file-viewer" },
      scan: false,
    }),
  ],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: process.env.REI_API ?? "http://localhost:8787", changeOrigin: false, ws: true },
    },
  },
  build: { outDir: "dist", sourcemap: false },
});
