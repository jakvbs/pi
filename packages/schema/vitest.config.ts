import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globalSetup: "../../scripts/test-home.mjs",
		globals: true,
		environment: "node",
		reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
	},
	resolve: { conditions: ["source"] },
	ssr: { resolve: { conditions: ["source"] } },
});
