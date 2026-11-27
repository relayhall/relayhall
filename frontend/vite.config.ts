import { defineConfig, build, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

/**
 * THE ISOLATED DIAGRAM FRAME (card d1063d31, knowledge views design v5 §6.1).
 *
 * After the dashboard bundle is written, build the frame's script ONCE more,
 * on its own: src/diagramFrame/main.ts (Mermaid and the frame protocol) as a
 * single CLASSIC script, `assets/diagram-frame-<hash>.js`, with every lazy
 * Mermaid chunk inlined, and write `diagram-frame.html` beside index.html.
 *
 * Why classic and not Vite's module chunks: the frame runs in
 * `<iframe sandbox="allow-scripts">` with an opaque origin, and a module
 * script (or a dynamic import) fetched from an opaque origin is a CORS
 * request, which would need `Access-Control-Allow-Origin` on the dashboard's
 * asset responses. A classic script is fetched without CORS, so the
 * dashboard's headers stay exactly as they are; only the frame page gets its
 * own stricter policy (nginx.conf). Mermaid never enters the dashboard bundle.
 */
function diagramFrame(): Plugin {
  let outDir = resolve(ROOT, 'dist');
  return {
    name: 'relayhall-diagram-frame',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const result = await build({
        configFile: false,
        root: ROOT,
        logLevel: 'warn',
        mode: 'production',
        define: { 'process.env.NODE_ENV': JSON.stringify('production') },
        build: {
          outDir,
          emptyOutDir: false,
          copyPublicDir: false,
          sourcemap: false,
          chunkSizeWarningLimit: 4000,
          rollupOptions: {
            input: resolve(ROOT, 'src/diagramFrame/main.ts'),
            output: { format: 'iife', inlineDynamicImports: true, entryFileNames: 'assets/diagram-frame-[hash].js' },
          },
        },
      });
      const outputs = (Array.isArray(result) ? result : [result]) as Array<{ output?: Array<{ type: string; isEntry?: boolean; fileName: string }> }>;
      const entry = outputs.flatMap((item) => item.output ?? []).find((item) => item.type === 'chunk' && item.isEntry);
      if (!entry) throw new Error('diagram frame: no entry chunk was written');
      writeFileSync(resolve(outDir, 'diagram-frame.html'), [
        '<!doctype html>',
        '<html lang="en">',
        '<head><meta charset="utf-8"><title>Diagram renderer</title></head>',
        '<body>',
        `<script src="${entry.fileName}"></script>`,
        '</body>',
        '</html>',
        '',
      ].join('\n'));
    },
  };
}

export default defineConfig({
  plugins: [react(), diagramFrame()],
  base: process.env.VITE_BASE_PATH || (process.env.NODE_ENV === 'production' ? '/dashboard/' : '/dashboard-dev/'),
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    watch: {
      usePolling: true
    },
    proxy: {
      '/api/dev': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: true,
      },
      '/socket.io': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: true,
        ws: true,
      },
    },
    allowedHosts: [
      'localhost',
      'localhost',
      '.example.com'
    ]
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true
  },
  build: {
    chunkSizeWarningLimit: 2200
  }
});
