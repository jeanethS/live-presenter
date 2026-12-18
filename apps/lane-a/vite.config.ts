import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  build: { rollupOptions: { input: { kit: "ui-kit/index.html", hud: "hud/index.html", stage: "stage/index.html" } } },
  test: { environment: "jsdom", include: ["src/**/*.test.{ts,tsx}"] }
});
