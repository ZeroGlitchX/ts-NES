import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('the standalone page embeds each browser asset and opens with a local ROM picker', async () => {
  const html = await readFile(new URL('../app/index.html', import.meta.url), 'utf8');
  const tags = html.match(/<(?:script|link|img)\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const url = /\b(?:src|href)=["']([^"']+)["']/i.exec(tag)?.[1];
    if (url) assert.match(url, /^data:/, tag);
  }
  const css = /<style>([\s\S]*?)<\/style>/i.exec(html)?.[1];
  assert.ok(css);
  const urls = Array.from(css.matchAll(/url\(\s*["']?([^)"']+)/gi), match => match[1]);
  assert.ok(urls.length > 0);
  for (const url of urls) assert.match(url, /^data:/);
  const webp = await readFile(new URL('../../assets/standby.webp', import.meta.url), 'base64');
  assert.ok(urls.includes('data:image/webp;base64,' + webp));
  assert.match(html, /data:text\/javascript;base64,/);
  assert.doesNotMatch(html, /<[^>]*\sdata-default-rom=/);
});
