import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": import.meta.dirname } },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // For a test that hangs. A busy machine takes many times longer than an idle one.
    testTimeout: 30_000
  }
});
