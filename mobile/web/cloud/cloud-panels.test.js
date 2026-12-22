import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBillingAccount, normalizeBillingLedgerItems } from './cloud-billing.js';
import {
  buildCloudSummaryLabels,
  formatBillingCents,
  formatBillingSummaryLine,
  openSafeExternalBrowserUrl,
  renderBillingSummarySection,
  renderBundleMigrationSection,
  renderCloudCredentialInputs,
  renderCloudServerSelector,
  renderCloudSpaceSwitcherGroup,
  renderExternalAuthProvidersBlock,
} from './cloud-panels.js';
import { CloudGatewayError } from './cloud-api.js';

function createFakeDom() {
  class FakeNode {
    constructor(tagName) {
      this.tagName = String(tagName || '').toUpperCase();
      this.className = '';
      this.textContent = '';
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.disabled = false;
      this.value = '';
      this.type = '';
      this.href = '';
      this.target = '';
      this.rel = '';
      this.rows = 0;
      this.accept = '';
      this.placeholder = '';
      this.style = {};
    }

    append(...nodes) {
      for (const n of nodes) {
        if (n !== null && n !== undefined) this.children.push(n);
      }
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatchEvent(type) {
      for (const fn of this.listeners.get(type) || []) fn();
    }

    click() {
      this.dispatchEvent('click');
    }
  }

  return {
    createElement(tag) {
      return new FakeNode(tag);
    },
    createTextNode(text) {
      return { textContent: String(text), children: [] };
    },
  };
}

function findNodes(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) findNodes(child, predicate, out);
  }
  return out;
}

function makeFakeUi() {
  return {
    sectionNode(title, desc, ...children) {
      const n = globalThis.document.createElement('section');
      if (title) {
        const h = globalThis.document.createElement('h3');
        h.textContent = title;
        n.append(h);
      }
      if (desc) {
        const d = globalThis.document.createElement('p');
        d.textContent = desc;
        n.append(d);
      }
      n.append(...children);
      return n;
    },
    groupNode(...rows) {
      const g = globalThis.document.createElement('div');
      g.className = 'group';
      g.append(...rows);
      return g;
    },
    hairRow(label, _hint, control) {
      const r = globalThis.document.createElement('div');
      r.className = 'row';
      const l = globalThis.document.createElement('span');
      l.textContent = label;
      r.append(l, control);
      return r;
    },
    valueNode(text) {
      const v = globalThis.document.createElement('span');
      v.textContent = text;
      return v;
    },
    descNode(text, cls = 'row-desc') {
      const p = globalThis.document.createElement('p');
      p.className = cls;
      p.textContent = text;
      return p;
    },
    ghostButton(label, onClick) {
      const b = globalThis.document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    },
    primaryButton(label, onClick) {
      const b = globalThis.document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    },
  };
}

test('an omitted balance or quota is neither zero nor an unlimited grant', () => {
  const omitted = normalizeBillingAccount({ balanceCents: null });
  assert.equal(formatBillingCents(omitted.balanceCents), '暂不可用');
  assert.equal(omitted.quotaLimitCents, undefined);
  assert.equal(omitted.usedThisPeriodCents, null);
  assert.equal(omitted.status, '');
  const zero = normalizeBillingAccount({ balanceCents: 0, quotaLimitCents: null });
  assert.equal(formatBillingCents(zero.balanceCents), '$0.00');
  assert.equal(zero.quotaLimitCents, null);
  assert.equal(normalizeBillingLedgerItems([{}], 'USD')[0].amountCents, null);
});

test('formatBillingCents and formatBillingSummaryLine format currency and quota status', () => {
  assert.equal(formatBillingCents(1250, 'USD'), '$12.50');
  assert.equal(formatBillingCents(990, 'CNY'), '¥9.90');
  const line = formatBillingSummaryLine({
    accountId: 'acct',
    ownerUserId: 'usr',
    balanceCents: 200,
    currency: 'USD',
    quotaLimitCents: 5000,
    usedThisPeriodCents: 5000,
    status: 'quota_exceeded',
    periodStartMs: null,
    updatedAtMs: null,
    account: /** @type {any} */ ({}),
    items: [],
    total: 0,
    limit: 10,
    offset: 0,
  });
  assert.equal(line, '余额 $2.00 · 本期已用 $50.00 / 配额 $50.00 · 配额已超限');
});

test('openSafeExternalBrowserUrl validates http/https and opens with noopener', () => {
  const prevOpen = globalThis.open;
  const calls = [];
  globalThis.open = (url, target, features) => {
    calls.push({ url, target, features });
    return {};
  };
  try {
    const res = openSafeExternalBrowserUrl('https://accounts.example.com/oauth?state=1');
    assert.equal(res.ok, true);
    assert.equal(res.opened, true);
    assert.deepEqual(calls, [{ url: 'https://accounts.example.com/oauth?state=1', target: '_blank', features: 'noopener,noreferrer' }]);
    assert.throws(() => openSafeExternalBrowserUrl('file:///etc/passwd'), CloudGatewayError);
  } finally {
    globalThis.open = prevOpen;
  }
});

test('cloud-panels renders OAuth providers, billing ledger, and bundle migration actions safely', () => {
  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ (createFakeDom());
  try {
    let picked = null;
    const oauthEl = renderExternalAuthProvidersBlock({
      providers: [{ id: 'github', name: 'GitHub', kind: 'oauth2', startUrl: '/api/v1/auth/external/github/start' }],
      pendingUrl: 'https://github.com/login/oauth/authorize?state=1',
      onStartProvider: (p) => { picked = p.id; },
    });
    const buttons = findNodes(oauthEl, (n) => n.tagName === 'BUTTON');
    assert.equal(buttons.length, 1);
    buttons[0].click();
    assert.equal(picked, 'github');
    const links = findNodes(oauthEl, (n) => n.tagName === 'A');
    assert.equal(links[0].rel, 'noopener noreferrer');

    const loadingOauth = renderExternalAuthProvidersBlock({
      providers: [],
      loading: true,
      error: '授权服务暂不可用',
      onStartProvider: () => {},
    });
    const statusNotes = findNodes(loadingOauth, (n) => n.className === 'cloud-info');
    assert.equal(statusNotes.length, 1);
    assert.equal(statusNotes[0].attributes.get('role'), 'status');
    const errNotes = findNodes(loadingOauth, (n) => n.className === 'cloud-error');
    assert.equal(errNotes.length, 1);
    assert.equal(errNotes[0].attributes.get('role'), 'alert');

    const ui = makeFakeUi();
    const options = globalThis.document.createElement('div');
    let refreshed = 0;
    renderBillingSummarySection({
      options,
      ui,
      billing: {
        accountId: 'a1',
        ownerUserId: 'u1',
        balanceCents: 1500,
        currency: 'USD',
        quotaLimitCents: 3000,
        usedThisPeriodCents: 500,
        status: 'active',
        periodStartMs: null,
        updatedAtMs: null,
        account: /** @type {any} */ ({}),
        items: [{ id: 'l1', kind: 'usage', amountCents: -250, balanceAfterCents: 1500, currency: 'USD', description: '推理消耗', spaceId: 'spc_1', createdAtMs: 1 }],
        total: 1,
        limit: 10,
        offset: 0,
      },
      onRefresh: () => { refreshed += 1; },
    });
    assert.equal(options.children.length, 1);
    const allBtns = findNodes(options, (n) => n.tagName === 'BUTTON');
    allBtns[0].click();
    assert.equal(refreshed, 1);

    let exportedClicks = 0;
    let importedClicks = 0;
    renderBundleMigrationSection({
      options,
      ui,
      sessionId: 'sess_1',
      spaceId: 'spc_1',
      importText: '{"manifest":{},"eventsGzipBase64":"abc"}',
      onExport: () => { exportedClicks += 1; },
      onDownloadBundle: () => {},
      onImportTextChange: () => {},
      onImportSubmit: () => { importedClicks += 1; },
    });
    const bundleBtns = findNodes(options.children[1], (n) => n.tagName === 'BUTTON');
    bundleBtns[0].click();
    bundleBtns[1].click();
    assert.equal(exportedClicks, 1);
    assert.equal(importedClicks, 1);

    const labels = buildCloudSummaryLabels(
      { spaceId: 'spc_2', role: 'admin', spaces: [{ id: 'spc_1', name: 'Personal', kind: 'personal', role: 'owner', ownerUserId: '', blockServerFallback: false }, { id: 'spc_2', name: 'Team', kind: 'team', role: 'admin', ownerUserId: '', blockServerFallback: false }] },
      { serverOrigin: 'https://cloud.wisle.ai', serverMode: 'official', serverDisplayName: 'Wisle Cloud', serverId: 's', accessToken: 't', refreshToken: '', expiresAtMs: null, activeSpaceId: 'spc_2', user: { id: 'u', username: 'alice', email: '', displayName: 'Alice', authProvider: '' }, spaces: [] },
    );
    assert.equal(labels.userLabel, 'Alice');
    assert.equal(labels.statusLabel, '管理员 · 运行环境状态未知');
    assert.equal(buildCloudSummaryLabels({ role: 'owner', runtimeState: 'stopped' }, null).statusLabel, '所有者 · 运行环境已停止');
    let switched = '';
    const switcher = renderCloudSpaceSwitcherGroup({ spaces: labels.spaces, activeSpaceId: 'spc_2', onSwitchSpace: (id) => { switched = id; } });
    assert.ok(switcher);
    findNodes(switcher, (n) => n.tagName === 'BUTTON')[0].click();
    assert.equal(switched, 'spc_1');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('cloud-panels formats subscription line, renders redeem and machine spec controls, and enforces Free/member gates', () => {
  const proBilling = {
    accountId: 'a1',
    ownerUserId: 'u1',
    balanceCents: 990,
    currency: 'USD',
    quotaLimitCents: null,
    usedThisPeriodCents: 0,
    status: 'active',
    periodStartMs: null,
    updatedAtMs: null,
    subscription: {
      subscriptionId: 'sub_pro',
      ownerUserId: 'u1',
      planId: 'pro',
      planName: 'Pro',
      status: 'active',
      billingCycle: 'monthly',
      source: 'redemption_code',
      includedComputeMinutes: 18000,
      usedComputeMinutes: 0,
      remainingComputeMinutes: 18000,
      currentPeriodStartMs: 1_700_000_000_000,
      currentPeriodEndMs: 1_702_592_000_000,
      activeSandboxes: 1,
      maxConcurrentSandboxes: 1,
      allowedMachineSizes: ['s_1c2g', 'm_2c4g'],
      defaultMachineSize: 's_1c2g',
      sandboxDiskGb: 20,
      bundleStorageGb: 5,
      allowCloudSandbox: true,
      allowHandoff: true,
      allowBundleSync: true,
      maxSyncedCredentials: 100,
      enforcementEnabled: true,
    },
    account: /** @type {any} */ ({}),
    items: [],
    total: 0,
    limit: 10,
    offset: 0,
  };

  const proLine = formatBillingSummaryLine(proBilling);
  assert.match(proLine, /Pro/);
  assert.match(proLine, /18000 分钟/);
  assert.match(proLine, /1C\/2G 300 小时/);
  assert.match(proLine, /2C\/4G 150 小时/);
  assert.match(proLine, /并发 1\/1/);

  const freeBilling = {
    ...proBilling,
    subscription: {
      ...proBilling.subscription,
      planId: 'free',
      planName: 'Free',
      includedComputeMinutes: 0,
      remainingComputeMinutes: 0,
      currentPeriodEndMs: null,
      activeSandboxes: 0,
      maxConcurrentSandboxes: 0,
      allowedMachineSizes: [],
      defaultMachineSize: null,
      allowCloudSandbox: false,
      enforcementEnabled: true,
    },
  };
  const freeLine = formatBillingSummaryLine(freeBilling);
  assert.match(freeLine, /免费版/);
  assert.match(freeLine, /0 分钟/);

  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ (createFakeDom());
  try {
    const ui = makeFakeUi();
    const proOpts = globalThis.document.createElement('div');
    let typedCode = '';
    let redeemSubmitted = 0;
    let selectedSpec = '';
    renderBillingSummarySection({
      options: proOpts,
      ui,
      billing: proBilling,
      activeSpace: { id: 'spc_1', name: 'Personal', kind: 'personal', role: 'owner', ownerUserId: 'u1', blockServerFallback: false, sandboxMachineSize: 's_1c2g' },
      redeemCode: '',
      onRedeemCodeInput: (v) => { typedCode = v; },
      onRedeemSubmit: () => { redeemSubmitted += 1; },
      onMachineSizeChange: (v) => { selectedSpec = v; },
      onRefresh: () => {},
    });

    const proInputs = findNodes(proOpts, (n) => n.tagName === 'INPUT');
    const proBtns = findNodes(proOpts, (n) => n.tagName === 'BUTTON');
    const proSelects = findNodes(proOpts, (n) => n.tagName === 'SELECT');
    assert.equal(proInputs.length, 1);
    assert.equal(proSelects.length, 1);
    assert.equal(proSelects[0].disabled, false);
    assert.equal(proSelects[0].value, 's_1c2g');

    // Redeem button starts disabled when code is empty, then enables on input
    const redeemBtn = proBtns.find((b) => b.textContent === '兑换激活');
    assert.ok(redeemBtn);
    assert.equal(redeemBtn.disabled, true);
    proInputs[0].value = 'WISLE-MAX-30D';
    proInputs[0].dispatchEvent('input');
    assert.equal(typedCode, 'WISLE-MAX-30D');
    assert.equal(redeemBtn.disabled, false);
    redeemBtn.click();
    assert.equal(redeemSubmitted, 1);

    proSelects[0].value = 'm_2c4g';
    proSelects[0].dispatchEvent('change');
    assert.equal(selectedSpec, 'm_2c4g');

    // Enforced Free disables machine spec selector
    const freeOpts = globalThis.document.createElement('div');
    renderBillingSummarySection({
      options: freeOpts,
      ui,
      billing: freeBilling,
      activeSpace: { id: 'spc_1', name: 'Personal', kind: 'personal', role: 'owner', ownerUserId: 'u1', blockServerFallback: false, sandboxMachineSize: 's_1c2g' },
      onRefresh: () => {},
    });
    const freeSelect = findNodes(freeOpts, (n) => n.tagName === 'SELECT')[0];
    assert.equal(freeSelect.disabled, true);

    // Non-admin/owner member disables machine spec selector even on Pro
    const memberOpts = globalThis.document.createElement('div');
    renderBillingSummarySection({
      options: memberOpts,
      ui,
      billing: proBilling,
      activeSpace: { id: 'spc_team', name: 'Team', kind: 'team', role: 'member', ownerUserId: 'u2', blockServerFallback: false, sandboxMachineSize: 'm_2c4g' },
      onRefresh: () => {},
    });
    const memberSelect = findNodes(memberOpts, (n) => n.tagName === 'SELECT')[0];
    assert.equal(memberSelect.disabled, true);

    // Explicit sandboxConfigAllowed overrides role fallback
    const blockedAdminOpts = globalThis.document.createElement('div');
    renderBillingSummarySection({
      options: blockedAdminOpts,
      ui,
      billing: proBilling,
      activeSpace: {
        id: 'spc_blocked',
        name: 'Blocked',
        kind: 'team',
        role: 'admin',
        ownerUserId: 'u2',
        blockServerFallback: false,
        sandboxMachineSize: 's_1c2g',
        sandboxConfigAllowed: false,
      },
      onRefresh: () => {},
    });
    assert.equal(findNodes(blockedAdminOpts, (n) => n.tagName === 'SELECT')[0].disabled, true);

    const allowedMemberOpts = globalThis.document.createElement('div');
    renderBillingSummarySection({
      options: allowedMemberOpts,
      ui,
      billing: proBilling,
      activeSpace: {
        id: 'spc_allowed',
        name: 'Allowed',
        kind: 'team',
        role: 'member',
        ownerUserId: 'u2',
        blockServerFallback: false,
        sandboxMachineSize: 's_1c2g',
        sandboxConfigAllowed: true,
      },
      onRefresh: () => {},
    });
    assert.equal(findNodes(allowedMemberOpts, (n) => n.tagName === 'SELECT')[0].disabled, false);

    // Non-owned shared space shows personal-account redeem hint when currentUserId differs
    const sharedAdminOpts = globalThis.document.createElement('div');
    renderBillingSummarySection({
      options: sharedAdminOpts,
      ui,
      billing: proBilling,
      activeSpace: {
        id: 'spc_shared',
        name: 'Shared Team',
        kind: 'team',
        role: 'admin',
        ownerUserId: 'u2',
        blockServerFallback: false,
        sandboxMachineSize: 's_1c2g',
        sandboxConfigAllowed: true,
      },
      currentUserId: 'u1',
      onRefresh: () => {},
    });
    const sharedDescs = findNodes(sharedAdminOpts, (n) => (n.textContent || '').includes('兑换码将激活到个人账号'));
    assert.equal(sharedDescs.length, 1);

    const ownedOpts = globalThis.document.createElement('div');
    renderBillingSummarySection({
      options: ownedOpts,
      ui,
      billing: proBilling,
      activeSpace: {
        id: 'spc_mine',
        name: 'Mine',
        kind: 'personal',
        role: 'owner',
        ownerUserId: 'u1',
        blockServerFallback: false,
        sandboxMachineSize: 's_1c2g',
      },
      currentUserId: 'u1',
      onRefresh: () => {},
    });
    assert.equal(findNodes(ownedOpts, (n) => (n.textContent || '').includes('兑换码将激活到个人账号')).length, 0);

    // Plain-language copy guard: no raw protocol jargon in rendered billing or bundle sections
    const plainOpts = globalThis.document.createElement('div');
    renderBillingSummarySection({ options: plainOpts, ui, billing: proBilling, onRefresh: () => {} });
    renderBundleMigrationSection({
      options: plainOpts,
      ui,
      sessionId: 'sess_plain',
      spaceId: 'spc_plain',
      importText: '',
      onExport: () => {},
      onDownloadBundle: () => {},
      onImportTextChange: () => {},
      onImportSubmit: () => {},
    });
    const renderedCopy = findNodes(plainOpts, () => true)
      .flatMap((n) => [n.textContent, n.placeholder, n.attributes.get('aria-label')])
      .filter(Boolean)
      .join(' ');
    assert.doesNotMatch(renderedCopy, /\b(JWT|STUN|TURN|ICE|WebRTC|dshd|OIDC|HTTP 402|Portable Session Bundle|SQLite)\b/i);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('cloud login server URL and credential inputs expose accessible aria-label names', () => {
  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ (createFakeDom());
  try {
    const serverForm = globalThis.document.createElement('div');
    renderCloudServerSelector({
      formWrap: serverForm,
      serverKind: 'self-hosted',
      officialUrl: 'https://cloud.wisle.ai',
      serverUrl: '',
      probeNote: '',
      probing: false,
      busy: false,
      onServerKindChange: () => {},
      onServerUrlInput: () => {},
      onProbe: () => {},
    });
    const urlInputs = findNodes(serverForm, (n) => n.tagName === 'INPUT');
    assert.equal(urlInputs.length, 1);
    assert.equal(urlInputs[0].attributes.get('aria-label'), '自建服务器地址');

    const passForm = globalThis.document.createElement('div');
    renderCloudCredentialInputs({
      formWrap: passForm,
      authKind: 'password',
      usernameOrEmail: '',
      password: '',
      token: '',
      busy: false,
      onAuthKindChange: () => {},
      onUsernameInput: () => {},
      onPasswordInput: () => {},
      onTokenInput: () => {},
    });
    const passInputs = findNodes(passForm, (n) => n.tagName === 'INPUT');
    assert.equal(passInputs.length, 2);
    assert.equal(passInputs[0].attributes.get('aria-label'), '用户名或邮箱');
    assert.equal(passInputs[1].attributes.get('aria-label'), '密码');

    const tokenForm = globalThis.document.createElement('div');
    renderCloudCredentialInputs({
      formWrap: tokenForm,
      authKind: 'token',
      usernameOrEmail: '',
      password: '',
      token: '',
      busy: false,
      onAuthKindChange: () => {},
      onUsernameInput: () => {},
      onPasswordInput: () => {},
      onTokenInput: () => {},
    });
    const tokenInputs = findNodes(tokenForm, (n) => n.tagName === 'INPUT');
    assert.equal(tokenInputs.length, 1);
    assert.equal(tokenInputs[0].attributes.get('aria-label'), 'Wisle 登录凭据');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('renderBillingSummarySection in Free Beta mode hides wallet/redeem and shows 2C/2G 600m quota', () => {
  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ (createFakeDom());
  try {
    const ui = makeFakeUi();
    const opts = globalThis.document.createElement('div');
    const betaBilling = normalizeBillingAccount({
      accountId: 'acct_beta',
      ownerUserId: 'u_beta',
      balanceCents: 0,
      currency: 'USD',
      usedThisPeriodCents: 0,
      quotaLimitCents: null,
      status: 'active',
      subscription: {
        subscriptionId: 'sub_beta',
        ownerUserId: 'u_beta',
        planId: 'free',
        planName: 'Free Beta',
        status: 'active',
        billingCycle: 'monthly',
        source: 'default',
        includedComputeMinutes: 600,
        usedComputeMinutes: 0,
        remainingComputeMinutes: 600,
        currentPeriodStartMs: 1_750_000_000_000,
        currentPeriodEndMs: 1_752_592_000_000,
        activeSandboxes: 0,
        maxConcurrentSandboxes: 1,
        allowedMachineSizes: ['s_2c2g'],
        defaultMachineSize: 's_2c2g',
        sandboxDiskGb: 10,
        bundleStorageGb: 2,
        allowCloudSandbox: true,
        allowHandoff: true,
        allowBundleSync: true,
        maxSyncedCredentials: 50,
        enforcementEnabled: true,
        paidBillingEnabled: false,
      },
    });
    const billingSummary = {
      account: betaBilling,
      items: [{ id: 'led_1', kind: 'topup', amountCents: 500, balanceAfterCents: 500, currency: 'USD', description: 'hidden', spaceId: null, createdAtMs: 1 }],
      total: 1,
      limit: 10,
      offset: 0,
      balanceCents: 0,
      currency: 'USD',
      quotaLimitCents: null,
      usedThisPeriodCents: 0,
      status: 'active',
      periodStartMs: null,
      updatedAtMs: null,
      subscription: betaBilling.subscription,
    };
    const betaLine = formatBillingSummaryLine(billingSummary);
    assert.match(betaLine, /免费公测版/);
    assert.match(betaLine, /剩余 600 分钟（2C\/2G 10 小时）/);
    assert.doesNotMatch(betaLine, /余额/);

    renderBillingSummarySection({
      options: opts,
      ui,
      billing: billingSummary,
      paidBilling: false,
      activeSpace: {
        id: 'spc_beta',
        name: 'Beta Space',
        kind: 'personal',
        role: 'owner',
        ownerUserId: 'u_beta',
        blockServerFallback: false,
        sandboxMachineSize: 's_2c2g',
      },
      currentUserId: 'u_beta',
      onRefresh: () => {},
    });
    const text = findNodes(opts, () => true).map((n) => n.textContent).filter(Boolean).join('\n');
    assert.match(text, /免费公测版/);
    assert.match(text, /600 \/ 600 分钟（2C\/2G 10 小时）/);
    assert.match(text, /下次重置/);
    assert.doesNotMatch(text, /可用余额/);
    assert.doesNotMatch(text, /近期账单明细/);
    assert.equal(findNodes(opts, (n) => n.tagName === 'INPUT').length, 0);
  } finally {
    globalThis.document = prevDoc;
  }
});
