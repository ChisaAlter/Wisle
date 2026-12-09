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
  'bots.soul.write',
  'bots.files.write',
  'bots.tools.add',
  'bots.tools.remove',
  'bots.share.import',
  'bots.connectors.webhooks.create',
  'bots.settings.set',
  'bots.automations.create',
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
        'bots.items.list': {
          items: [
            { uid: 'it-1', ownerBotId: 'cap', title: '确认发布 v0.4', status: 'needs_you', summary: '等待拍板' },
            { uid: 'it-2', ownerBotId: 'cap', title: '夜间回归测试', status: 'done', summary: '全部通过' },
          ],
        },
        'bots.access.list': {
          requests: [{ id: 'acc-1', botId: 'cap', channel: 'feishu', senderName: '产品同学', status: 'pending' }],
        },
        'bots.groups.list': {
          groups: [{ id: 'grp-1', name: '发布战情室', memberBotIds: ['cap', 'qa'], awaitingApproval: true, pendingPlanId: 'plan-9' }],
        },
        'bots.budget.usage': { costUsd: 1.25, dailyLimitUsd: 5, isOffPeak: true },
        'bots.budget.get': { botId: 'cap', dailyLimitUsd: 5 },
        'bots.items.owner.show': { item: { uid: 'it-1', title: '确认发布 v0.4' } },
        'bots.decisions.read': { rows: [{ ts: '2026-11-22T10:00:00Z', actor: 'cap', phase: 'verify', decision: 'needs_you' }] },
        'bots.items.owner.comment': { ok: true, saved: true, params },
        'bots.items.owner.status': { ok: true },
        'bots.items.owner.snooze': { ok: true },
        'bots.items.owner.reassign': { ok: true, toBotId: params.toBotId ?? null, assigneeKind: params.assigneeKind },
        'bots.access.decide': { ok: true, decision: params.decision },
        'bots.groups.create': { group: { id: 'grp-new', name: params.name || '新鱼群', botIds: params.botIds } },
        'bots.groups.read': { messages: [{ senderName: '船长', text: 'Plan 已就绪' }] },
        'bots.groups.send': { ok: true },
        'bots.groups.newThread': { group: { id: params.groupId }, thread: { id: 'th-2', title: params.title || null } },
        'bots.groups.rename': { ok: true, name: params.name, threadTitle: params.threadTitle },
        'bots.groups.approvePlan': { ok: true, planId: params.planId },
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

    assert.equal(MOBILE_BOTS_RPC_ALLOWLIST.length, 20);
    assert.equal(normalizeMobileAccessDecision('denied'), 'declined');
    assert.equal(normalizeMobileAccessDecision('approve'), 'granted');
    await assert.rejects(() => callBotsRpc(pairedClient, 'bots.delete', { botId: 'cap' }), /不允许/);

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
    const planRes = await bridge.approveGroupPlan('grp-1', 'plan-9', true);
    assert.equal(planRes.planId, 'plan-9');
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

      // Step back pops sub-views before closing overlay
      view.selectedItemUid = 'u1';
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
          if (method === 'bots.items.list') {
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
});
