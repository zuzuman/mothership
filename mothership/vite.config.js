// Mothership front end: Gentelella v4 (vanilla JS, Vite). Pages live in
// production/ and are auto-discovered. The admin shell (sidebar, topbar,
// footer) is injected at build time from src/v4/shell-render.js.
import { defineConfig } from 'vite';
import { renderShell, parseShellAttrs } from './src/v4/shell-render.js';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

function discoverEntries() {
  const dir = resolve(import.meta.dirname, 'production');
  const out = {};
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.html')) {out[file.replace(/\.html$/, '')] = `production/${file}`;}
  }
  return out;
}

function shellInjectionPlugin() {
  return {
    name: 'mothership-shell-injection',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        let out = html;
        // Pre-paint theme so dark mode never flashes.
        const prePaint = `<script>(function(){try{var t=localStorage.getItem('theme');var d=window.matchMedia('(prefers-color-scheme: dark)').matches;document.documentElement.setAttribute('data-theme',t||(d?'dark':'light'));}catch(e){}})();</script>`;
        out = out.replace(/<\/head>/i, `${prePaint}\n</head>`);
        const bodyTag = /<body\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i.exec(out);
        if (!bodyTag) {return out;}
        const parsed = parseShellAttrs(bodyTag[1]);
        if (!parsed) {return out;}
        const { sidebar, topbar, footer } = renderShell(parsed);
        out = out.replace(
          /<main\s+class=["']main["']/i,
          `<a class="skip-link" href="#main-content">Skip to main content</a>\n${sidebar}\n${topbar}\n<main id="main-content" tabindex="-1" class="main"`
        );
        return out.replace(/<\/main>/i, `${footer}\n</main>`);
      }
    }
  };
}

export default defineConfig({
  root: '.',
  base: '/',
  publicDir: 'public',
  plugins: [shellInjectionPlugin()],
  clearScreen: false,
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      input: discoverEntries(),
      output: {
        manualChunks(id) {
          if (/node_modules\/echarts\//.test(id)) {return 'vendor-echarts';}
        },
        chunkFileNames: 'js/[name]-[hash].js',
        entryFileNames: 'js/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]'
      }
    },
    minify: 'terser',
    terserOptions: { compress: { drop_console: true } }
  },
  server: {
    port: Number(process.env.PORT) || 9173,
    host: true,
    open: '/production/index.html',
    // The Hono API server (npm run dev:server) owns /api.
    proxy: { '/api': { target: process.env.API_URL || 'http://localhost:3000', changeOrigin: true } }
  },
  css: {
    preprocessorOptions: {
      scss: { silenceDeprecations: ['legacy-js-api', 'import', 'global-builtin', 'color-functions'] }
    }
  }
});
