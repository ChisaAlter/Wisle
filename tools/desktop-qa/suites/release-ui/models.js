'use strict';

/** @import { QaWebContents } from '../../core/page-globals' */

/**
 * Open the Settings -> Models custom provider form and switch to the Custom tab when present.
 * @param {QaWebContents} wc
 * @param {{
 *   waitUntil: (probe: () => Promise<any>, timeoutMs: number) => Promise<any>,
 *   pageScript: (wc: QaWebContents, body: string, args?: Record<string, unknown>) => Promise<any>,
 * }} helpers
 * @returns {Promise<{ clickedAdd: any, customMode: any, form: any, detail: string }>}
 */
async function openCustomProviderForm(wc, { waitUntil, pageScript }) {
  const clickedAdd = await waitUntil(() => pageScript(wc, `
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    if (!dialog) return null;
    if (dshField('^提供商 id$|^provider id$', dialog)) return 'already-open';
    const btn = dshFind('add model provider|添加模型提供商', dialog);
    if (!btn || btn.disabled) return null;
    btn.click();
    return 'clicked';
  `), 8_000);
  const customMode = await waitUntil(() => pageScript(wc, String.raw`
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    if (!dialog) return false;
    if (dshField('^提供商 id$|^provider id$', dialog)) return true;
    const tab = Array.from(dialog.querySelectorAll('[role="tab"]'))
      .find((el) => dshShown(el) && /custom(?: model)? api|自定义(?:模型)?\s*api/i.test(dshLabel(el)));
    if (!tab || tab.disabled) return false;
    tab.click();
    return true;
  `), 8_000);
  const form = await waitUntil(() => pageScript(wc, `
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const route = dialog && dshField('^提供商 id$|^provider id$', dialog);
    return route && dshShown(route) ? true : null;
  `), 8_000);
  const detail = form ? '' : JSON.stringify(await pageScript(wc, `
    const dialog = dshDialogNamed('^设置$|^settings$') || dshDialog();
    const btn = dialog && dshFind('add model provider|添加模型提供商', dialog);
    const tabs = dialog ? Array.from(dialog.querySelectorAll('[role="tab"]')).map((el) => dshLabel(el)) : [];
    return { dialog: Boolean(dialog), addDisabled: btn?.disabled ?? null, tabs };
  `));
  return { clickedAdd, customMode, form, detail };
}

/**
 * Select a newly added custom model (such as `grok-4.6`) via the real composer model
 * picker so `session.selectModel` persists both session state and `agent-default-model`.
 * @param {QaWebContents} wc
 * @param {{
 *   dismiss: () => Promise<void>,
 *   waitUntil: (probe: () => Promise<any>, timeoutMs: number) => Promise<any>,
 *   pageScript: (wc: QaWebContents, body: string, args?: Record<string, unknown>) => Promise<any>,
 *   openComposerModelMenu: (wc: QaWebContents) => Promise<boolean>,
 *   closeComposerModelMenu: (wc: QaWebContents, pressEscape?: Function) => Promise<void>,
 *   pressEscape?: Function,
 * }} helpers
 * @param {string} [modelId]
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
async function selectCustomModelInComposer(wc, helpers, modelId = 'grok-4.6') {
  await helpers.dismiss();
  const ready = await helpers.waitUntil(() => helpers.pageScript(wc, 'return dshComposerReady();'), 5_000);
  if (!ready) return { ok: false, detail: 'composer not ready before selecting custom model' };
  if (!await helpers.openComposerModelMenu(wc)) {
    return { ok: false, detail: 'composer model menu did not open' };
  }
  try {
    const modelPaneReady = await helpers.waitUntil(() => helpers.pageScript(wc, `
      const menu = document.querySelector('[data-model-menu]') || document;
      const radios = Array.from(menu.querySelectorAll('[role="menuitemradio"]')).filter(dshShown);
      if (radios.length > 0) return 'model-pane';
      const row = Array.from(menu.querySelectorAll('[role="menuitem"]'))
        .find((el) => dshShown(el) && /^(?:模型|model)/i.test(dshLabel(el).trim()));
      if (!row || row.disabled) return null;
      row.click();
      return 'drilled';
    `), 5_000);
    if (!modelPaneReady) return { ok: false, detail: 'model pane or submenu entry missing in composer picker' };
    const picked = await helpers.waitUntil(() => helpers.pageScript(wc, `
      const menu = document.querySelector('[data-model-menu]') || document;
      const wanted = String(args.modelId || '');
      const items = Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="menuitem"]')).filter(dshShown);
      const hit = items.find((el) => Boolean(el.querySelector('[data-model-id="' + wanted + '"]'))
        || dshLabel(el).toLowerCase().includes(wanted.toLowerCase()));
      if (!hit || hit.disabled) return null;
      hit.click();
      return dshLabel(hit).slice(0, 120);
    `, { modelId }), 8_000);
    if (!picked) return { ok: false, detail: `custom model ${modelId} not listed in composer picker` };
    const settled = await helpers.waitUntil(() => helpers.pageScript(wc, `
      const trigger = composerModelTrigger();
      const label = trigger ? (trigger.getAttribute('aria-label') || dshLabel(trigger)) : '';
      return label.toLowerCase().includes(String(args.modelId || '').toLowerCase()) ? label.slice(0, 120) : null;
    `, { modelId }), 8_000);
    return settled
      ? { ok: true, detail: String(settled) }
      : { ok: false, detail: `composer model trigger did not settle on ${modelId}` };
  } finally {
    await helpers.closeComposerModelMenu(wc, helpers.pressEscape);
  }
}

module.exports = { openCustomProviderForm, selectCustomModelInComposer };
