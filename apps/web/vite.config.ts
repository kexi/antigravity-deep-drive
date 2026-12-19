import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/**
 * GitHub Pages 等の静的ホスティングで `/boost`・`/asset-manager` 等の SPA サブルート直アクセスを
 * 解決するため、ビルド完了後に `dist/index.html` を各ルートおよび `dist/404.html` へ複製するプラグイン。
 * Why not `dist/assets/index.html` を生成しないか:
 * `dist/assets/` は Vite の静的バンドル出力先ディレクトリであり、SPA ルートと衝突するため。
 */
function spaFallbackRoutesPlugin(): Plugin {
  return {
    name: "spa-fallback-routes",
    closeBundle() {
      const distDir = resolve(import.meta.dirname, "dist");
      const rootIndexHtml = join(distDir, "index.html");
      const hasRootIndexHtml = existsSync(rootIndexHtml);
      if (!hasRootIndexHtml) {
        return;
      }
      const routeDirs = ["boost", join("boost", "assets"), "asset-manager"];
      for (const relDir of routeDirs) {
        const targetDir = join(distDir, relDir);
        mkdirSync(targetDir, { recursive: true });
        copyFileSync(rootIndexHtml, join(targetDir, "index.html"));
      }
      copyFileSync(rootIndexHtml, join(distDir, "404.html"));
    },
  };
}

export default defineConfig({
  base: process.env.BASE_URL ?? (process.env.GITHUB_ACTIONS ? "/antigravity-deep-drive/" : "/"),
  plugins: [react(), spaFallbackRoutesPlugin()],
  server: {
    port: 3000,
    open: false,
  },
  optimizeDeps: {
    exclude: ["@dimforge/rapier3d-compat"],
  },
  build: {
    target: "esnext",
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        drive: resolve(import.meta.dirname, "drive.html"),
      },
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/")) {
            return "vendor-react";
          }
          if (id.includes("node_modules/three/")) {
            return "vendor-three";
          }
          if (id.includes("node_modules/@dimforge/rapier3d-compat")) {
            return "vendor-rapier";
          }
          if (id.includes("node_modules/zod/") || id.includes("node_modules/yaml/")) {
            return "vendor-schema";
          }
          return undefined;
        },
      },
    },
  },
  test: {
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
