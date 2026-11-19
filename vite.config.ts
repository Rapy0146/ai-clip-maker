import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**", "**/third_party/**"] } },
  build: { target: "safari15", sourcemap: false, chunkSizeWarningLimit: 1500 },
  // @ts-expect-error — vitest options live in the same config
  test: { include: ["src/**/*.test.ts"] },
});
