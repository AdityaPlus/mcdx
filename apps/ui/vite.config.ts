import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  resolve: {
    extensions: [".tsx", ".ts", ".jsx", ".js", ".mjs", ".json"]
  },
  build: {
    outDir: "dist",
    sourcemap: true
  },
  server: {
    port: 5173,
    strictPort: true
  }
});
