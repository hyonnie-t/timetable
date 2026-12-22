// 새 버전 감지(app.js CODE_FILES)가 화면이 실제로 읽는 우리 파일을 모두 비교하는지.
// css·html만 바꾼 배포를 켜 둔 창(홈 화면 앱·위젯)이 못 알아채던 일(2026-12-21)을 막는다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

function codeFiles() {
  const m = read('app.js').match(/const CODE_FILES = \[([^\]]*)\]/);
  assert.ok(m, 'app.js 에 CODE_FILES 가 있어야 한다');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

const local = (u) => !/^(https?:)?\/\//.test(u) && !u.startsWith('data:');

// index.html 이 읽는 css·js + 그 js 들이 import 하는 우리 파일(이어서 따라감)
function usedFiles() {
  const html = read('index.html');
  const out = new Set(['index.html']);
  const queue = [];
  for (const m of html.matchAll(/<link\b[^>]*>/g)) {
    const tag = m[0];
    const href = (tag.match(/href="([^"]+)"/) || [])[1];
    if (!href || !local(href)) continue;
    if (/rel="(stylesheet|modulepreload)"/.test(tag)) { out.add(href); if (href.endsWith('.js')) queue.push(href); }
  }
  for (const m of html.matchAll(/<script\b[^>]*src="([^"]+)"/g)) {
    if (local(m[1])) { out.add(m[1]); queue.push(m[1]); }
  }
  while (queue.length) {
    const f = queue.shift();
    const src = read(f);
    const specs = [
      ...src.matchAll(/^\s*import\s+(?:[^'"]*?from\s+)?['"](\.[^'"]+)['"]/gm),
      ...src.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g),
      ...src.matchAll(/^\s*export\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/gm),
    ].map((x) => x[1]);
    for (const s of specs) {
      const p = normalize(join(dirname(f), s)).replace(/\\/g, '/');
      if (!existsSync(new URL('../' + p, import.meta.url))) continue;
      if (!out.has(p)) { out.add(p); queue.push(p); }
    }
  }
  return [...out];
}

test('CODE_FILES 는 app.js 로 시작한다(app.js 를 못 받으면 확인을 그만두는 기준)', () => {
  assert.equal(codeFiles()[0], 'app.js');
});

test('화면이 읽는 우리 파일(html·css·js)이 모두 CODE_FILES 에 있다', () => {
  const have = new Set(codeFiles());
  const missing = usedFiles().filter((f) => !have.has(f));
  assert.deepEqual(missing, [], `새 버전 감지가 안 보는 파일: ${missing.join(', ')}`);
});

test('CODE_FILES 의 파일이 모두 실제로 있다', () => {
  for (const f of codeFiles()) assert.ok(existsSync(new URL('../' + f, import.meta.url)), f);
});
