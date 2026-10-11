import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
export default defineConfig({
  root: "apps/widget",
  base: "/widget/",
  plugins: [preact()],
  build: { outDir: "../../dist/widget", emptyOutDir: true, sourcemap: true },
});
