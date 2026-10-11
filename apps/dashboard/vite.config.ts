import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
export default defineConfig({
  root: "apps/dashboard",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../../dist/dashboard", emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://localhost:4000",
      "/health": "http://localhost:4000",
      "/widget": "http://localhost:4000",
    },
  },
});
