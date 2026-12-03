import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { astryxStylex } from "@astryxdesign/build/vite";
import path from "path";

export default defineConfig({
  plugins: [
    {
      name: "pi-science-css-layer-order",
      transformIndexHtml: {
        order: "pre",
        handler() {
          return [
            {
              tag: "style",
              children: "@layer reset, theme, base, astryx-base, astryx-theme, components, product, utilities;",
              injectTo: "head-prepend",
            },
          ];
        },
      },
    },
    ...astryxStylex({ rootDir: __dirname }).filter((plugin) => plugin.name !== "astryx-css-layer-order"),
    tailwindcss(),
    react(),
  ],
  optimizeDeps: {
    // Mol* has circular ESM dependencies between its plugin context and the
    // built-in state behaviors. Vite's dependency pre-bundle can emit
    // BuiltInPluginBehaviors before the State namespace is initialized, which
    // makes PluginUIContext fail before a structure is parsed.
    exclude: ["molstar"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      // Mol* imports Mutative's CommonJS entry with a named ESM import. When
      // Mol* stays unbundled in development, point that import at Mutative's
      // equivalent native ESM build so browsers can resolve `create`.
      "mutative/dist/index.js": "mutative/dist/mutative.esm.mjs",
      // Mol* registers MP4 export even though Pi-Science does not expose it.
      // Avoid bundling the encoder's Node entry (fs/path/crypto) or its 2 MB
      // legacy web bundle until that feature has a first-class UI.
      "h264-mp4-encoder": path.resolve(__dirname, "src/lib/viewers/h264-mp4-encoder-stub.ts"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env.PI_SCIENCE_BACKEND_URL || "http://127.0.0.1:8787",
        changeOrigin: true,
        ...(process.env.PI_SCIENCE_INTERNAL_TOKEN
          ? { headers: { "x-pi-science-internal-token": process.env.PI_SCIENCE_INTERNAL_TOKEN } }
          : {}),
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Shared wire-schema validation is only needed by lazy data surfaces
          // (Runs/provenance). Keep Zod out of the initial conversation bundle.
          if (id.includes("node_modules/zod")) return "vendor-contracts";
          if (id.includes("node_modules/echarts") || id.includes("node_modules/zrender")) return "vendor-echarts";
          if (id.includes("node_modules/openchemlib")) return "vendor-openchemlib";
          if (id.includes("node_modules/three")) return "vendor-three";
          if (id.includes("node_modules/docx-preview")) return "vendor-docx";
          if (id.includes("node_modules/pptx-preview")) return "vendor-pptx";
          if (id.includes("node_modules/exceljs")) return "vendor-exceljs";
          if (id.includes("node_modules/react-virtuoso")) return "vendor-virtuoso";
          if (
            /[\\/]node_modules[\\/](?:react|react-dom|react-router|react-router-dom|scheduler)[\\/]/.test(id)
          ) return "vendor-react";
          // Let the bundler follow Astryx's import graph so heavy overlays,
          // tables, and date pickers stay in lazy route/panel chunks.
          if (id.includes("node_modules/@astryxdesign")) return undefined;
          if (id.includes("node_modules/@stylexjs")) return "vendor-stylex";
          if (
            /[\\/]node_modules[\\/](?:react-markdown|remark-|rehype-|highlight\.js|katex|unified|micromark|mdast-|hast-|unist-|vfile|property-information|decode-named-character-reference|character-entities)/.test(id)
          ) return "vendor-markdown";
          // Generative Loaders is only reached through ProgressVisual's lazy
          // renderer. Keep its animation runtime in the same async graph instead
          // of folding ~135 KB of Framer Motion back into the initial common
          // vendor chunk.
          if (/[\\/]node_modules[\\/](?:generative-loaders|framer-motion|motion-dom|motion-utils)[\\/]/.test(id)) return "vendor-progress";
          // Keep Mol* and its parser/runtime dependencies in the molecule-only
          // dynamic graph. Everything else can share the existing common vendor
          // chunk without pulling the molecular viewer into the initial bundle.
          const isMolecularViewerDependency = /[\\/]node_modules[\\/](?:molstar|immutable|rxjs|mutative|fp-ts|io-ts|h264-mp4-encoder)[\\/]/.test(id);
          if (id.includes("node_modules") && !isMolecularViewerDependency) return "vendor-common";
          return undefined;
        },
      },
    },
  },
});
