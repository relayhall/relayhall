/*
 * CONTRACT PIN - compression and asset caching (E1191, S-PERF-EDGE).
 *
 * Measured on 30 Nov 2026: the main script (3.1 MB) and the stylesheet
 * (657 kB) left this nginx with no Content-Encoding. Pinned against the real
 * file, comments stripped, and checked once against the pinned nginx image
 * (lane report): a `.js` with `Accept-Encoding: gzip` answers from its `.gz`
 * with `Content-Encoding: gzip` and `Vary: Accept-Encoding`.
 *
 *  (a) the server block turns on gzip, gzip_static, gzip_vary and
 *      `gzip_proxied any` (requests arrive through the edge proxy);
 *  (b) gzip_types names scripts, stylesheets, JSON and SVG;
 *  (c) the build writes the `.gz` files gzip_static serves (vite.config.ts);
 *  (d) the hashed assets carry ONE Cache-Control, a year and immutable, and
 *      not with `always` (a 404 for a chunk an old release named is never
 *      cached); the shell stays `no-cache, must-revalidate`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const NGINX = readFileSync(join(HERE, '../nginx.conf'), 'utf-8')
  .split('\n')
  .map((line) => line.replace(/#.*$/, ''))
  .join('\n');
const VITE = readFileSync(join(HERE, '../vite.config.ts'), 'utf-8');

/** The server block's own directives: everything before its first location. */
const serverHead = NGINX.slice(NGINX.indexOf('server {'), NGINX.indexOf('location', NGINX.indexOf('server {')));

describe('nginx compression (E1191)', () => {
  it.each(['gzip on;', 'gzip_static on;', 'gzip_vary on;', 'gzip_proxied any;'])('the server block says %s', (directive) => {
    expect(serverHead).toContain(directive);
  });

  it('compresses scripts, stylesheets, JSON and SVG', () => {
    const types = serverHead.match(/gzip_types([^;]*);/)?.[1].trim().split(/\s+/) ?? [];
    for (const type of ['application/javascript', 'text/javascript', 'text/css', 'application/json', 'image/svg+xml']) {
      expect(types).toContain(type);
    }
  });

  it('the build writes the .gz files gzip_static serves, after every other plugin', () => {
    expect(VITE).toMatch(/plugins: \[react\(\), diagramFrame\(\), precompress\(\)\]/);
    expect(VITE).toMatch(/order: 'post',\s*sequential: true/);
    expect(VITE).toContain('writeFileSync(`${file}.gz`');
  });
});

describe('asset caching (E1191)', () => {
  const assets = NGINX.match(/location ~\* \\.\(js\|css[^{]*\{([\s\S]*?)\n {8}\}/)?.[1] ?? '';

  it('the hashed assets carry one Cache-Control: a year, immutable, not on errors', () => {
    expect(assets).toContain('add_header Cache-Control "public, max-age=31536000, immutable";');
    expect(assets.match(/Cache-Control/g)).toHaveLength(1);
    expect(assets).not.toMatch(/\bexpires\b/);
  });

  it('the shell is revalidated on every use', () => {
    const dashboard = NGINX.match(/location \/dashboard\/ \{([\s\S]*?)location ~\*/)?.[1] ?? '';
    expect(dashboard).toContain('add_header Cache-Control "no-cache, must-revalidate" always;');
  });
});
