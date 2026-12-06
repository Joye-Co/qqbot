import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { woff2Only } from "./font-woff2-only.ts";
import { siteImages, siteUrl } from "./site-images.ts";
import { releaseNotes } from "./release-notes.ts";

const url = siteUrl(process.env.SITE_URL);

export default defineConfig({
  // releaseNotes: the 更新公告 page's releases and its prerendered updates.html (#1002).
  plugins: [react(), tailwindcss(), woff2Only(), siteImages({ root: import.meta.dirname, url }), releaseNotes({ root: import.meta.dirname, url })],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  server: { proxy: { "/api": "http://127.0.0.1:3011" } },
  build: {
    outDir: 'build',
    sourcemap: false,
    // #1393: the lazy CopilotKit bridge imports from the entry, which made the bundler inline this hook there. Keep it a shared chunk (as on main) so the entry gate in admin-chunk-split.test.ts measures the code, not the chunk layout.
    rollupOptions: { output: { manualChunks: id => (id.endsWith('/src/use-resource.ts') ? 'use-resource' : undefined) } },
  },
});
