// Real React components and CodeMirror. Every browser request is handled here or blocked.
// npm run test:ui after installing Chromium with Playwright, or set PLAYWRIGHT_CHANNEL=chrome / msedge.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const bundle = await build({
  stdin: {
    loader: 'tsx',
    resolveDir: process.cwd(),
    contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { AgentEditor } from './src/ui/AgentEditor';
      import { FileEditor, editorGuard } from './src/ui/FileEditor';
      import { AppCtx, bumpFs } from './src/ui/util';
      import { call } from './src/ui/api';
      import { initialState } from './src/ui/store';
      const report = (text) => document.querySelector('output').textContent = text;
      const ctx = { state: { ...initialState, config: { profiles: [] } }, act: call, toast: report };
      window.editorGuard = editorGuard;
      function Demo() {
        const [file, setFile] = useState('start.txt');
        return <AppCtx.Provider value={ctx}>
          {location.pathname === '/preset' ? <AgentEditor id="new" onClose={() => report('closed')} /> :
            <>
              <button onClick={() => setFile('a.txt')}>A</button>
              <button onClick={() => setFile('b.txt')}>B</button>
              <button onClick={bumpFs}>Refresh</button>
              <FileEditor rel={file} />
            </>}
        </AppCtx.Provider>;
      }
      createRoot(document.getElementById('root')).render(<Demo />);
    `,
  },
  bundle: true,
  write: false,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
});

const origin = 'http://127.0.0.1:41237';
const file = (rel, mtimeMs = 1) => ({ text: 'contents-' + rel, mtimeMs, size: 14, eol: 'lf', binary: false, truncated: false, bom: false });
const channel = process.env.PLAYWRIGHT_CHANNEL || (existsSync(chromium.executablePath()) ? undefined : 'chrome');
const browser = await chromium.launch({ channel, headless: true });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  const keys = [];
  const writes = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const reply = (result) => route.fulfill({ json: { ok: true, result } });
    switch (url.pathname) {
      case '/app.js':
        return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      case '/editor':
      case '/preset':
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><output></output><div id="root"></div><script src="/app.js"></script>' });
      case '/api/agents.check':
        return reply({ agent: 'fixture', models: [], modes: [], ms: 1 });
      case '/api/agents.save':
        return reply(null);
      case '/api/secrets.set':
        keys.push(req.postDataJSON());
        return reply(null);
      case '/api/fs.read':
        return reply(file(req.postDataJSON().rel));
      case '/api/fs.write':
        writes.push(req.postDataJSON());
        return reply({ mtimeMs: 10, size: req.postDataJSON().text.length });
      default:
        return route.abort();
    }
  });

  const button = (name) => page.getByRole('button', { name, exact: true });
  // Hold just one response so newer requests can complete first. Wait for React to render it before asserting.
  async function hold(action, trigger) {
    const url = origin + '/api/' + action;
    const gate = Promise.withResolvers();
    await page.route(url, async (route) => route.fulfill({ json: await gate.promise }), { times: 1 });
    const pending = page.waitForRequest(url);
    await trigger();
    const req = await pending;
    return {
      body: req.postDataJSON(),
      async finish(json) {
        const reply = page.waitForResponse((r) => r.request() === req);
        gate.resolve(json);
        await (await reply).finished();
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      },
    };
  }

  await page.goto(origin + '/preset');
  const presets = page.locator('select').first();
  const key = page.locator('input[type=password]');
  const probe = async (id, expected) => {
    const pending = page.waitForRequest(origin + '/api/agents.check');
    await button('연결 확인').click();
    const body = (await pending).postDataJSON();
    assert.equal(body.profile.id, id);
    assert.equal(body.apiKey || '', expected);
    await page.getByText('연결됐어요').waitFor();
  };
  await presets.selectOption('gpt');
  await key.fill('dummy-gpt');
  await probe('gpt', 'dummy-gpt');
  await presets.selectOption('gemini-api');
  assert.equal(await key.inputValue(), '');
  assert.equal(await page.locator('.check-result').count(), 0);
  await probe('gemini-api', '');
  await button('저장').click();
  await page.getByText('closed').waitFor();
  assert.deepEqual(keys, []);
  await key.fill('dummy-gemini');
  await presets.selectOption('local');
  assert.equal(await key.count(), 0);
  await probe('local', '');
  console.log('PASS switching API presets never sends or saves the previous key');

  await presets.selectOption('gpt');
  for (const [placeholder, value] of [['https://api.openai.com/v1', 'http://localhost:4200/v1'], ['openai (또는 env:OPENAI_API_KEY)', 'fixture-key']]) {
    await key.fill('dummy-gpt');
    await probe('gpt', 'dummy-gpt');
    await page.getByPlaceholder(placeholder).fill(value);
    assert.equal(await key.inputValue(), '');
    assert.equal(await page.locator('.check-result').count(), 0);
  }
  await key.fill('dummy-new');
  const saved = page.waitForResponse(origin + '/api/secrets.set');
  await button('저장').click();
  await saved;
  assert.deepEqual(keys, [{ name: 'fixture-key', value: 'dummy-new' }]);
  console.log('PASS editing the address or key name clears the key and check, then accepts a new key');

  await page.goto(origin + '/editor');
  const cm = page.locator('.cm-content');
  const dirty = () => page.evaluate(() => window.editorGuard.dirty);
  await cm.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('first');
  const saving = await hold('fs.write', () => page.keyboard.press('Control+s'));
  assert.equal(saving.body.text, 'first');
  await page.keyboard.type('-later');
  await page.keyboard.press('Control+s');
  await saving.finish({ ok: true, result: { mtimeMs: 5, size: 5 } });
  assert.equal(await cm.innerText(), 'first-later');
  assert.equal(await dirty(), true);
  assert.equal(await button('저장').isEnabled(), true);
  assert.equal(writes.length, 0);
  await button('저장').click();
  await page.locator('.dirty-dot').waitFor({ state: 'hidden' });
  assert.equal(writes[0].text, 'first-later');
  assert.equal(writes[0].baseMtime, 5);
  assert.equal(await dirty(), false);
  console.log('PASS typing during a save keeps the later edits guarded and saveable');

  for (const late of [{ ok: true, result: file('a.txt') }, { ok: false, error: 'late failure' }]) {
    const opening = await hold('fs.read', () => button('A').click());
    assert.equal(opening.body.rel, 'a.txt');
    await button('B').click();
    await cm.getByText('contents-b.txt').waitFor();
    await opening.finish(late);
    assert.equal(await page.locator('.file-name').innerText(), 'b.txt');
    assert.equal(await cm.innerText(), 'contents-b.txt');
  }
  const refresh = await hold('fs.read', () => button('Refresh').click());
  assert.equal(refresh.body.rel, 'b.txt');
  await button('A').click();
  await cm.getByText('contents-a.txt').waitFor();
  await refresh.finish({ ok: true, result: file('b.txt', 15) });
  assert.equal(await cm.innerText(), 'contents-a.txt');
  console.log('PASS stale reads, errors and automatic refreshes cannot replace a newer file');

  await cm.click();
  await page.keyboard.type('edit-a');
  const previous = await hold('fs.write', () => button('저장').click());
  await button('B').click();
  await cm.getByText('contents-b.txt').waitFor();
  await cm.click();
  await page.keyboard.type('edit-b');
  await previous.finish({ ok: true, result: { mtimeMs: 25, size: 20 } });
  assert.equal(await dirty(), true);
  await button('저장').click();
  await page.locator('.dirty-dot').waitFor({ state: 'hidden' });
  assert.equal(writes.at(-1).rel, 'b.txt');
  assert.equal(writes.at(-1).baseMtime, 1);
  assert.deepEqual(errors, []);
  console.log('PASS a late save cannot clear edits or change the base timestamp of another file');
} finally {
  await browser.close();
}
