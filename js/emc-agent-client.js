/* Bridge the six-level island companion to the production #62 FastAPI Agent.
 * No second agent backend, schema, migration, or client-supplied system prompt.
 * The production service saves registered-player conversation in AuditEvent,
 * while guest chat is read-only and local companion practice stays on-device.
 */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.EmcAgentClient = api;
    root.EmcCopilotTransport = api.transport;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';
  const cache = new Map(), loading = new Map(), chatRevisions = new Map();
  let nextRevision = 0;
  const revision = key => chatRevisions.get(key) || 0;
  const identity = () => root.EmcSession?.current()?.player?.id || 'guest';
  const loggedIn = () => Boolean(root.EmcSession?.isLoggedIn() && identity() !== 'guest');
  const keyFor = id => identity() + ':' + String(id || 'guest');
  const clamp = v => Math.max(0, Math.min(100, Number(v) || 0));
  const replySource = provider => provider === 'verified_calculation' ? 'calculation' : ['ai_gateway_live', 'ai_gateway'].includes(provider) ? 'ai' : ['local_copilot', 'local_copilot_fallback'].includes(provider) ? 'local-guide' : 'history';
  function snapshot(id) { return cache.get(keyFor(id)) || null; }
  function view(memory) {
    const score = clamp(memory?.intimacy_score ?? 20);
    return {
      version: 1, source: 'server', server_version: Number(memory?.interactions_count || 0),
      affinity: score, patience: clamp(memory?.patience_score ?? 80), streak: 0, perks: [],
      level: memory?.current_focus_level || 'L1', emotion: null
    };
  }
  function updateMemory(key, memory) {
    if (!memory) return true;
    const next = view(memory);
    if (cache.get(key)?.server_version > next.server_version) return false;
    cache.set(key, next);
    return true;
  }
  async function sync(id, { signal, force = false } = {}) {
    const key = keyFor(id);
    if (!loggedIn()) return snapshot(id);
    if (!force && cache.has(key)) return cache.get(key);
    if (loading.has(key)) return loading.get(key);
    const start = revision(key);
    const work = root.EmcApi.get('/api/agent/memory', { signal }).then(result => {
      if (key === keyFor(id) && start === revision(key)) updateMemory(key, result.memory);
      return cache.get(key) || null;
    }).finally(() => loading.delete(key));
    loading.set(key, work);
    return work;
  }
  async function history(id, { signal } = {}) {
    if (!loggedIn()) return { items: [], next_before: null };
    const requester = keyFor(id), request = ++nextRevision;
    const data = await root.EmcApi.get('/api/agent/memory?session_id=' + encodeURIComponent(id), { signal });
    if (requester !== keyFor(id)) return { items: [], next_before: null };
    if (request < revision(requester) || !updateMemory(requester, data.memory)) {
      return { items: [], next_before: null, stale: true };
    }
    // Equal server versions can still arrive out of order.
    if (data.memory) chatRevisions.set(requester, request);
    const rows = (data.recent_conversation || []).filter(turn => turn.session_id === id);
    return {
      items: rows.map(turn => ({
        message: turn.user_message || '',
        reply: { text: turn.reply || '', source: replySource(turn.provider) },
        time: turn.occurred_at
      })),
      next_before: null
    };
  }
  async function activity(id, { signal } = {}) {
    // #62 does not implement activity/decay; never fabricate a server heartbeat.
    return snapshot(id) || sync(id, { signal });
  }
  function pause() { /* no server activity clock */ }
  async function transport({ message, context = {} }, { signal } = {}) {
    if (typeof message !== 'string' || !message.trim()) throw new Error('请输入聊天内容');
    const project = typeof context.project_id === 'string' ? context.project_id : null;
    const level = String(context.task?.id || context.level || 'L1');
    const levelId = /^L[1-6]$/.test(level) ? level : 'L1';
    const platform = String(context.platform || context.journey?.platform || '').slice(0, 32);
    const category = String(context.category || context.journey?.category || '').slice(0, 64);
    const session = loggedIn() && project && project.length <= 64 ? project : 'island-guest';
    const body = {
      message: message.trim().slice(0, 2000),
      images: Array.isArray(context.images) ? context.images : [],
      web_search: context.web_search === true,
      level_id: levelId,
      session_id: session,
      client_context: {
        current_view: String(context.page_context?.page || 'shop').slice(0, 32),
        coaching_mode: true,
        source: 'island-companion',
        companion_name: '小商',
        platform,
        category,
        current_task: {
          id: levelId,
          name: String(context.task?.name || '').slice(0, 100),
          deliverable: String(context.task?.deliverable || '').slice(0, 300)
        },
        companion_state: snapshot(project),
        active_project: project && loggedIn() ? {
          id: project,
          platform,
          category
        } : null
      }
    };
    if (!loggedIn()) {
      const recent = Array.isArray(context.history) ? context.history : [];
      body.guest_history = recent.filter(turn =>
        turn && ['user', 'assistant'].includes(turn.role) && typeof turn.text === 'string' && turn.text.trim()
      ).slice(-12).map(turn => ({ role: turn.role, text: turn.text.trim().slice(0, 2000) }));
      if (body.guest_history.at(-1)?.role === 'user' && (body.guest_history.at(-1).text === body.message || body.guest_history.at(-1).text.startsWith(body.message+'\n[已发送 '))) body.guest_history.pop();
    }
    const requester = keyFor(project);
    const native = await root.EmcAvatarAgent?.nativeReply?.(body, { signal });
    const result = native || await root.EmcApi.post('/api/agent/chat', body, { signal, timeoutMs: 45000 });
    if (!result || typeof result.reply !== 'string' || !result.reply.trim()) throw new Error('Agent 没有返回可显示的内容');
    if (requester !== keyFor(project)) throw new Error('账号或经营项目已切换');
    // A reply invalidates earlier reads even if it carries no memory snapshot.
    chatRevisions.set(requester, ++nextRevision);
    updateMemory(requester, result.memory);
    return {
      text: result.reply,
      avatar_spoken: Boolean(result.avatar_spoken),
      source: replySource(result.provider),
      provider: result.provider || 'unknown',
      model: result.model || 'xiaoshang-v1',
      emotion: result.emotion || null,
      pose: result.pose || result.avatar_state || 'speak',
      tool_calls: Array.isArray(result.tool_calls) ? result.tool_calls : (Array.isArray(result.tool_traces) ? result.tool_traces : []),
      ui_actions: Array.isArray(result.ui_actions) ? result.ui_actions : [],
      knowledge_citations: Array.isArray(result.knowledge_citations) ? result.knowledge_citations : [],
      roi_calculation: result.roi_calculation && typeof result.roi_calculation === 'object' ? result.roi_calculation : null,
      saved_artifact: result.saved_artifact && typeof result.saved_artifact === 'object' ? result.saved_artifact : null,
      state: result.memory ? cache.get(requester) : undefined,
    };
  }
  return {
    snapshot, sync, history, activity, pause, transport,
    // Guest chat works via /api/agent/chat, but there is no persistent guest
    // project state; the UI should keep local chat history for guests.
    guestAvailable: () => false,
    configure: () => {}
  };
});
