/**
 * Process-level Group Room Bridge for `dsh-im` <-> `dsh-whale`.
 *
 * Allows `dsh-im` channel bridges to forward inbound messages for group-bound
 * routes (`targetKind === 'group'`) to `dsh-whale`'s `groupsService.send` and
 * receive member replies, `@MemberName` handoff dividers, and Coordinator
 * Plan-Gate prompts.
 */

export const BOT_GROUP_BRIDGE_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-group-bridge');
const BOT_GROUP_BRIDGE_LISTENERS_SYMBOL = Symbol.for('whaleisle.dsh-im.bot-group-bridge.listeners');

function getBridgeListeners() {
  let listeners = globalThis[BOT_GROUP_BRIDGE_LISTENERS_SYMBOL];
  if (!(listeners instanceof Set)) {
    listeners = new Set();
    globalThis[BOT_GROUP_BRIDGE_LISTENERS_SYMBOL] = listeners;
  }
  return listeners;
}

function attachBridgeToContext(ctx, bridge) {
  if (!ctx || typeof ctx !== 'object') return;
  try {
    if (typeof ctx.provide === 'function') {
      ctx.provide('botGroupBridge', bridge);
    } else if (typeof ctx.set === 'function') {
      ctx.set('botGroupBridge', bridge);
    } else {
      ctx.botGroupBridge = bridge;
    }
  } catch {
    // Cordis proxy may disallow undeclared properties; global symbol still holds the bridge.
  }
}

export function setActiveBotGroupBridge(bridge) {
  if (bridge) {
    globalThis[BOT_GROUP_BRIDGE_SYMBOL] = bridge;
  } else {
    delete globalThis[BOT_GROUP_BRIDGE_SYMBOL];
  }
  const active = bridge ?? null;
  for (const listener of [...getBridgeListeners()]) {
    if (typeof listener !== 'function') continue;
    try {
      listener(active);
    } catch {
      // Best-effort notification.
    }
  }
  return active;
}

export function getActiveBotGroupBridge(ctx = null) {
  if (ctx && typeof ctx === 'object') {
    try {
      if (typeof ctx.get === 'function') {
        const fromCtx = ctx.get('botGroupBridge');
        if (fromCtx) return fromCtx;
      } else if (ctx.botGroupBridge) {
        return ctx.botGroupBridge;
      }
    } catch {
      // Ignore undeclared Cordis service lookup and fall back to process global.
    }
  }
  return globalThis[BOT_GROUP_BRIDGE_SYMBOL] ?? null;
}

/**
 * Create a process-level `botGroupBridge` facade.
 * @param {any} [ctx]
 * @param {{
 *   handleInboundMessage: (payload: Record<string, any>) => Promise<any>,
 *   rememberPlanGateOrigin?: (key: string, origin: Record<string, any>) => void,
 *   getPlanGateOrigin?: (groupId: string, messageId: string) => Record<string, any> | null,
 * }} handlers
 */
export function createBotGroupBridge(ctx = null, handlers) {
  if (!handlers || typeof handlers.handleInboundMessage !== 'function') {
    throw Object.assign(new Error('botGroupBridge requires a handleInboundMessage function'), {
      code: 'invalid_argument',
    });
  }
  const bridge = Object.freeze({
    handleInboundMessage: (payload) => handlers.handleInboundMessage(payload),
    rememberPlanGateOrigin: (key, origin) => handlers.rememberPlanGateOrigin?.(key, origin),
    getPlanGateOrigin: (groupId, messageId) => handlers.getPlanGateOrigin?.(groupId, messageId) ?? null,
  });
  attachBridgeToContext(ctx, bridge);
  return bridge;
}
