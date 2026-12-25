import { defineConfig } from "vite";

// Tauri expects a fixed dev port and ignores the src-tauri folder in watch mode.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    hmr: { protocol: "ws", host: "127.0.0.1", port: 1421 },
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: { target: "es2020" },
});
