import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function backLink(page, { search = '', referrer = '' } = {}) {
  const html = readFileSync(new URL(`../public/${page}.html`, import.meta.url), 'utf8');
  const link = { href: html.match(/id="backLink" href="([^"]+)"/)[1] };
  const location = new URL(`https://example.test:3211/${page}.html${search}`);
  const document = { referrer };
  const script = page === 'monitor'
    ? html.slice(html.indexOf('(function fixBackLink()'), html.indexOf('})();', html.indexOf('(function fixBackLink()')) + 5)
    : html.slice(html.indexOf("if ($('backLink')) {"), html.indexOf('const STATE_ORDER'));
  vm.runInNewContext(script, { URL, URLSearchParams, location, document, q: new URLSearchParams(search), $: () => link });
  return link.href;
}

for (const page of ['monitor', 'wall']) {
  test(`${page}: direct entry returns to explicit speed page, not monitor root`, () => {
    assert.equal(backLink(page), '/index.html');
  });
  test(`${page}: a root referrer still resolves to the speed page`, () => {
    assert.equal(backLink(page, { referrer: 'https://example.test:3211/' }), '/index.html');
  });
  test(`${page}: tool referrer is preserved`, () => {
    assert.equal(backLink(page, { referrer: 'https://example.test:3211/chat.html?x=1' }), '/chat.html?x=1');
  });
}
test('monitor: explicit root back parameter resolves to speed page', () => {
  assert.equal(backLink('monitor', { search: '?back=%2F' }), '/index.html');
});
