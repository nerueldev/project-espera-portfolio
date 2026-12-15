import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Record the packages actually included by Rollup, not the whole toolchain.
export function demoNotices(ids: string[]) {
  const require = createRequire(import.meta.url);
  // The typeface enters through a CSS import, not a JavaScript chunk.
  const roots = new Set([path.dirname(require.resolve('pretendard/package.json')).replaceAll('\\', '/')]);
  for (const id of ids) {
    const match = id.replaceAll('\\', '/').replace(/^\0/, '').match(/^(.+\/node_modules\/(?:@[^/]+\/)?[^/?]+)/);
    if (match && existsSync(path.join(match[1], 'package.json'))) roots.add(match[1]);
  }
  const notices = [...roots].map(root => {
    const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const files = readdirSync(root).filter(f => /^(licen[cs]e|copying|notice)(\..+)?$/i.test(f));
    if (meta.name === 'pretendard') files.push('dist/LICENSE.txt');
    const terms = files.map(f => readFileSync(path.join(root, f), 'utf8').trim()).join('\n');
    if (!terms) throw new Error('No third-party notice for ' + meta.name);
    return meta.name + ' ' + meta.version + '\n' + terms;
  });
  const license = readFileSync(path.resolve('../../LICENSE'), 'utf8');
  return ['Project Espera\n' + license, ...notices.sort()].join('\n\n--------------------\n\n');
}
