'use strict';

const { recordDesktopTabsGeometry } = require('../../../../src/main/desktop-tabs-geometry-guard');
const { buildMarketplaceScript } = require('../../../../src/main/marketplace-jump');
const { sleep, waitUntil, pageEval, pageEvalHelpers, pageScript } = require('../../core');
const { openCustomProviderForm, selectCustomModelInComposer } = require('./models');
const { typeIntoAriaField, openComposerModelMenu, closeComposerModelMenu } = require('./workspace');
/** @import { DshHarnessWindow, QaRecorder, ReleaseUiWalkHelpers } from '../../core/page-globals' */

/**
 * Collect DOM diagnostics and record failure when saving a custom provider did not settle.
 * @param {Electron.WebContents} wc
 * @param {{ filled: Record<string, boolean>, modelFilled: boolean, createReady: boolean, createClosed: boolean, saved: { leak?: boolean } | null | false }} state
 * @param {QaRecorder} rec
 */
async function reportCustomProviderFailure(wc, state, rec) {
  const inventory = await pageEvalHelpers(wc, ({ dshDialogNamed, dshDialog, dshCustomProviderCard, dshInputInventory }) => {
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const card = dialog && dshCustomProviderCard(dialog);
    return JSON.stringify(dshInputInventory(card || dialog));
  });
  const providerState = await pageEvalHelpers(wc, ({ dshSavedCustomProvider }) =>
    dshSavedCustomProvider('dshdqa', 'Dshd QA'));
  const providerDiagnostic = JSON.stringify(await pageEvalHelpers(wc, ({ dshModelsDiagnostic }) =>
    dshModelsDiagnostic('dshdqa', 'Dshd QA')));
  const { filled } = state;
  const fillDetail = `route=${filled.route} name=${filled.name} url=${filled.url} key=${filled.key} model=${Boolean(state.modelFilled)} createReady=${Boolean(state.createReady)} closed=${Boolean(state.createClosed)} listed=${Boolean(providerState?.listed)} configured=${Boolean(providerState?.configured)}`;
  rec(
    'models.customForm',
    false,
    state.saved && state.saved.leak
      ? 'key echoed'
      : `provider UI confirmation failed (${fillDetail}) ${providerDiagnostic} ${inventory || ''}`.slice(0, 400),
  );
}

/** @param {Electron.WebContents} wc @param {ReleaseUiWalkHelpers} helpers @param {(section: string) => Promise<unknown>} openSettings @param {() => Promise<void>} dismiss @param {QaRecorder} rec */
async function walkCustomProviderForm(wc, helpers, openSettings, dismiss, rec) {
  const { customMode, form, detail } = await openCustomProviderForm(wc, { waitUntil, pageScript });
  if (!form) {
    rec('models.customForm', false, `custom provider form did not open (mode=${Boolean(customMode)} ${detail})`);
    return;
  }
  const filled = {
    route: await typeIntoAriaField(wc, '^提供商 id$|^provider id$', 'dshdqa'),
    name: await typeIntoAriaField(wc, '^显示名称$|^display name$', 'Dshd QA'),
    url: await typeIntoAriaField(wc, '^api 地址$|^base url$', 'https://ayase.cn/v1'),
    key: await typeIntoAriaField(wc, '^api 密钥$|^api key$', 'sk-dshd-qa-placeholder'),
  };
  await pageEvalHelpers(wc, ({ dshDialogNamed, dshDialog, dshCustomProviderCard, dshFind }) => {
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const card = dialog && dshCustomProviderCard(dialog);
    const btn = card && dshFind('add model|添加模型', card);
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
  const modelField = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshDialog, dshCustomProviderCard, dshField }) => {
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const card = dialog && dshCustomProviderCard(dialog);
    return card && dshField('^模型 ID 1$|^Model ID 1$', card) ? true : null;
  }), 8_000);
  const modelFilled = modelField ? await typeIntoAriaField(wc, '^模型 ID 1$|^Model ID 1$', 'grok-4.6') : false;
  const createReady = Boolean(await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshDialog, dshCustomProviderCard, dshFind }) => {
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const card = dialog && dshCustomProviderCard(dialog);
    const btn = card && dshFind('创建提供商|create provider', card);
    return btn && !btn.disabled ? true : null;
  }), 8_000));
  if (createReady) {
    await pageEvalHelpers(wc, ({ dshDialogNamed, dshDialog, dshCustomProviderCard, dshFind }) => {
      const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
      const card = dialog && dshCustomProviderCard(dialog);
      const btn = card && dshFind('创建提供商|create provider', card);
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    });
  }
  const saveDeadline = Date.now() + 12_000;
  const createClosed = createReady && Boolean(await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshCustomProviderCard }) => {
    const dialog = dshDialogNamed('^设置$|^settings$');
    return dialog && !dshCustomProviderCard(dialog) ? true : null;
  }), Math.max(0, saveDeadline - Date.now())));
  if (createClosed) {
    await dismiss();
    await openSettings('models');
  }
  const saved = createClosed && await waitUntil(() => pageEvalHelpers(wc, ({ dshSavedCustomProvider }) => {
    const state = dshSavedCustomProvider('dshdqa', 'Dshd QA');
    return state?.leak || state?.configured ? state : null;
  }), Math.max(0, saveDeadline - Date.now()));
  if (saved && !saved.leak && saved.listed && saved.configured) {
    const pickedModel = await selectCustomModelInComposer(wc, {
      dismiss, waitUntil, pageScript, openComposerModelMenu, closeComposerModelMenu, pressEscape: helpers.pressEscape,
    });
    rec(
      'models.customForm',
      Boolean(pickedModel?.ok),
      pickedModel?.ok ? 'provider saved without plaintext key' : pickedModel?.detail || 'grok-4.6 composer select failed',
    );
    return;
  }
  await reportCustomProviderFailure(wc, { filled, modelFilled, createReady, createClosed, saved }, rec);
}

/** @param {Electron.WebContents} wc @param {ReleaseUiWalkHelpers} helpers @param {(section: string) => Promise<unknown>} openSettings @param {() => Promise<void>} dismiss @param {QaRecorder} rec */
async function walkModelsSection(wc, helpers, openSettings, dismiss, rec) {
  const modelsOpened = await openSettings('models');
  const models = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshFind, dshHeading }) => {
    const dialog = dshDialogNamed('^设置$|^settings$');
    const nav = document.querySelector('[data-dsh-settings-section="models"]');
    if (!dialog || nav?.getAttribute('aria-current') !== 'true') return null;
    const text = dialog.innerText || '';
    const customAdd = Boolean(dshFind('add provider|添加提供商', dialog));
    if (!customAdd) return null;
    return {
      heading: Boolean(dshHeading('^models$|^模型$', dialog) || /模型|models/i.test(text)),
      customAdd,
      thinking: /supported reasoning levels|支持的推理等级/i.test(text),
    };
  }), 10_000, 200, (state) => state?.heading && state?.customAdd);
  const vision = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialog, dshFind }) => {
    const dialog = dshDialog();
    return Boolean(dialog && dshFind('vision model|识图模型', dialog));
  }), 10_000);
  rec('models.heading', Boolean(modelsOpened && models?.heading), modelsOpened ? '' : 'models section missing');
  rec('models.customAdd', Boolean(models?.customAdd), models?.customAdd ? '' : 'add provider control missing');
  rec('models.visionPicker', Boolean(vision), vision ? '' : 'vision fallback picker missing');
  rec('models.thinking', Boolean(models?.thinking), models?.thinking ? '' : 'thinking intensity editor not shown', true);

  if (models?.customAdd) {
    await walkCustomProviderForm(wc, helpers, openSettings, dismiss, rec);
  } else {
    rec('models.customForm', false, 'custom add missing');
  }
}

/**
 * Check the OAuth entry and external cloud form without contacting a provider.
 * @param {Electron.WebContents} wc
 * @param {(section: string) => Promise<unknown>} openSettings
 * @param {QaRecorder} rec
 */
async function walkCloudAccount(wc, openSettings, rec) {
  const opened = await openSettings('account');
  const probe = (/** @type {'open' | 'external' | 'closed'} */ stage) => pageEvalHelpers(wc, ({ dshShown }, step) => {
    const panel = document.querySelector('[data-dshc-settings="account"]');
    if (!panel || !dshShown(panel.querySelector('h2'))) return false;
    const login = panel.querySelector('button[type="button"][data-dshc-action="oauth-login"]:enabled');
    const toggle = panel.querySelector('button[data-dshc-action="toggle-add-cloud"]:enabled');
    /** @param {Element | null} button @returns {button is HTMLButtonElement} */
    function visibleAction(button) {
      return button instanceof HTMLButtonElement && dshShown(button) && Boolean(button.textContent?.trim());
    }
    if (!visibleAction(login) || !visibleAction(toggle)) return false;
    // Password fallback must only appear after an external server rejects OAuth.
    if (panel.querySelector('input[name="username"], input[type="password"]')) return false;
    const submit = panel.querySelector('button[data-dshc-action="confirm-add-cloud"]');
    const adding = step === 'external';
    if (toggle.getAttribute('aria-expanded') !== String(adding)) return false;
    const layout = adding ? submit?.closest('form') : login.closest('.dshc-settings-card-head');
    if (!(layout instanceof HTMLElement)) return false;
    const { rowGap, columnGap } = getComputedStyle(layout);
    if (!(parseFloat(rowGap) >= 3 && parseFloat(columnGap) >= 3) || layout.scrollWidth > layout.clientWidth + 1) return false;
    /** @param {HTMLElement} form */
    function readyToAdd(form) {
      return submit instanceof HTMLButtonElement && !submit.disabled && dshShown(submit)
        && dshShown(form.querySelector('input[type="url"][name="origin"]:required:enabled'))
        && dshShown(form.querySelector('input[type="checkbox"][name="private"]:not(:checked):enabled'));
    }
    if (adding ? !readyToAdd(layout) : submit) return false;
    if (step !== 'closed') toggle.click();
    return true;
  }, stage);
  const primary = opened && await waitUntil(() => probe('open'), 5_000);
  rec('cloud.signIn', Boolean(primary), primary ? 'OAuth login visible' : 'cloud sign-in controls missing or clipped');
  const external = primary && await waitUntil(() => probe('external'), 3_000);
  const closed = external && await waitUntil(() => probe('closed'), 3_000);
  rec('cloud.external', Boolean(closed), closed ? '' : 'external form, private network default or cancel failed');
}

/** @param {Electron.WebContents} wc @param {(section: string) => Promise<unknown>} openSettings @param {QaRecorder} rec */
async function walkMcpAndSkills(wc, openSettings, rec) {
  const mcpOpened = await openSettings('mcp');
  const mcp = await waitUntil(() => pageEvalHelpers(wc, ({ dshMcpSnapshot }) => {
    const state = dshMcpSnapshot();
    return state.active && state.heading && state.search && state.add ? state : null;
  }), 10_000);
  const mcpDetail = mcp ? '' : JSON.stringify(await pageEvalHelpers(wc, ({ dshMcpSnapshot }) => dshMcpSnapshot()));
  rec('mcp.heading', Boolean(mcpOpened && mcp?.active && mcp?.heading), mcpDetail);
  rec('mcp.search', Boolean(mcp?.active && mcp?.search), mcpDetail);
  rec('mcp.add', Boolean(mcp?.active && mcp?.add), mcpDetail);

  const skillsOpened = await openSettings('skills');
  const skills = await waitUntil(() => pageEvalHelpers(wc, ({ dshSkillsSnapshot }) => {
    const state = dshSkillsSnapshot();
    return state.active && state.heading && state.add ? state : null;
  }), 10_000);
  const skillsDetail = skills ? '' : JSON.stringify(await pageEvalHelpers(wc, ({ dshSkillsSnapshot }) => dshSkillsSnapshot()));
  rec('skills.heading', Boolean(skillsOpened && skills?.active && skills?.heading), skillsDetail);
  rec('skills.add', Boolean(skills?.active && skills?.add), skillsDetail);
}

/** @param {Electron.WebContents} wc @param {() => Promise<void>} dismiss @param {QaRecorder} rec */
async function walkPluginsAndMarket(wc, dismiss, rec) {
  await dismiss();
  const pluginsOpened = await pageEval(wc, () => {
    const b = document.querySelector('[data-dsh-panel="plugins"]');
    return b instanceof HTMLElement ? (b.click(), true) : false;
  });
  const plugins = await waitUntil(() => pageEvalHelpers(wc, ({ dshHeading }) => ({
    nav: document.querySelector('[data-dsh-panel="plugins"]')?.getAttribute('aria-current') === 'page',
    heading: Boolean(dshHeading('^plugins$|^插件$')),
  })), 10_000, 200, (s) => Boolean(s?.nav && s?.heading));
  rec('plugins.heading', Boolean(pluginsOpened && plugins?.heading && plugins?.nav), '');
  await recordDesktopTabsGeometry(pageEval, wc, rec, { expectedMode: 'secondary', stepName: 'frame.desktopTabsGeometry.secondary' });
  await dismiss();

  const marketOpened = await wc.executeJavaScript(buildMarketplaceScript());
  const marketSection = await pageEvalHelpers(wc, ({ dshDialogNamed }) => {
    const nav = document.querySelector('[data-dsh-settings-section="market"]');
    return Boolean(dshDialogNamed('^设置$|^settings$') && nav?.getAttribute('aria-current') === 'true');
  });
  rec('market.section', Boolean(marketOpened && marketSection), 'desktop Settings market');
  // Allow the catalog connection and response body deadlines to expire before checking the offline fallback.
  const discover = await waitUntil(() => pageEval(wc, () => {
    const tab = document.getElementById('market-tab-discover');
    const panel = document.getElementById('market-panel-discover');
    return tab?.getAttribute('aria-selected') === 'true'
      && panel?.querySelector('input[type="search"]')
      && panel?.querySelector('[data-market-count]') ? { ready: true } : null;
  }), 25_000);
  rec('market.discover', Boolean(discover), discover ? '' : 'Settings market catalog or search missing');

  await pageEval(wc, () => document.getElementById('market-tab-installed')?.click());
  const installedInventory = await pageEval(wc, async () => {
    const result = await /** @type {DshHarnessWindow} */ (/** @type {unknown} */ (window)).shell.listInstalledPlugins();
    return { ok: result.ok === true, names: (result.plugins || []).map((plugin) => plugin.name) };
  });
  const installed = installedInventory?.ok && await waitUntil(() => pageEval(wc, (names) => {
    const tab = document.getElementById('market-tab-installed');
    const panel = document.getElementById('market-panel-installed');
    const rows = Array.from(panel?.querySelectorAll('li') || []);
    const contentReady = names.length > 0
      ? rows.length === names.length && names.every((name) => rows.some((row) => (row.textContent || '').includes(name)))
      : /还没有装过社区插件|暂无已安装插件|No community plugins (?:yet|installed)/.test(panel?.textContent || '');
    return tab?.getAttribute('aria-selected') === 'true' && contentReady ? { ready: true } : null;
  }, installedInventory.names), 10_000);
  rec('market.installed', Boolean(installed), installed ? '' : 'Settings market installed inventory failed or does not match its panel');
}

/** @param {Electron.WebContents} wc @param {(section: string) => Promise<unknown>} openSettings @param {() => Promise<void>} dismiss @param {QaRecorder} rec */
async function walkUsageFeaturesInterface(wc, openSettings, dismiss, rec) {
  const usageOpened = await openSettings('usage-stats');
  const usage = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) => {
    const nav = document.querySelector('[data-dsh-settings-section="usage-stats"]');
    return {
      nav: Boolean(dshDialogNamed('^设置$|^settings$') && nav?.getAttribute('aria-current') === 'true'),
    };
  }), 10_000, 200, (state) => state?.nav);
  rec('usage-stats.section', Boolean(usageOpened && usage?.nav), usageOpened ? '' : 'usage-stats section missing');

  await dismiss();
  await sleep(300);

  const featuresOpened = await openSettings('features');
  const botsSetting = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshLabel }) => {
    const dialog = dshDialogNamed('^设置$|^settings$');
    const nav = document.querySelector('[data-dsh-settings-section="features"]');
    const control = dialog && Array.from(dialog.querySelectorAll('[role="switch"]'))
      .find((el) => /^(?:bots|机器人(?:\s*[（(]bots[）)])?)$/i.test(dshLabel(el).trim()));
    return {
      nav: Boolean(dialog && nav?.getAttribute('aria-current') === 'true'),
      switchPresent: Boolean(control),
    };
  }), 10_000, 200, (state) => state?.nav);
  rec(
    'features.botsRemoved',
    Boolean(featuresOpened && botsSetting?.nav && !botsSetting?.switchPresent),
    `nav=${botsSetting?.nav} switch=${botsSetting?.switchPresent}`,
  );

  await dismiss();
  await sleep(300);
  const interfaceOpened = await openSettings('interface');
  const sessionLogSwitchRemoved = await pageEvalHelpers(wc, ({ dshDialog, dshLabel }) => {
    const dialog = dshDialog();
    const control = dialog && Array.from(dialog.querySelectorAll('[role="switch"]'))
      .find((el) => /(会话日志|session log)/i.test(dshLabel(el)));
    return Boolean(dialog && !control);
  });
  rec('interface.sessionLogMenu', Boolean(interfaceOpened && sessionLogSwitchRemoved), `switchRemoved=${sessionLogSwitchRemoved}`);
  await dismiss();
  const botsTab = await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) =>
      dshShown(el) && /(bots|机器人)/i.test(dshLabel(el)));
    return Boolean(tab);
  });
  rec('plugin.botsRemoved', !botsTab, botsTab ? 'Retired Bots tab is still mounted' : 'Bots tab absent');
}

module.exports = {
  walkCloudAccount,
  walkModelsSection,
  walkMcpAndSkills,
  walkPluginsAndMarket,
  walkUsageFeaturesInterface,
};
