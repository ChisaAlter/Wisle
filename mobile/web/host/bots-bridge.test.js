import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  MOBILE_BOTS_RPC_ALLOWLIST,
  normalizeMobileAccessDecision,
  callBotsRpc,
  normalizeBotsList,
  normalizeBotItems,
  normalizeAccessRequests,
  normalizeBotGroups,
  normalizeItemQuestions,
  buildQuickAnswerPayload,
  buildBotsDigest,
  createBotsBridge,
  ensureBotsState,
  refreshBotsOverview,
  hasBotsSubView,
  stepBackBotsView,
  getBotsOverlayElement,
  syncBotsDrawerEntry,
  renderBotsOverlay,
} from '../app/bots-view.js';

const require = createRequire(import.meta.url);
const {
  HOST_RPC_METHODS,
  DSH_BOTS_RPC_METHODS,
  isAllowedHostMethod,
  isAllowedDshBotsMethod,
  resolveDshBotsWireMethod,
  forwardHostRpc,
  forwardDshBotsRpc,
} = require('../../../src/shared/dshd-host-tunnel.js');

const REQUIRED_SAFE_METHODS = [
  'bots.list',
  'bots.items.list',
  'bots.items.owner.list',
  'bots.items.owner.review',
  'bots.items.detail',
  'bots.items.ownerComment',
  'bots.items.ownerStatus',
  'bots.items.ownerSnooze',
  'bots.items.ownerReassign',
  'bots.items.owner.reassign',
  'bots.access.list',
  'bots.access.decide',
  'bots.groups.list',
  'bots.groups.create',
  'bots.groups.messages',
  'bots.groups.send',
  'bots.groups.approvePlan',
  'bots.groups.newThread',
  'bots.groups.rename',
  'bots.budget.get',
  'bots.budget.usage',
  'bots.decisions.read',
];

const BLOCKED_SENSITIVE_METHODS = [
  'bots.delete',
  'bots.create',
  'bots.tools.add',
  'bots.tools.remove',
  'bots.share.import',
  'bots.connectors.update',
  'bots.connectors.webhooks.create',
  'bots.settings.set',
  'bots.settings.update',
];

function createMockDocument() {
  class MockNode {
    constructor(tag) {
      this.nodeType = 1;
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this.value = '';
      this.disabled = false;
      this._text = '';
      this.classList = {
        add: (cls) => {
          const set = new Set(String(this.attrs.class || '').split(/\s+/).filter(Boolean));
          set.add(cls);
          this.attrs.class = [...set].join(' ');
        },
        remove: (cls) => {
          const set = new Set(String(this.attrs.class || '').split(/\s+/).filter(Boolean));
          set.delete(cls);
          this.attrs.class = [...set].join(' ');
        },
        contains: (cls) => String(this.attrs.class || '').split(/\s+/).includes(cls),
      };
    }

    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }

    get textContent() {
      if (!this.children.length) return this._text;
      return this.children.map((c) => c.textContent ?? String(c)).join('');
    }

    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        this.dataset[key] = String(value);
      }
    }

    getAttribute(name) {
      return this.attrs[name] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }

    replaceChildren(...nodes) {
      this.children = [...nodes];
    }

    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    click() {
      for (const fn of this.listeners.get('click') || []) fn();
    }

    querySelector(selector) {
      const match = (node) => {
        if (selector.startsWith('.')) {
          return node.classList?.contains(selector.slice(1));
        }
        const attrMatch = selector.match(/^\[([a-z0-9-]+)="([^"]+)"\]$/i);
        if (attrMatch) {
          return node.attrs?.[attrMatch[1]] === attrMatch[2];
        }
        return false;
      };
      const queue = [...this.children];
      while (queue.length) {
        const next = queue.shift();
        if (next && next.nodeType === 1) {
          if (match(next)) return next;
          queue.push(...(next.children || []));
        }
      }
      return null;
    }
  }

  return {
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };
}

describe('Mobile E2EE dshBots.rpc tunnel and bots view bridge', () => {
  test('dshd-host-tunnel whitelists dshBots.rpc safe subset and rejects arbitrary methods without calling fetch', async () => {
    assert.equal(isAllowedHostMethod('dshBots.rpc'), true);
    assert.equal(HOST_RPC_METHODS.has('dshBots.rpc'), true);

    for (const method of REQUIRED_SAFE_METHODS) {
      assert.equal(isAllowedDshBotsMethod(method), true, `expected allowlisted: ${method}`);
      assert.equal(DSH_BOTS_RPC_METHODS.has(method), true);
    }
    assert.equal(resolveDshBotsWireMethod('bots.items.detail'), 'bots.items.owner.show');
    assert.equal(resolveDshBotsWireMethod('bots.items.ownerComment'), 'bots.items.owner.comment');
    assert.equal(resolveDshBotsWireMethod('bots.items.ownerStatus'), 'bots.items.owner.status');
    assert.equal(resolveDshBotsWireMethod('bots.items.ownerSnooze'), 'bots.items.owner.snooze');
    assert.equal(resolveDshBotsWireMethod('bots.items.ownerReassign'), 'bots.items.owner.reassign');
    assert.equal(resolveDshBotsWireMethod('bots.groups.messages'), 'bots.groups.read');

    let fetchCalls = 0;
    const fakeFetch = async () => {
      fetchCalls += 1;
      return new Response('{}');
    };
    for (const blocked of BLOCKED_SENSITIVE_METHODS) {
      assert.equal(isAllowedDshBotsMethod(blocked), false, `expected blocked: ${blocked}`);
      await assert.rejects(
        () => forwardHostRpc({
          origin: 'http://127.0.0.1:3080',
          method: 'dshBots.rpc',
          payload: { method: blocked, params: {} },
          fetchImpl: fakeFetch,
        }),
        /dshBots 方法不允许转发/,
      );
    }
    await assert.rejects(
      () => forwardDshBotsRpc({ origin: 'http://127.0.0.1:3080', payload: {}, fetchImpl: fakeFetch }),
      /dshBots 方法不允许转发/,
    );
    assert.equal(fetchCalls, 0);
  });

  test('forwardHostRpc forwards whitelisted dshBots.rpc to loopback /dsh-bots/rpc with cookie and wire alias', async () => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url: String(url), headers: init.headers, body });
      if (body.method === 'bots.items.owner.comment') {
        return new Response(JSON.stringify({ ok: true, result: { saved: true, uid: body.params.uid } }));
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'missing' } }));
    };

    const okRes = await forwardHostRpc({
      origin: 'http://127.0.0.1:3080',
      method: 'dshBots.rpc',
      payload: { method: 'bots.items.ownerComment', params: { uid: 'item-1', text: '批准上线' } },
      cookie: 'dsh-browser-session=tok123',
      fetchImpl,
    });
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.value, { saved: true, uid: 'item-1' });
    assert.equal(requests[0].url, 'http://127.0.0.1:3080/dsh-bots/rpc');
    assert.equal(requests[0].headers.Cookie, 'dsh-browser-session=tok123');
    assert.deepEqual(requests[0].body, {
      method: 'bots.items.owner.comment',
      params: { uid: 'item-1', text: '批准上线' },
    });

    const errRes = await forwardHostRpc({
      origin: 'http://127.0.0.1:3080',
      method: 'dshBots.rpc',
      payload: { args: { method: 'bots.decisions.read', params: { itemUid: 'missing' } } },
      fetchImpl,
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.error.code, 'not_found');

    // Non-loopback origin must still be rejected
    await assert.rejects(
      () => forwardHostRpc({
        origin: 'http://example.com:3080',
        method: 'dshBots.rpc',
        payload: { method: 'bots.list', params: {} },
        fetchImpl,
      }),
      /loopback/,
    );
  });

  test('createBotsBridge drives full mobile workflow through dshBots.rpc tunnel', async () => {
    const dispatched = [];
    const fetchImpl = async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      dispatched.push({ method, params });
      const fixtures = {
        'bots.list': { bots: [{ id: 'cap', name: '船长', status: 'ready', needsYouCount: 1, role: '总管' }] },
        'bots.items.owner.list': {
          items: [
            { uid: 'it-1', ownerBotId: 'cap', title: '确认发布 v0.4', status: 'needs_you', summary: '等待拍板' },
            { uid: 'it-2', ownerBotId: 'cap', title: '夜间回归测试', status: 'done', summary: '全部通过' },
          ],
        },
        'bots.access.list': {
          requests: [{ id: 'acc-1', botId: 'cap', channel: 'feishu', senderName: '产品同学', status: 'pending' }],
        },
        'bots.groups.list': {
          groups: [{ id: 'grp-1', name: '发布战情室', memberBotIds: ['cap', 'qa'], pendingPlans: [{ messageId: 'msg-3', threadId: 'th-a', planRevision: 2, sequence: 12 }] }],
        },
        'bots.budget.usage': { costUsd: 1.25, dailyLimitUsd: 5, isOffPeak: true },
        'bots.budget.get': { botId: 'cap', dailyLimitUsd: 5 },
        'bots.items.owner.show': { item: { uid: 'it-1', ownerBotId: 'cap', title: '确认发布 v0.4' } },
        'bots.decisions.read': { rows: [{ ts: '2026-11-22T10:00:00Z', actor: 'cap', phase: 'verify', decision: 'needs_you' }] },
        'bots.items.owner.comment': { ok: true, saved: true, params },
        'bots.items.owner.status': { ok: true },
        'bots.items.owner.snooze': { ok: true },
        'bots.items.owner.reassign': { ok: true, toBotId: params.toBotId ?? null, assigneeKind: params.assigneeKind },
        'bots.access.decide': { ok: true, decision: params.decision },
        'bots.groups.create': { group: { id: 'grp-new', name: params.name || '新鱼群', botIds: params.botIds } },
        'bots.groups.read': { messages: [{ id: 'msg-3', threadId: 'th-a', senderName: '船长', text: 'Plan 已就绪', planGate: { status: 'awaiting_approval', planRevision: 2 } }] },
        'bots.groups.send': { ok: true },
        'bots.groups.newThread': { group: { id: params.groupId }, thread: { id: 'th-2', title: params.title || null } },
        'bots.groups.rename': { ok: true, name: params.name, threadTitle: params.threadTitle },
        'bots.groups.approvePlan': { message: { id: params.messageId }, status: 'executing' },
      };
      return new Response(JSON.stringify({ ok: true, result: fixtures[method] }));
    };

    const pairedClient = {
      hostRpc: (method, payload) => forwardHostRpc({
        origin: 'http://127.0.0.1:3080',
        method,
        payload,
        fetchImpl,
      }),
    };

    assert.equal(MOBILE_BOTS_RPC_ALLOWLIST.length, REQUIRED_SAFE_METHODS.length);
    assert.equal(normalizeMobileAccessDecision('denied'), 'declined');
    assert.equal(normalizeMobileAccessDecision('approve'), 'granted');
    await assert.rejects(() => callBotsRpc(pairedClient, 'bots.delete', { botId: 'cap' }), /不支持此大肥鱼操作/);
    await assert.rejects(() => callBotsRpc(pairedClient, 'bots.soul.write', { botId: 'cap' }), /不支持此大肥鱼操作/);

    const bridge = createBotsBridge(pairedClient);
    const overview = await bridge.loadOverview();
    assert.equal(overview.bots.length, 1);
    assert.equal(overview.digest.needsYou.count, 2);
    assert.equal(overview.digest.progress.doneCount, 1);
    assert.equal(overview.digest.fleet.pendingPlanCount, 1);
    assert.equal(overview.digest.fleet.costUsd, 1.25);

    const detail = await bridge.loadItemDetail('it-1');
    assert.equal(detail.decisions.length, 1);

    await bridge.replyItem('it-1', '同意发布');
    await bridge.updateItemStatus('it-1', 'done', '已确认');
    await bridge.snoozeItem('it-1', 1_900_000_000_000);
    const deniedRes = await bridge.decideAccess('acc-1', 'denied');
    assert.equal(deniedRes.decision, 'declined');
    const msgs = await bridge.loadGroupMessages('grp-1');
    assert.equal(msgs.messages.length, 1);
    await bridge.sendGroupMessage('grp-1', '开始执行');
    const planRes = await bridge.approveGroupPlan('grp-1', msgs.messages[0]);
    assert.equal(planRes.message.id, 'msg-3');
    assert.deepEqual(dispatched.find(c => c.method === 'bots.groups.approvePlan').params, {
      groupId: 'grp-1', messageId: 'msg-3', threadId: 'th-a', planRevision: 2,
    });
    await assert.rejects(() => bridge.approveGroupPlan('grp-1', { id: 'plan-9' }), /待批准/);
    assert.equal(dispatched.filter(c => c.method === 'bots.groups.approvePlan').length, 1);
    assert.deepEqual(dispatched.find(c => c.method === 'bots.decisions.read').params, { botId: 'cap', itemUid: 'it-1' });
    assert.equal(dispatched.find(c => c.method === 'bots.budget.usage').params.botId, 'cap');
    const budget = await bridge.getBudget('cap');
    assert.equal(budget.dailyLimitUsd, 5);
    assert.ok(dispatched.some((call) => call.method === 'bots.access.decide' && call.params.decision === 'declined'));

    // New P1-7 RPC methods: reassign, structured answer, group create/newThread/rename
    const answerRes = await bridge.answerItem('it-1', {
      text: '批准上线',
      questionEventId: 'e12',
      decisions: [{ picks: [0] }],
      requestId: 'ask:it-1:e12:0:0',
    });
    assert.equal(answerRes.saved, true);
    assert.equal(answerRes.params.answers, 'e12');

    const reassignOwner = await bridge.reassignItem('it-1', { assigneeKind: 'owner' });
    assert.equal(reassignOwner.assigneeKind, 'owner');
    assert.equal(reassignOwner.toBotId, null);

    const createdGroup = await bridge.createGroup({ name: '研发鱼群', botIds: ['cap', 'qa'] });
    assert.equal(createdGroup.group.id, 'grp-new');

    const threadRes = await bridge.createGroupThread('grp-1', { title: '发布验收' });
    assert.equal(threadRes.thread.id, 'th-2');

    await bridge.loadGroupMessages('grp-1', { threadId: 'th-2' });
    await bridge.sendGroupMessage('grp-1', '开始线程检查', { threadId: 'th-2' });
    const renamed = await bridge.renameGroup({ groupId: 'grp-1', threadId: 'th-2', threadTitle: '最终验收' });
    assert.equal(renamed.threadTitle, '最终验收');

    assert.ok(dispatched.some((c) => c.method === 'bots.items.owner.reassign' && c.params.assigneeKind === 'owner'));
    assert.ok(dispatched.some((c) => c.method === 'bots.groups.create' && c.params.name === '研发鱼群'));
    assert.ok(dispatched.some((c) => c.method === 'bots.groups.newThread' && c.params.title === '发布验收'));
    assert.ok(dispatched.some((c) => c.method === 'bots.groups.rename' && c.params.threadTitle === '最终验收'));
    assert.ok(dispatched.some((c) => c.method === 'bots.groups.send' && c.params.threadId === 'th-2'));
  });

  test('owner snapshot keeps pending reviews, snoozes and the original choice index across pages', async () => {
    const answer = { uid: 'q', ownerBotId: 'captain', questionEvent: 19, status: 'needs_you', question: { data: { ask: {
      questions: [{ prompt: '保存在哪里？', options: [{ label: '本机' }, { label: '云端', detail: '可跨设备' }], recommended: 1 }],
    } } } };
    const review = { uid: 'paper', ownerBotId: 'captain', status: 'review', activeReview: { reviewUid: 'r2', kind: 'report', summary: '结论' } };
    const calls = [];
    const bridge = createBotsBridge({ hostRpc: async (_, { method, params }) => {
      calls.push({ method, params });
      const value = {
        'bots.list': { bots: [{ id: 'captain' }, { id: 'other' }] },
        'bots.items.owner.list': { items: [answer, review, { ...answer, uid: 'later', isSnoozed: true }],
          counts: { done: 119, working: 2, waiting: 3 }, pending: { needs_you: 12, review: 9 }, nextCursor: { uid: 'later' } },
        'bots.budget.usage': { botId: params.botId, today: { costUsd: 0, costKnown: params.botId === 'other' }, budget: { dailyLimitUsd: 10 } },
      }[method];
      return { ok: true, value };
    } });
    const snapshot = await bridge.loadOverview('other');
    assert.equal(snapshot.digest.needsYou.count, 21);
    assert.equal(snapshot.digest.progress.doneCount, 119);
    assert.deepEqual(snapshot.digest.needsYou.items.map(i => i.uid), ['q', 'paper']);
    assert.equal(snapshot.digest.fleet.costUsd, 0);
    assert.equal(snapshot.digest.fleet.dailyLimitUsd, 10);
    assert.equal(calls.find(c => c.method === 'bots.budget.usage').params.botId, 'other');
    assert.equal(calls.find(c => c.method === 'bots.items.owner.list').params.attentionFirst, true);
    const [item, submitted] = snapshot.items;
    assert.equal(item.questions[0].options[1].recommended, true);
    assert.equal(buildQuickAnswerPayload(item, { 0: [1] }).requestId, 'ask:q:19:0:1');
    assert.equal(submitted.activeReview.summary, '结论');
    await bridge.reviewItem(submitted, 'accept');
    assert.deepEqual(calls.at(-1), { method: 'bots.items.owner.review', params: { uid: 'paper', reviewUid: 'r2', action: 'accept' } });
    assert.equal((await bridge.loadOverview('captain')).digest.fleet.costUsd, null);
  });

  test('grouped choices preserve desktop order, one line per question, and the event-scoped key', () => {
    const questions = [
      { prompt: '### **范围**\n补充：选择多个目录', multi: true, recommended: 1, options: [{ label: '代码' }, { label: '文档' }] },
      { prompt: '2. [时间](https://example.org)', options: [{ label: '现在' }, { label: '稍后' }] },
    ];
    const [item] = normalizeBotItems([{ uid: 'u1', questionEvent: 21, question: { eventId: 'e21', data: { ask: { questions } } } }]);
    const answer = buildQuickAnswerPayload(item, { 0: [1, 0], 1: [1] });
    assert.equal(answer.text, '范围 → 代码、文档\n时间 → 稍后');
    assert.equal(answer.requestId, 'ask:u1:e21:0:0,1|1:1');
    assert.deepEqual(answer.decisions, [{ picks: [0, 1] }, { picks: [1] }]);
  });

  test('failed budget and decision reads stay distinct from measured zero and an empty trail', async () => {
    const bridge = createBotsBridge({ hostRpc: async (_, { method }) => {
      if (method === 'bots.list') return { ok: true, value: [{ id: 'cap' }] };
      if (method === 'bots.items.owner.list') return { ok: true, value: { items: [] } };
      if (method === 'bots.items.detail') return { ok: true, value: { item: { uid: 'q', ownerBotId: 'cap' } } };
      return { ok: false, error: { message: '暂时离线' } };
    } });
    const snapshot = await bridge.loadOverview();
    assert.equal(snapshot.digest.fleet.costUsd, null);
    assert.match(snapshot.budgetError, /暂时离线/);
    await assert.rejects(() => bridge.loadItemDetail('q'), /暂时离线/);
  });

  test('pending plan opens its exact message, refuses a stale revision and refreshes a consumed approval on failure', async () => {
    const prevDoc = globalThis.document;
    globalThis.document = createMockDocument();
    try {
      const plan = { threadId: 'index', messageId: 'm4', sequence: 4, planRevision: 2 };
      const gate = { status: 'awaiting_approval', planRevision: 3 };
      const group = { id: 'g', name: '文档组', pendingPlans: [plan], threads: [{ id: 'index', title: '索引' }] };
      const calls = [];
      const client = { hostRpc: async (_, { method, params }) => {
        calls.push({ method, params });
        if (method === 'bots.groups.approvePlan') {
          gate.status = 'failed';
          group.pendingPlans = [];
          return { ok: false, error: { message: '执行失败，请查看状态。' } };
        }
        const value = {
          'bots.list': { bots: [{ id: 'b', name: '大副' }] },
          'bots.items.owner.list': { items: [] },
          'bots.groups.list': { groups: [group] },
          'bots.groups.messages': { messages: [{ id: 'm4', threadId: 'index', author: { kind: 'owner' }, authorName: '小鱼',
            text: '索引待补齐', planGate: { ...gate } }] },
        }[method];
        return { ok: true, value };
      } };
      const state = { botsOpen: true, chisacode: { client } };
      const view = ensureBotsState(state);
      Object.assign(view, await createBotsBridge(client).loadOverview(), { tab: 'groups' });
      const phone = globalThis.document.createElement('div');
      const render = () => renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
      render();
      const overlay = getBotsOverlayElement(phone);
      const open = async () => {
        overlay.querySelector('[data-open-plan="m4"]').click();
        await new Promise(resolve => setImmediate(resolve));
      };
      await open();
      assert.match(overlay.textContent, /已变更/);
      assert.equal(overlay.querySelector('[data-approve-message="m4"]'), null);
      assert.deepEqual(calls.at(-1).params, { groupId: 'g', threadId: 'index', beforeSequence: 5, limit: 1 });
      stepBackBotsView(state);
      gate.planRevision = 2;
      render();
      await open();
      assert.match(overlay.textContent, /小鱼索引待补齐/);
      assert.doesNotMatch(overlay.textContent, /\[object Object\]/);
      overlay.querySelector('[data-approve-message="m4"]').click();
      await new Promise(resolve => setImmediate(resolve));
      assert.match(overlay.textContent, /协调计划 · 执行失败/);
      assert.equal(overlay.querySelector('[data-approve-message="m4"]'), null);
      assert.equal(view.digest.fleet.pendingPlanCount, 0);
      assert.deepEqual(calls.filter(c => c.method === 'bots.groups.approvePlan').map(c => c.params),
        [{ groupId: 'g', threadId: 'index', messageId: 'm4', planRevision: 2 }]);
    } finally {
      globalThis.document = prevDoc;
    }
  });

  test('changing paired client clears the timer, selections and drafts from the previous host', () => {
    const state = { chisacode: { client: {} } };
    const previous = ensureBotsState(state);
    previous.pendingUndo = { itemUid: 'old' };
    previous.replyDrafts['uid:e1'] = '本机';
    previous.selectedGroupId = 'old-group';
    state.chisacode.client = {};
    const next = ensureBotsState(state);
    assert.equal(previous.pendingUndo, null);
    assert.deepEqual(next.replyDrafts, {});
    assert.equal(next.selectedGroupId, '');
  });

  test('hot switching Space invalidates undo, drafts and in-flight follow-up reads on the same client', async () => {
    const requests = [];
    const cloud = { accountKey: 'lab', spaceId: 'A', role: 'owner', client: {
      async hostRpc(_, { method }) {
        requests.push(method);
        if (method === 'bots.list') return { ok: true, value: { bots: [{ id: 'bot', name: '甲' }] } };
        return { ok: true, value: { items: [] } };
      },
    } };
    const state = { cloud, botsOpen: true };
    const view = ensureBotsState(state);
    view.pendingUndo = { itemUid: 'old' };
    view.replyDrafts.task = '不能带到另一个空间';
    view.closedThreadKeys.push('shared:key');
    const loading = refreshBotsOverview({ phone: null, state, onBack() {} });
    cloud.spaceId = 'B';
    const next = ensureBotsState(state);
    await loading;
    assert.notEqual(next, view);
    assert.equal(view.pendingUndo, null);
    assert.equal(requests.includes('bots.budget.usage'), false);
    assert.deepEqual(next.replyDrafts, {});
    assert.deepEqual(next.bots, []);
    assert.deepEqual(next.closedThreadKeys, []);
    assert.notEqual(next.storageKey, view.storageKey);
    cloud.role = 'viewer';
    requests.length = 0;
    await refreshBotsOverview({ phone: null, state, onBack() {} });
    assert.deepEqual(requests, []);
  });

  test('an unregistered cloud Bots route shows connection guidance instead of task controls', async () => {
    const prevDoc = globalThis.document;
    globalThis.document = createMockDocument();
    try {
      const phone = document.createElement('div');
      const state = { botsOpen: true, cloud: { spaceId: 'A', client: {
        async hostRpc() { return { ok: false, error: 'Upstream Harness RPC dshBots/rpc failed (404)' }; },
      } } };
      let opened = 0;
      await refreshBotsOverview({ phone, state, onBack() {}, onConnections() { opened += 1; } });
      assert.match(phone.textContent, /当前工作区未提供大肥鱼服务/);
      const button = phone.querySelector('.surface-content').querySelector('.ghost-btn');
      assert.equal(button.textContent, '打开连接详情');
      button.click();
      assert.equal(opened, 1);
      assert.doesNotMatch(phone.textContent, /404|战报|群聊列表/);
    } finally {
      globalThis.document = prevDoc;
    }
  });

  test('bots-view state helpers, back stack stepping, and DOM overlay rendering work without raw HTML', () => {
    const prevDoc = globalThis.document;
    globalThis.document = createMockDocument();
    try {
      const state = { botsOpen: true, chisacode: null };
      const view = ensureBotsState(state);
      view.bots = normalizeBotsList([{ id: 'b1', name: '大副', status: 'ready', needsYouCount: 1 }]);
      view.items = normalizeBotItems([{ uid: 'u1', ownerBotId: 'b1', title: '确认方案', status: 'needs_you' }]);
      view.access = normalizeAccessRequests([{ id: 'a1', channel: 'telegram', senderName: 'Bob', status: 'pending' }]);
      view.groups = normalizeBotGroups([{ id: 'g1', name: '舰桥', memberBotIds: ['b1'], awaitingApproval: true, pendingPlanId: 'p1' }]);
      view.digest = buildBotsDigest(view);

      // The paired actor and timestamps are rendered for the person reading this decision.
      view.tab = 'needs_you';
      view.selectedItemUid = 'u1';
      view.itemDetail = { item: view.items[0] };
      view.itemDecisions = [{ phase: 'execute', decision: 'needs_you', actor: 'bot:b1', notes: '请确认', evidence: '草稿', ts: '2026-01-16T14:09:00Z' }];
      const detailPhone = globalThis.document.createElement('div');
      renderBotsOverlay({ phone: detailPhone, state, visible: true, onBack: () => {} });
      assert.match(detailPhone.textContent, /执行 · 待确认大副 · 请确认.*草稿/s);
      assert.doesNotMatch(detailPhone.textContent, /bot:b1/);

      // Step back pops sub-views before closing overlay
      assert.equal(hasBotsSubView(state), true);
      assert.equal(stepBackBotsView(state), true);
      assert.equal(state.botsOpen, true);
      assert.equal(hasBotsSubView(state), false);
      assert.equal(stepBackBotsView(state), false);
      assert.equal(state.botsOpen, false);

      // Drawer entry mounts once and reflects pending count
      const drawer = globalThis.document.createElement('aside');
      const nav = globalThis.document.createElement('nav');
      nav.setAttribute('class', 'drawer-nav');
      drawer.append(nav);
      let opened = 0;
      syncBotsDrawerEntry({ drawer, state, onOpen: () => { opened += 1; } });
      syncBotsDrawerEntry({ drawer, state, onOpen: () => { opened += 1; } });
      assert.equal(nav.children.length, 1);
      assert.match(nav.children[0].textContent, /大肥鱼/);
      assert.match(nav.children[0].textContent, /2/);
      nav.children[0].click();
      assert.equal(opened, 1);

      // Render overlay across all 4 tabs cleanly
      const phone = globalThis.document.createElement('div');
      state.botsOpen = true;
      for (const tab of ['digest', 'needs_you', 'access', 'groups']) {
        view.tab = tab;
        renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
        const overlay = getBotsOverlayElement(phone);
        assert.ok(overlay);
        assert.equal(overlay.classList.contains('hidden'), false);
      }
      renderBotsOverlay({ phone, state, visible: false, onBack: () => {} });
      assert.equal(getBotsOverlayElement(phone).classList.contains('hidden'), true);
    } finally {
      globalThis.document = prevDoc;
    }
  });

  test('Needs You inline quick-answer chips (5s undo toast + immediate submit), quick reassign, and Group thread/create/rename/hide flows', async () => {
    const prevDoc = globalThis.document;
    globalThis.document = createMockDocument();
    const rpcCalls = [];
    const setMockInput = (el, value) => {
      el.value = value;
      for (const fn of el.listeners.get('input') || []) fn();
    };
    try {
      const fakeClient = {
        hostRpc: async (_method, payload) => {
          rpcCalls.push(payload);
          const method = payload.method;
          if (method === 'bots.list') {
            return {
              ok: true,
              value: {
                bots: [
                  { id: 'b1', name: '船长', status: 'ready', needsYouCount: 1 },
                  { id: 'b2', name: '大副', status: 'ready', needsYouCount: 0 },
                ],
              },
            };
          }
          if (method === 'bots.items.owner.list') {
            return {
              ok: true,
              value: {
                items: [{
                  uid: 'u-ask',
                  ownerBotId: 'b1',
                  title: '是否合并 PR',
                  status: 'needs_you',
                  questionEventId: 'e9',
                  ask: {
                    questions: [{
                      prompt: '选择发布策略',
                      recommended: 0,
                      options: [
                        { label: '立即合并' },
                        { label: '等待夜间回归' },
                      ],
                    }],
                  },
                }],
              },
            };
          }
          if (method === 'bots.groups.list') {
            return {
              ok: true,
              value: {
                groups: [{
                  id: 'g1',
                  name: '发布室',
                  botIds: ['b1', 'b2'],
                  threads: [
                    { id: '', title: null },
                    { id: 'th-1', title: '灰度验证' },
                  ],
                }],
              },
            };
          }
          if (method === 'bots.groups.newThread') {
            return { ok: true, value: { thread: { id: 'th-new', title: payload.params.title } } };
          }
          if (method === 'bots.groups.messages') {
            return { ok: true, value: { messages: [{ senderName: '船长', text: '收到', durationMs: 2_000 }] } };
          }
          return { ok: true, value: { ok: true } };
        },
      };

      const state = { botsOpen: true, chisacode: { client: fakeClient } };
      const view = ensureBotsState(state);
      view.bots = normalizeBotsList([{ id: 'b1', name: '船长', status: 'ready' }, { id: 'b2', name: '大副', status: 'ready' }]);
      view.items = normalizeBotItems([{
        uid: 'u-ask',
        ownerBotId: 'b1',
        title: '是否合并 PR',
        status: 'needs_you',
        questionEventId: 'e9',
        ask: {
          questions: [{
            prompt: '选择发布策略',
            recommended: 0,
            options: [{ label: '立即合并' }, { label: '等待夜间回归' }],
          }],
        },
      }]);
      assert.equal(normalizeItemQuestions(view.items[0]).length, 0);
      assert.equal(view.items[0].questions[0].options[0].recommended, true);
      assert.equal(buildQuickAnswerPayload(view.items[0], { 0: [0] }).text, '立即合并');

      view.groups = normalizeBotGroups([{
        id: 'g1',
        name: '发布室',
        botIds: ['b1', 'b2'],
        threads: [{ id: '', title: null }, { id: 'th-1', title: '灰度验证' }],
      }]);
      view.digest = buildBotsDigest(view);

      const phone = globalThis.document.createElement('div');
      view.tab = 'needs_you';
      renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
      const overlay = getBotsOverlayElement(phone);

      // 1. Click quick option -> opens 5s undo countdown toast; clicking 撤销 cancels without RPC
      overlay.querySelector('[data-quick-option="u-ask:0:0"]').click();
      assert.ok(overlay.querySelector('[data-bots-undo-toast="true"]'));
      assert.equal(view.pendingUndo.remainingSec, 5);
      overlay.querySelector('[data-undo-cancel="true"]').click();
      assert.equal(view.pendingUndo, null);
      assert.equal(rpcCalls.some((c) => c.method === 'bots.items.ownerComment'), false);

      // 2. Click quick option again and click 立即提交 -> invokes bots.items.ownerComment
      overlay.querySelector('[data-quick-option="u-ask:0:1"]').click();
      overlay.querySelector('[data-undo-submit="true"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(rpcCalls.some((c) => (
        c.method === 'bots.items.ownerComment'
        && c.params.uid === 'u-ask'
        && c.params.text === '等待夜间回归'
        && c.params.answers === 'e9'
      )));

      // 3. Reassign picker -> click 转派 -> click 大副 (b2) -> invokes bots.items.ownerReassign
      overlay.querySelector('[data-reassign-toggle="u-ask"]').click();
      assert.ok(overlay.querySelector('[data-reassign-panel="u-ask"]'));
      overlay.querySelector('[data-reassign-target="u-ask:b2"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(rpcCalls.some((c) => (
        c.method === 'bots.items.ownerReassign'
        && c.params.uid === 'u-ask'
        && c.params.toBotId === 'b2'
        && c.params.assigneeKind === 'bot'
      )));

      // 4. Groups tab: create group form
      view.tab = 'groups';
      renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
      overlay.querySelector('[data-new-group-toggle="true"]').click();
      assert.ok(overlay.querySelector('[data-create-group-form="true"]'));
      setMockInput(overlay.querySelector('[data-create-group-name="true"]'), '值班小队');
      overlay.querySelector('[data-create-group-bot="b1"]').click();
      overlay.querySelector('[data-create-group-bot="b2"]').click();
      overlay.querySelector('[data-create-group-submit="true"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(rpcCalls.some((c) => (
        c.method === 'bots.groups.create'
        && c.params.name === '值班小队'
        && c.params.botIds.length === 2
      )));

      // 5. Enter group -> switch thread -> new thread -> rename -> hide & reopen thread
      view.selectedGroupId = 'g1';
      renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
      overlay.querySelector('[data-thread-chip="th-1"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(view.selectedThreadId, 'th-1');

      setMockInput(overlay.querySelector('[data-new-thread-input="true"]'), '热修追踪');
      overlay.querySelector('[data-new-thread-submit="true"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(rpcCalls.some((c) => c.method === 'bots.groups.newThread' && c.params.title === '热修追踪'));

      overlay.querySelector('[data-rename-room-btn="true"]').click();
      setMockInput(overlay.querySelector('[data-rename-input="true"]'), '发布总控室');
      overlay.querySelector('[data-rename-submit="true"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(rpcCalls.some((c) => c.method === 'bots.groups.rename' && c.params.name === '发布总控室'));

      view.selectedThreadId = 'th-1';
      renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
      overlay.querySelector('[data-hide-thread-btn="true"]').click();
      assert.equal(overlay.querySelector('[data-thread-chip="th-1"]'), null);
      overlay.querySelector('[data-toggle-closed-threads="true"]').click();
      overlay.querySelector('[data-reopen-thread="th-1"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(overlay.querySelector('[data-thread-chip="th-1"]'));
    } finally {
      globalThis.document = prevDoc;
    }
  });

  test('cloud mode unlocks Whale Bots via dshBotsRpc + dshBots.events and renders restrained source badges', async () => {
    const prevDoc = globalThis.document;
    globalThis.document = createMockDocument();
    const mchMac = 'mch_0123456789abcdef0123456789abcdef';
    try {
      const phone = document.createElement('div');
      /** @type {Array<{ method: string, params: any }>} */
      const rpcCalls = [];
      /** @type {Set<(evt: any) => void>} */
      const botListeners = new Set();
      let unsubscribed = false;

      const cloudClient = {
        async dshBotsRpc(method, params) {
          rpcCalls.push({ method, params });
          if (method === 'bots.list') {
            return {
              ok: true,
              value: {
                bots: [
                  { id: 'sbx-bot', name: '云端助手', hostKind: 'cloud-sandbox', role: '值班' },
                  { id: `peer~${mchMac}~bot-cap`, name: '船长', hostKind: 'device-shared', originMachineId: mchMac, originHostName: 'MacBook Pro', role: '架构' },
                ],
              },
            };
          }
          if (method === 'bots.items.owner.list') return { ok: true, value: { items: [], counts: { done: 0 } } };
          if (method === 'bots.access.list') return { ok: true, value: { requests: [] } };
          if (method === 'bots.groups.list') {
            return {
              ok: true,
              value: {
                groups: [
                  { id: `peer~${mchMac}~grp-1`, name: '跨端战情室', botIds: [`peer~${mchMac}~bot-cap`], hostKind: 'device-shared', originMachineId: mchMac, originHostName: 'MacBook Pro' },
                ],
              },
            };
          }
          if (method === 'bots.budget.usage') return { ok: true, value: { botId: params.botId, today: { costUsd: 0.25 } } };
          return { ok: true, value: {} };
        },
        subscribeBotsEvents(cb) {
          botListeners.add(cb);
          return () => {
            unsubscribed = true;
            botListeners.delete(cb);
          };
        },
      };

      const state = {
        botsOpen: true,
        cloud: {
          client: cloudClient,
          accountKey: 'acct-1',
          spaceId: 'sp-hub',
          role: 'owner',
          devices: [{ deviceId: 'dev-1', machineId: mchMac, name: 'MacBook Pro', platform: 'darwin', online: true, cloudShareEnabled: true }],
        },
      };

      await refreshBotsOverview({ phone, state, onBack: () => {} });
      const overlay = getBotsOverlayElement(phone);
      assert.ok(overlay);
      assert.equal(state.botsView.unavailable, false);
      assert.equal(botListeners.size, 1);
      assert.ok(rpcCalls.some((c) => c.method === 'bots.list'));

      // Digest renders 云端 for cloud-sandbox bot and 云端 · MacBook Pro for device-shared bot.
      const digestText = overlay.textContent;
      assert.match(digestText, /云端助手/);
      assert.match(digestText, /船长/);
      assert.match(digestText, /云端 · MacBook Pro/);

      // Groups tab renders 云端 · MacBook Pro badge on device-shared group.
      state.botsView.tab = 'groups';
      renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
      const groupText = overlay.textContent;
      assert.match(groupText, /跨端战情室/);
      assert.match(groupText, /云端 · MacBook Pro/);

      // Closing overlay cleans up dshBots.events subscription.
      state.botsOpen = false;
      renderBotsOverlay({ phone, state, visible: false, onBack: () => {} });
      assert.equal(unsubscribed, true);
      assert.equal(botListeners.size, 0);
    } finally {
      globalThis.document = prevDoc;
    }
  });
});
