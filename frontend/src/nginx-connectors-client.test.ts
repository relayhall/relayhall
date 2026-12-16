/*
 * nginx must proxy `/connectors/client/` directly to the backend
 * (`served-set`, manifests, signatures, and client archives) with gzip off
 * (V-32 + unmodified raw archive/signed bytes) and forwarded origin headers
 * (`nginx-forwarded-origin`), because onboarding packs and CLI auto-update
 * request `/connectors/client/...` at the board origin without `/api`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '../nginx.conf'), 'utf-8')
  .split('\n')
  .map((line) => line.replace(/#.*$/, ''))
  .join('\n');

describe('frontend/nginx.conf proxies /connectors/client/ to the backend', () => {
  it('defines location ^~ /connectors/client/ forwarding to relayhall-backend with gzip off, origin headers, and 300s timeouts', () => {
    const match = SOURCE.match(/location\s+\^~\s+\/connectors\/client\/\s*\{([\s\S]*?)\}/);
    expect(match).not.toBeNull();
    const block = match![1];
    expect(block).toContain('gzip off;');
    expect(block).toContain('proxy_pass http://relayhall-backend:3001/connectors/client/;');
    expect(block).toContain('proxy_set_header Host $relayhall_forwarded_host;');
    expect(block).toContain('proxy_set_header X-Real-IP $remote_addr;');
    expect(block).toContain('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
    expect(block).toContain('proxy_set_header X-Forwarded-Proto $relayhall_forwarded_proto;');
    expect(block).toContain('proxy_read_timeout 300s;');
    expect(block).toContain('proxy_send_timeout 300s;');
  });
});
