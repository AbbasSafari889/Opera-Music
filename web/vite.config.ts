import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development, Vite runs on :5173 and proxies the local Express API (:3001)
// so the browser only ever talks to the Vite origin (no CORS, works offline).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // Loopback by default — the dev proxy targets 127.0.0.1 anyway, and a dev
    // server on 0.0.0.0 hands your origin (and the API proxy) to the whole LAN.
    // Expose it on purpose with: npm run dev -- --host
    host: "127.0.0.1",
    // Host-header allowlist for when --host IS used (tunnels, sandboxes).
    allowedHosts: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
      },
      "/data": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
