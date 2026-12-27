import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;
// Keep this in sync with app.security.devCsp in src-tauri/tauri.conf.json.
// Tauri dev loads Vite's HTTP document directly, so the dev server must send
// the dev CSP response header itself; otherwise WebView2 receives no CSP in
// dev (observed 2026-12-25: external script loaded). Production CSP is injected
// from tauri.conf.json into the built executable; this header is dev-only.
const DEV_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' 'unsafe-inline' http://localhost:1420; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost http://localhost:1420 ws://localhost:1420 ws://localhost:1421; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'none'";

export default defineConfig(() => ({
  plugins: [react()],
  clearScreen: false,
  server: {
    headers: { "Content-Security-Policy": DEV_CSP },
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
