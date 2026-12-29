/**
 * Safe desktop bridge methods (`recordSkillDraft`, `voiceState`, `voiceToggle`)
 * for the Bots runtime, extracted from runtime.js to keep files within the
 * structure budget. Gracefully degrades to `capture_unavailable` /
 * `voice_unavailable` in headless or hardware-absent environments.
 */
/**
 * Create safe desktop bridge methods (`recordSkillDraft`, `voiceState`, `voiceToggle`)
 * that gracefully degrade to `capture_unavailable` / `voice_unavailable` in headless
 * or hardware-absent environments.
 * @param {{ ctx?: any, options?: any }} params
 */
const SKILL_RECORDER_SYMBOL = Symbol.for('whaleisle.desktop.skill-recorder');
const PET_VOICE_BRIDGE_SYMBOL = Symbol.for('whaleisle.desktop.pet-voice');

/**
 * @param {{ ctx?: any, options?: any }} params
 */
export function createDesktopCapabilityBridges({ ctx = null, options = {} }) {
  async function recordSkillDraft(params = {}) {
    const provider = options.recordSkillDraft ?? ctx?.get?.('desktopSkillRecorder') ?? (/** @type {Record<symbol, any>} */ (globalThis))[SKILL_RECORDER_SYMBOL] ?? null;
    const fn = typeof provider === 'function' ? provider : (typeof provider?.recordSkillDraft === 'function' ? provider.recordSkillDraft.bind(provider) : null);
    if (!fn) return { ok: false, reason: 'capture_unavailable', message: 'Desktop screen capture is unavailable in this environment.' };
    try {
      const res = await fn(params ?? {});
      return res && typeof res === 'object' ? res : { ok: false, reason: 'capture_unavailable', message: 'Empty skill recording draft response.' };
    } catch (error) {
      const err = /** @type {any} */ (error);
      return { ok: false, reason: String(err?.code || 'capture_unavailable'), message: String(err?.message ?? err) };
    }
  }

  const resolveVoiceBridge = () => options.voiceBridge ?? ctx?.get?.('petVoiceBridge') ?? (/** @type {Record<symbol, any>} */ (globalThis))[PET_VOICE_BRIDGE_SYMBOL] ?? null;
  const voiceUnavailable = (message = 'Desktop pet voice is unavailable in this environment.') => ({
    ok: false, available: false, enabled: false, state: 'unavailable', reason: 'voice_unavailable', message,
  });

  async function voiceState() {
    const bridge = resolveVoiceBridge();
    const fn = typeof bridge?.getVoiceState === 'function' ? bridge.getVoiceState.bind(bridge) : (typeof bridge?.getState === 'function' ? bridge.getState.bind(bridge) : null);
    if (!fn) return voiceUnavailable();
    try {
      const raw = await fn();
      if (!raw || typeof raw !== 'object') return voiceUnavailable();
      const available = raw.available !== false && raw.reason !== 'voice_unavailable';
      return { ok: available, available, enabled: Boolean(raw.enabled), state: available ? (raw.state ?? 'idle') : 'unavailable', ...(!available ? { reason: raw.reason ?? 'voice_unavailable' } : {}), ...raw };
    } catch (error) {
      return voiceUnavailable(String(/** @type {any} */ (error)?.message ?? error));
    }
  }

  /** @param {boolean} enabled */
  async function voiceToggle(enabled) {
    const bridge = resolveVoiceBridge();
    const fn = typeof bridge?.toggleVoice === 'function' ? bridge.toggleVoice.bind(bridge) : (typeof bridge?.toggle === 'function' ? bridge.toggle.bind(bridge) : null);
    if (!fn) return voiceUnavailable();
    try {
      const raw = await fn(Boolean(enabled));
      if (!raw || typeof raw !== 'object') return voiceUnavailable();
      if (raw.ok === false || raw.reason === 'voice_unavailable' || raw.available === false) {
        return { ...voiceUnavailable(raw.message), ...raw, ok: false, available: false, reason: raw.reason ?? 'voice_unavailable' };
      }
      return { ok: true, available: true, enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : Boolean(enabled), state: raw.state ?? (enabled ? 'listening' : 'idle'), ...raw };
    } catch (error) {
      return voiceUnavailable(String(/** @type {any} */ (error)?.message ?? error));
    }
  }

  return { recordSkillDraft, voiceState, voiceToggle };
}

