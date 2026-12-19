import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Forge Custom UI runs inside a sandboxed iframe where `<script type="module">`
 * and `crossorigin` attributes force CORS module fetches that can fail silently
 * against the Forge static CDN.
 *
 * Combining Rollup `format: 'iife'` with `transformIndexHtml` emits a classic,
 * non-module, non-CORS `<script defer src="./assets/...">` tag that passes
 * strict `script-src 'self'` CSP with zero inline scripts.
 */
function forgeClassicScriptPlugin() {
  return {
    name: 'forge-classic-script',
    enforce: 'post',
    transformIndexHtml(html) {
      return html
        .replace(/\s+crossorigin(?:="[^"]*")?/gi, '')
        .replace(/<script([^>]*?)\stype="module"([^>]*?)>/gi, '<script defer$1$2>');
    }
  };
}

export default defineConfig({
  plugins: [react(), forgeClassicScriptPlugin()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        format: 'iife',
        name: 'ClearCallUI',
        inlineDynamicImports: true
      }
    }
  }
});
