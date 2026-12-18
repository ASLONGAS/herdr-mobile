import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:7681',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:7681',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          // Mermaid loads only when a chat shows a diagram: its own copies of shared packages (e.g. its KaTeX)
          // stay with it rather than joining the chunks every page loads.
          if (normalized.includes('/node_modules/mermaid/node_modules/')) return undefined;
          const nmIdx = normalized.lastIndexOf('/node_modules/');
          if (nmIdx === -1) return undefined;

          const subPath = normalized.slice(nmIdx + '/node_modules/'.length);
          const parts = subPath.split('/');
          const pkg = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];

          if (pkg.startsWith('@xterm/')) {
            return 'vendor-xterm';
          }
          if (pkg === 'katex' || pkg === 'rehype-katex' || pkg === 'remark-math') {
            return 'vendor-katex';
          }
          if (pkg === 'highlight.js' || pkg === 'lowlight' || pkg === 'rehype-highlight') {
            return 'vendor-highlight';
          }
          if (
            pkg === 'react-markdown' ||
            pkg === 'unified' ||
            pkg === 'vfile' ||
            pkg.startsWith('vfile-') ||
            pkg === 'property-information' ||
            pkg === 'comma-separated-tokens' ||
            pkg === 'space-separated-tokens' ||
            pkg.startsWith('remark-') ||
            pkg.startsWith('rehype-') ||
            pkg.startsWith('mdast-') ||
            pkg.startsWith('hast-') ||
            pkg.startsWith('micromark') ||
            pkg.startsWith('unist-')
          ) {
            return 'vendor-markdown';
          }
          if (pkg === 'lucide-react') {
            return 'vendor-icons';
          }
          if (pkg === 'react' || pkg === 'react-dom' || pkg === 'scheduler') {
            return 'vendor-react';
          }

          return undefined;
        },
      },
    },
  },
});
