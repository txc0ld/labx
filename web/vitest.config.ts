import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname) } },
  // As Next.js compiles it.
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // For a test that hangs. A busy machine takes many times longer than an idle one.
    testTimeout: 30_000
  }
});
