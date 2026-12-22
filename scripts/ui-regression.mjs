// npm run test:ui. Real React and CodeMirror, with every browser request mocked or blocked.
// Use Playwright's Chromium, installed Chrome or Edge, or select a channel with PLAYWRIGHT_CHANNEL.
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const bundle = await build({
  stdin: {
    loader: 'tsx',
    resolveDir: path.resolve(import.meta.dirname, '..'),
    contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { EXTRA_PRESETS } from './src/core/presets';
      import { AgentEditor } from './src/ui/AgentEditor';
      import { AiConnectWindow } from './src/ui/AiConnect';
      import { FileEditor, editorGuard } from './src/ui/FileEditor';
      import { AppCtx, bumpFs } from './src/ui/util';
      import { call } from './src/ui/api';
      import { initialState } from './src/ui/store';

      const existing = location.pathname === '/edit';
      const profiles = existing ? EXTRA_PRESETS.filter(p => p.id === 'gpt') : [];
      const state = { ...initialState, config: { profiles } };
      const toast = text => document.querySelector('output').textContent = text;
      window.editorGuard = editorGuard;
      function Demo() {
        const [file, setFile] = useState('start.txt');
        const [connect, setConnect] = useState(location.pathname === '/connect');
        const [editing, setEditing] = useState(existing ? 'gpt' : null);
        return <AppCtx.Provider value={{ state, act: call, toast, openAgent: setEditing }}>
          {connect && <AiConnectWindow hidden={false} onClose={() => setConnect(false)} onAway={() => {}} />}
          {editing && <AgentEditor id={editing} onClose={() => setEditing(null)} />}
          {location.pathname === '/editor' && <>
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

async function launch() {
  const channels = process.env.PLAYWRIGHT_CHANNEL ? [process.env.PLAYWRIGHT_CHANNEL] : [undefined, 'chrome', 'msedge'];
  const errors = [];
  for (const channel of channels) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch (e) {
      errors.push(e);
    }
  }
  throw new AggregateError(errors, 'Could not launch the test browser. Run npx playwright install chromium or set PLAYWRIGHT_CHANNEL.');
}

const origin = 'http://127.0.0.1:41237';
const file = (rel, mtimeMs = 1) => ({ text: 'contents-' + rel, mtimeMs, size: 14, eol: 'lf', binary: false, truncated: false, bom: false });
const browser = await launch();
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  const writes = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const reply = (result) => route.fulfill({ json: { ok: true, result } });
    switch (url.pathname) {
      case '/app.js':
        return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      case '/connect':
      case '/edit':
      case '/editor':
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><output></output><div id="root"></div><script src="/app.js"></script>' });
      case '/api/tools.look':
      case '/api/agents.checkCancel':
      case '/api/agents.save':
        return reply(null);
      case '/api/agents.check':
        return reply({ models: [{ id: 'gemini-3-pro' }], agent: 'fixture', modes: [], ms: 1 });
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
  const post = async (action, label) => {
    const pending = page.waitForResponse(origin + '/api/' + action);
    await button(label).click();
    const response = await pending;
    await response.finished();
    return response.request().postDataJSON();
  };

  // Hold just one response so newer requests can complete first, then wait for React to render.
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

  // The primary connection window and the manual form have separate state and save paths.
  await page.goto(origin + '/connect');
  const card = async (name) => {
    await page.locator('.ai-card').getByText(name, { exact: true }).click();
    await button('API 키로 연결').click();
  };
  await card('GPT');
  await page.getByLabel('GPT API 키').fill('dummy-gpt');
  await button('‹ 목록').click();
  await card('Gemini');
  const gemini = page.getByLabel('Gemini API 키');
  assert.equal(await gemini.inputValue(), '');
  assert.equal(await button('연결').isDisabled(), true);
  await gemini.fill('dummy-gemini');
  const connected = page.waitForRequest(origin + '/api/agents.save');
  const guided = await post('agents.check', '연결');
  assert.equal(guided.profile.id, 'gemini');
  assert.equal(guided.apiKey, 'dummy-gemini');
  assert.deepEqual((await connected).postDataJSON().key, { name: 'gemini', value: 'dummy-gemini' });
  await page.locator('.ai-done').waitFor();
  console.log('PASS the connection window uses only the current provider’s key');

  const key = page.locator('input[type=password]');
  const checkGPT = async () => {
    await key.fill('dummy-gpt');
    const data = await post('agents.check', '연결 확인');
    assert.equal(data.profile.id, 'gpt');
    assert.equal(data.apiKey, 'dummy-gpt');
    await page.locator('.check-result.good').waitFor();
  };
  for (const target of ['gemini-api', 'local']) {
    await page.goto(origin + '/connect');
    await button('다른 AI 더 보기').click();
    await button('직접 설정해서 추가하기').click();
    const presets = page.locator('select').first();
    await presets.selectOption('gpt');
    await checkGPT();
    await presets.selectOption(target);
    if (target === 'local') assert.equal(await key.count(), 0);
    else assert.equal(await key.inputValue(), '');
    assert.equal(await page.locator('.check-result').count(), 0);
    const checked = await post('agents.check', '연결 확인');
    assert.equal(checked.profile.id, target);
    assert.ok(!checked.apiKey);
    const saved = await post('agents.save', '저장');
    assert.equal(saved.profiles[0].id, target);
    assert.equal(saved.key, undefined);
    console.log('PASS switching the manual preset to ' + target + ' clears the old key for both checking and saving');
  }

  await page.goto(origin + '/edit');
  await button('고급 설정').click();
  const keyName = page.getByPlaceholder('openai (또는 env:OPENAI_API_KEY)');
  await checkGPT();
  await page.getByPlaceholder('https://api.openai.com/v1').fill('http://localhost:4200/v1');
  assert.equal(await key.inputValue(), '');
  assert.equal(await page.locator('.check-result').count(), 0);
  await checkGPT();
  await keyName.fill('env:AI_DE_TEST_KEY');
  assert.equal(await key.count(), 0);
  assert.equal(await page.locator('.check-result').count(), 0);
  assert.equal((await post('agents.check', '연결 확인')).apiKey, undefined);
  await keyName.fill('fixture-key');
  assert.equal(await key.inputValue(), '');
  await key.fill('dummy-new');
  const edited = await post('agents.save', '저장');
  assert.equal(edited.profiles[0].apiKeyRef, 'fixture-key');
  assert.deepEqual(edited.key, { name: 'fixture-key', value: 'dummy-new' });
  console.log('PASS editing the address or key reference clears the old input and still saves a new key with the profile');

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
  await page.getByText('저장했어요').waitFor();
  assert.equal(await cm.innerText(), 'first-later');
  assert.equal(await dirty(), true);
  assert.equal(await page.locator('.dirty-dot').count(), 1);
  assert.equal(await button('저장').isEnabled(), true);
  assert.equal(writes.length, 0);
  await button('저장').click();
  await page.locator('.dirty-dot').waitFor({ state: 'detached' });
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
  await page.locator('.dirty-dot').waitFor({ state: 'detached' });
  assert.equal(writes.at(-1).rel, 'b.txt');
  assert.equal(writes.at(-1).baseMtime, 1);
  assert.deepEqual(errors, []);
  console.log('PASS a late save cannot clear edits or change the base timestamp of another file');
} finally {
  await browser.close();
}
