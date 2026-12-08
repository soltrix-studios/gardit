import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      client: "src/client.ts",
      "stores/redis": "src/stores/redis.ts",
      "stores/postgres": "src/stores/postgres.ts",
      "adapters/x402": "src/adapters/x402.ts",
      "adapters/mppx": "src/adapters/mppx.ts",
      "adapters/claude": "src/adapters/claude.ts",
      "adapters/openai": "src/adapters/openai.ts",
      "adapters/mcp": "src/adapters/mcp.ts",
    },
    format: ["esm"],
    dts: true,
    clean: true,
    sourcemap: true,
    splitting: true,
    treeshake: true,
    target: "node20",
    outDir: "dist",
  },
  {
    entry: {
      cli: "src/cli.ts",
    },
    format: ["esm"],
    dts: false,
    clean: false,
    sourcemap: true,
    target: "node20",
    outDir: "dist",
    banner: {
      js: "#!/usr/bin/env node",
    },
  },
]);
