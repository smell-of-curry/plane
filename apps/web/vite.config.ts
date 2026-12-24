import path from "node:path";
import * as dotenv from "dotenv";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

dotenv.config({ path: path.resolve(__dirname, ".env") });

// Expose only vars starting with VITE_
const viteEnv = Object.keys(process.env)
  .filter((k) => k.startsWith("VITE_"))
  .reduce<Record<string, string>>((a, k) => {
    a[k] = process.env[k] ?? "";
    return a;
  }, {});

export default defineConfig(() => ({
  define: {
    "process.env": JSON.stringify(viteEnv),
  },
  build: {
    assetsInlineLimit: 0,
    // Keep commonly shared primitives together without pulling feature-only
    // dependencies into startup or changing React Router's route boundaries.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: (id) => "locale-" + id.split("/").at(-2),
              test: /i18n\/(?:src\/)?locales\/[^/]+\/[^/]+\.json$/,
            },
            { name: "workspace-ui", test: /\/@makeplane\/propel\//, minShareCount: 27 },
            { name: "workspace-hooks", test: /\/apps\/web\/hooks\//, minShareCount: 40 },
            { name: "workspace-shared", test: /\/node_modules\//, minShareCount: 38, maxModuleSize: 16000 },
          ],
        },
      },
    },
  },
  plugins: [reactRouter(), tsconfigPaths({ projects: [path.resolve(__dirname, "tsconfig.json")] })],
  resolve: {
    alias: {
      // Next.js compatibility shims used within web
      "next/link": path.resolve(__dirname, "app/compat/next/link.tsx"),
      "next/navigation": path.resolve(__dirname, "app/compat/next/navigation.ts"),
      "next/script": path.resolve(__dirname, "app/compat/next/script.tsx"),
    },
    dedupe: ["react", "react-dom"],
  },
  server: {
    host: "127.0.0.1",
  },
  // No SSR-specific overrides needed; alias resolves to ESM build
}));
