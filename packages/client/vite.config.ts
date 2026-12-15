import { defineConfig, type Plugin } from 'vite';
import { demoNotices } from './build/notices';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function demoIsolation(isBuild: boolean): Plugin {
  const policy = [
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    // Vite dev uses a WebSocket and an inline React refresh preamble.
    ...(isBuild ? [
      "default-src 'none'",
      "connect-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
    ] : ["connect-src 'self' ws://127.0.0.1:* ws://localhost:*"]),
  ].join('; ');

  return {
    name: 'espera-demo-isolation',
    config() {
      return {
        base: './',
        define: { 'import.meta.env.VITE_AUTH_ORIGIN': JSON.stringify('') },
        build: {
          copyPublicDir: false,
          // The preload polyfill uses fetch, which the static demo forbids.
          modulePreload: { polyfill: false },
        },
      };
    },
    generateBundle(_, bundle) {
      const ids = Object.values(bundle).flatMap(file => file.type === 'chunk' ? Object.keys(file.modules) : []);
      this.emitFile({ type: 'asset', fileName: 'NOTICES.txt', source: demoNotices(ids) });
      for (const fileName of ['favicon.svg', 'theme-init.js']) {
        this.emitFile({
          type: 'asset',
          fileName,
          source: readFileSync(path.resolve(__dirname, 'public', fileName)),
        });
      }
    },
    transformIndexHtml(html) {
      return html
        .replace(/\s*<link\b[^>]*\brel="(?:manifest|apple-touch-icon)"[^>]*>/gi, '')
        .replace(/\s*<meta\b[^>]*\bname="(?:apple-)?mobile-web-app-[^"]+"[^>]*>/gi, '')
        .replace('href="/favicon.svg"', 'href="./favicon.svg"')
        .replace('src="/theme-init.js"', 'src="./theme-init.js"')
        .replace(/<title>[^<]*<\/title>/i, `<title>Project Espera · 체험 데모</title>
    <meta name="description" content="Project Espera에서 AI와 대화하고, 작업을 맡기고, 기억을 관리하는 과정을 실제 AI 연결 없이 체험해 보세요." />`)
        .replace('<head>', `<head>
    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
    },
  };
}

export default defineConfig(({ mode, command }) => ({
  plugins: [react(), mode === 'demo' && demoIsolation(command === 'build')],
  resolve: {
    alias: {
      '@espera/shared': path.resolve(__dirname, '../shared/src'),
    },
  },
  server: {
    port: 5173,
    proxy: mode === 'demo' ? {} : {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
}));
