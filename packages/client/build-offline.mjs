import { build } from 'vite';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

// Inline the same demo entry and all lazy screens. Opening this artifact via
// file:// must not depend on HTTP, a module server or access to other files.
const result = await build({
  mode: 'demo',
  logLevel: 'error',
  build: {
    write: false,
    assetsInlineLimit: () => true,
    cssCodeSplit: false,
    modulePreload: false,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const files = result.output;
function one(predicate) {
  const matches = files.filter(predicate);
  if (matches.length !== 1) throw new Error('Unexpected demo output: ' + files.map(f => f.fileName).join(', '));
  return matches[0];
}
const asset = name => String(one(f => f.fileName === name).source);
const script = code => code.replace(/<\/script/gi, '<\\/script').replace(/\r\n?/g, '\n');
const init = script(asset('theme-init.js'));
const app = script(one(f => f.type === 'chunk' && f.isEntry).code);
const css = String(one(f => f.fileName.endsWith('.css')).source);
const icon = Buffer.from(asset('favicon.svg')).toString('base64');
const notices = asset('NOTICES.txt').replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const hashes = [init, app].map(code => "'sha256-" + createHash('sha256').update(code).digest('base64') + "'").join(' ');
const page = asset('index.html')
  .replace("script-src 'self'", 'script-src ' + hashes)
  .replace("font-src 'self' data:", 'font-src data:')
  .replace("img-src 'self' data:", 'img-src data:')
  .replace('./favicon.svg', 'data:image/svg+xml;base64,' + icon)
  .replace(/<script src="\.\/theme-init\.js"><\/script>/, () => '<script>' + init + '</script>')
  .replace(/<script type="module"[^>]+><\/script>/, () => '<script type="module">' + app + '</script>')
  .replace(/<link rel="stylesheet"[^>]*>/, () => '<style>' + css + '</style>')
  .replace('</body>', () => '<pre hidden id="third-party-notices">' + notices + '</pre></body>');
if (!page.includes(hashes) || !page.includes(app) || !page.includes(css) || !page.includes(init) ||
    /<(?:link|script)\b[^>]*(?:src|href)="(?!data:)/i.test(page) || /url\(["']?(?!data:)[.\/]/.test(css)) {
  throw new Error('The offline demo still depends on another file or its CSP is incomplete.');
}
await mkdir('../../release', { recursive: true });
await writeFile('../../release/Project-Espera.html', page);
console.log('release/Project-Espera.html', Buffer.byteLength(page), 'bytes');
