import { defineConfig } from "vitest/config";

// Fork-only file: upstream runs this package on Vitest's defaults. It exists so the run gets the isolated HOME.
export default defineConfig({ test: { globalSetup: "../../scripts/test-home.mjs" } });
