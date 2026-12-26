import { defineConfig } from "vite";

const pages = process.env.GITHUB_PAGES === "1";

export default defineConfig({
  base: pages ? "/skaner-3d/" : "/",
  build: {
    outDir: "dist",
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
});
