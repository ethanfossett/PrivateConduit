import { resolve } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [svelte()],
	test: {
		// Suppress pino log noise across all test projects.
		setupFiles: ["test/setup.ts"],
		// Component tests need jsdom + browser resolve condition so
		// Svelte resolves to its client bundle (which provides mount()).
		// All other tests run in the default node environment.
		projects: [
			{
				extends: true,
				test: {
					name: "components",
					include: ["test/unit/components/**/*.test.ts"],
					environment: "jsdom",
					testTimeout: 10_000,
					hookTimeout: 10_000,
				},
				resolve: {
					conditions: ["browser"],
				},
			},
			{
				extends: true,
				test: {
					name: "unit",
					include: ["test/unit/**/*.test.ts", "test/fixtures/**/*.test.ts"],
					exclude: ["test/unit/components/**/*.test.ts"],
					testTimeout: 10_000,
					hookTimeout: 10_000,
					pool: "threads",
				},
			},
		],
		coverage: {
			provider: "v8",
			include: ["src/lib/**/*.ts"],
			exclude: ["src/lib/**/*.d.ts", "src/lib/frontend/main.ts"],
			reporter: ["text", "json-summary"],
			thresholds: {
				lines: 70,
				branches: 60,
			},
		},
	},
	resolve: {
		alias: {
			"@": resolve(__dirname, "src"),
		},
	},
});
