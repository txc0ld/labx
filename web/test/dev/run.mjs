// Runs start.ts with the names and types that Vite already understands for the tests.
import path from "node:path";
import { runnerImport } from "vite";

const root = path.resolve(import.meta.dirname, "../..");
const { module } = await runnerImport("/test/dev/start.ts", {
  root,
  configFile: false,
  logLevel: "error",
  resolve: { alias: { "@": root } }
});
await module.start();
