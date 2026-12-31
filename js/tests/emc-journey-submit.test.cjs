'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const J = require('../emc-journey.js');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function submit(status, { completed = 0, offline = false, retry = false } = {}) {
  const project = { id: 'p', name: '小店', platform: 'xiaohongshu', category: '收纳' };
  const artifacts = J.LEVELS.slice(0, completed).map(l => ({
    id: l.id, project_id: project.id, artifact_type: l.type, origin: 'formal', status: 'approved'
  }));
  const reviews = [], notifications = [], requests = [], events = {};
  const host = { dataset: {}, classList: { add() {} }, addEventListener(type, fn) { events[type] = fn; } };
  let poll, serial = 0, open = false;
  const api = {
    newIdempotencyKey: () => String(++serial),
    async get(url) {
      if (offline && reviews.length) throw Error('刷新失败');
      const rows = { '/api/projects': [project], '/api/artifacts': artifacts, '/api/verifications': reviews };
      return { items: structuredClone(rows[url.split('?')[0]]) };
    },
    async post(url, body, options) {
      requests.push(options.idempotencyKey);
      if (url === '/api/artifacts') {
        artifacts.unshift({ ...body, id: 'a', version: 1, status: 'draft' });
        return structuredClone(artifacts[0]);
      }
      assert.equal(url, '/api/verifications');
      if (retry && requests.length === 2) throw Error('请重试');
      reviews.unshift({ ...body, id: 'v', status, agent_review: { state: 'waiting_manual' } });
      artifacts[0].status = status === 'pending' ? 'submitted' : status;
      return structuredClone(reviews[0]);
    }
  };
  const root = {
    EmcApi: api, EmcJourney: J, EmcJourneyStory: require('../emc-journey-story.js'),
    EmcSession: { current: () => ({ authenticated: true, player: { id: 'a' } }), isLoggedIn: () => true },
    setInterval(fn) { poll = fn; }, document: { hidden: false }, localStorage: { getItem: () => null }
  };
  root.window = root;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../emc-journey-ui.js'), 'utf8'), root);
  const j = root.EmcJourneyUI.create({
    container: host, shopName: () => '', partnerName: () => '小商', isOpen: () => open,
    onUpdate() {}, sound() {}, notify: event => notifications.push(event.text)
  });
  await j.refresh();
  assert.equal(j.summary().project_id, project.id);
  open = true;
  j.openLevel(J.LEVELS[completed].id, 'submit');
  const form = host.innerHTML;
  const notes = '本次经营方向选择桌面收纳用品，计划核对不同渠道的成本和需求，再决定是否试卖。先记录样本来源和日期。';
  const target = { id: 'journeyDelivery', elements: { notes: { value: notes }, confirm: { checked: true } } };
  const send = () => events.submit({ preventDefault() {}, target });
  send();
  send();
  assert.equal(j.summary().busy, true);
  await tick();
  if (retry) {
    assert.equal(j.summary().error, '请重试');
    assert.ok(host.innerHTML.includes(notes));
    send();
    await tick();
    assert.equal(requests[1], requests[2]);
  }
  assert.equal(requests.length, retry ? 3 : 2);
  assert.equal(j.summary().busy, false);
  assert.equal(j.summary().error, offline ? '刷新失败' : '');
  return {
    j, form, host, notifications,
    async approve() {
      offline = false;
      artifacts[0].status = reviews[0].status = 'approved';
      poll();
      await tick();
    }
  };
}

test('待审核时可进入下一关，重试与双击不重复提交，也不提前宣告通过', async () => {
  const { j, form, host, notifications } = await submit('pending', { retry: true });
  assert.equal(j.progress().xp, 0);
  assert.equal(j.progress().current.id, 'L2');
  assert.doesNotMatch(form, /即通过|提交并通过/);
  assert.match(host.innerHTML, /待审核|等待审核|审核中/);
  assert.doesNotMatch(host.innerHTML, /已通过|并通过/);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /待审核|等待审核|审核中/);
  assert.doesNotMatch(notifications[0], /通过/);
});

for (const completed of [0, 5]) {
  test('L' + (completed + 1) + ' 待审核且刷新失败时保留回执，轮询确认后才计入经验', async () => {
    const { j, host, notifications, approve } = await submit('pending', { completed, offline: true });
    const state = j.progress(), level = state.levels[completed];
    assert.equal(state.xp, completed * 160);
    assert.equal(level.artifact.status, 'submitted');
    assert.equal(level.submission.status, 'pending');
    assert.equal(state.submittedCount, completed + 1);
    assert.equal(state.current?.id, completed ? undefined : 'L2');
    assert.match(host.innerHTML, /交付回执/);
    if (completed) assert.doesNotMatch(notifications[0] + host.innerHTML, /下一关/);
    await approve();
    assert.equal(j.progress().xp, (completed + 1) * 160);
    assert.equal(j.summary().status, 'approved');
    assert.equal(j.summary().error, '');
    assert.doesNotMatch(host.innerHTML, /待审核|等待审核|审核中/);
  });
}

test('即时审核的通过与驳回按回执区分，刷新故障不改变结果', async () => {
  const ok = await submit('approved', { offline: true });
  assert.equal(ok.j.progress().xp, 160);
  assert.match(ok.notifications[0], /通过/);
  const rejected = await submit('rejected', { offline: true });
  assert.equal(rejected.j.summary().status, 'rejected');
  assert.equal(rejected.j.progress().xp, 0);
  assert.equal(rejected.j.progress().current.id, 'L2');
  assert.match(rejected.notifications[0], /补充|完善/);
});
