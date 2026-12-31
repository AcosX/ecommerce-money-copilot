'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};

function element() {
  const events = {}, children = new Map();
  return {
    dataset: {}, value: '', textContent: '', innerHTML: '',
    style: { setProperty: noop }, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, removeAttribute: noop, append: noop, remove: noop, focus: noop,
    getBoundingClientRect: () => ({ bottom: 0, right: 0 }),
    addEventListener(type, fn) { (events[type] ??= []).push(fn); },
    async fire(type) {
      for (const fn of events[type] || []) await fn({ preventDefault: noop, target: this });
    },
    querySelector(s) {
      if (!children.has(s)) children.set(s, element());
      return children.get(s);
    },
    querySelectorAll: () => []
  };
}

// Exercise real form handlers, rendering, storage and the agent client without a browser or a network.
async function boot({ db = new Map(), memory, reply } = {}) {
  const doc = element(), el = id => doc.querySelector('#' + id);
  Object.assign(doc, {
    getElementById: el, documentElement: element(), body: element(), createElement: element,
    currentScript: { src: 'https://example.test/js/emc-shop-app.js' }
  });
  const parts = { create: () => ({ state: () => ({}), play: noop, burst: noop, cancel: noop, close: noop }) };
  const root = {
    document: doc, addEventListener: noop, dispatchEvent: noop, innerWidth: 1280, innerHeight: 800,
    ResizeObserver: class { observe() {} }, CustomEvent: class {}, URL, performance, TextEncoder, AbortController,
    console: { error: noop }, setInterval: noop, setTimeout: noop, clearTimeout: noop,
    localStorage: { getItem: k => db.get(k) ?? null, setItem: (k, v) => db.set(k, v) },
    fetch: async () => ({ ok: false }), EmcAudio: parts, EmcJuice: parts, EmcMissionMail: parts,
    EmcSession: {
      isLoggedIn: () => !!memory, status: () => 'idle',
      current: () => memory ? { player: { id: 'a' }, authenticated: true } : null
    },
    EmcApi: {
      async get(url) {
        if (url.startsWith('/api/projects?')) return { items: [{ id: 'p', name: '小店', platform: 'xiaohongshu' }] };
        if (url.startsWith('/api/agent/memory')) return memory(url);
        return { items: [] };
      },
      async post(url, body) { assert.equal(url, '/api/agent/chat'); return reply(body); }
    }
  };
  root.window = root;
  vm.createContext(root);
  for (const name of ['markdown', 'agent-client', 'tutorial-save', 'companion', 'copilot', 'sky', 'game',
    'journey', 'journey-story', 'journey-guidance', 'level-coach', 'journey-ui', 'shop-app']) {
    const file = path.join(__dirname, '../emc-' + name + '.js');
    vm.runInContext(fs.readFileSync(file, 'utf8'), root, { filename: file });
  }
  if (memory) await doc.fire('emc:session-changed');
  await tick();
  const state = () => JSON.parse(root.render_game_to_text());
  assert.equal(state().journey.project_id, memory ? 'p' : null);
  async function send(text) {
    el('copilotInput').value = text;
    await el('copilotInput').fire('input');
    assert.equal(el('copilotSend').disabled, false);
    await el('copilotForm').fire('submit');
  }
  function challenge() {
    const task = root.EmcGame.SIDE[0];
    const click = (dataset, id) => el('panelBody').onclick({ target: { closest: () => ({ dataset, id }) } });
    el('sideButton').onclick();
    click({ task: task.id });
    click({ answer: String(task.answer) });
    click({}, 'submitAnswer');
    assert.deepEqual(state().side_completed, [task.id]);
  }
  return { root, state, el, send, challenge };
}

test('游客长对话不阻塞支线和主题保存，页面仍可阅读完整对话', async () => {
  const db = new Map();
  const app = await boot({ db, reply: () => ({ reply: '店'.repeat(8000) }) });
  for (let i = 1; i <= 3; i++) await app.send('计划' + i);
  assert.equal(app.state().chat.history_count, 6);
  app.challenge();
  app.el('themeNight').onclick();
  assert.equal(app.el('saveRetry').hidden, true);
  const restored = await boot({ db });
  assert.deepEqual(restored.state().side_completed, app.state().side_completed);
  assert.equal(restored.state().sky.mode, 'night');
  assert.equal(restored.state().chat.history_count, 4);
  assert.match(restored.el('socialMessages').innerHTML, /计划3/);
  assert.doesNotMatch(restored.el('socialMessages').innerHTML, /计划1/);
});

test('支线存储失败时提示重试，恢复写入后可以保存当前进度', async () => {
  const db = new Map();
  const { root, el, challenge, state } = await boot({ db });
  const write = root.localStorage.setItem;
  root.localStorage.setItem = () => { throw Error('QuotaExceededError'); };
  challenge();
  assert.match(el('toast').textContent, /保存失败|未保存/);
  assert.doesNotMatch(el('toast').textContent, /已放入背包/);
  assert.equal(el('saveRetry').hidden, false);
  root.localStorage.setItem = write;
  assert.equal(el('saveRetry').onclick(), true);
  assert.deepEqual((await boot({ db })).state().side_completed, state().side_completed);
});

for (const order of ['first', 'during', 'last', 'empty', 'slow-activity']) {
  test('历史与聊天交错时保留新对话及亲密度 ' + order, async () => {
    let finishRead, finishReply;
    const late = new Promise(resolve => { finishRead = resolve; });
    const response = new Promise(resolve => { finishReply = resolve; });
    const prior = { memory: { intimacy_score: 21, interactions_count: 1 }, recent_conversation: [
      { session_id: 'p', user_message: '旧问题', reply: '旧回答' }
    ] };
    const app = await boot({
      memory(url) {
        const isHistory = url.includes('?');
        const defer = order === 'slow-activity' ? !isHistory : isHistory;
        return defer ? late : prior;
      },
      reply: () => response
    });
    if (order === 'first') { finishRead(prior); await tick(); }
    const pending = app.send('新问题');
    await tick();
    if (order === 'during') { finishRead(prior); await tick(); }
    finishReply({ reply: '新回答', memory: { intimacy_score: 24, interactions_count: 2 } });
    await pending;
    finishRead(order === 'empty' ? { ...prior, recent_conversation: [] } : prior);
    await tick();
    const html = app.el('socialMessages').innerHTML;
    assert.match(html, /新问题/);
    assert.match(html, /新回答/);
    assert.equal(html.includes('旧回答'), order === 'first');
    assert.equal(app.el('socialAffinity').textContent, '24/100');
    assert.equal(app.root.EmcAgentClient.snapshot('p').server_version, 2);
  });
}
