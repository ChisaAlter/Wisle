import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { installOutboundArtifactTool } from '../../src/channels/shared/semantic/artifact.mjs';
import { setImHostLanguage } from '../../src/channels/shared/i18n.mjs';
import {
  isSingleOwnerChannel,
  sharedSingleOwnerGate,
} from '../../src/channels/shared/single-owner-gate.mjs';
import {
  createBotOutboundBridge,
  getActiveBotOutboundBridge,
  setActiveBotOutboundBridge,
} from '../../src/channels/shared/bot-outbound-bridge.mjs';
import { installSingleOwnerRpc } from './channels/shared/single-owner-rpc.mjs';
import { resolveRpcAuthority } from './rpc-authority.mjs';

export const name = 'dsh-im-host';
export const inject = [
  'connection',
  'credentials',
  'webServer',
  'typertGateway',
];

const CHANNEL_SPECS = Object.freeze([
  Object.freeze({
    id: 'feishu',
    internalKey: 'applyFeishu',
    rpcChannel: '/feishu',
    load: () => import('./channels/feishu/index.mjs'),
    hasConfiguredEntries: (doc) => (
      (Array.isArray(doc?.bots) && doc.bots.length > 0)
      || (typeof doc?.appId === 'string' && doc.appId.trim().length > 0)
    ),
  }),
  Object.freeze({
    id: 'weixin',
    internalKey: 'applyWeixin',
    rpcChannel: '/weixin',
    load: () => import('./channels/weixin/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.accounts) && doc.accounts.length > 0,
  }),
  Object.freeze({
    id: 'dingtalk',
    internalKey: 'applyDingtalk',
    rpcChannel: '/dingtalk',
    load: () => import('./channels/dingtalk/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.bots) && doc.bots.length > 0,
  }),
  Object.freeze({
    id: 'wecom',
    internalKey: 'applyWecom',
    rpcChannel: '/wecom',
    load: () => import('./channels/wecom/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.bots) && doc.bots.length > 0,
  }),
  Object.freeze({
    id: 'qq',
    internalKey: 'applyQq',
    rpcChannel: '/qq',
    load: () => import('./channels/qq/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.bots) && doc.bots.length > 0,
  }),
  Object.freeze({
    id: 'slack',
    internalKey: 'applySlack',
    rpcChannel: '/slack',
    load: () => import('./channels/slack/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.bots) && doc.bots.length > 0,
  }),
  Object.freeze({
    id: 'telegram',
    internalKey: 'applyTelegram',
    rpcChannel: '/telegram',
    load: () => import('./channels/telegram/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.bots) && doc.bots.length > 0,
  }),
  Object.freeze({
    id: 'discord',
    internalKey: 'applyDiscord',
    rpcChannel: '/discord',
    load: () => import('./channels/discord/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.bots) && doc.bots.length > 0,
  }),
  Object.freeze({
    id: 'whatsapp',
    internalKey: 'applyWhatsapp',
    rpcChannel: '/whatsapp',
    load: () => import('./channels/whatsapp/index.mjs'),
    hasConfiguredEntries: (doc) => Array.isArray(doc?.bots) && doc.bots.length > 0,
  }),
  Object.freeze({
    id: 'office',
    internalKey: 'applyOffice',
    rpcChannel: '/office',
    load: () => import('./channels/office/index.mjs'),
    hasConfiguredEntries: (doc) => (
      (typeof doc?.baseUrl === 'string' && doc.baseUrl.trim().length > 0)
      || (typeof doc?.deviceId === 'string' && doc.deviceId.trim().length > 0)
      || doc?.configured === true
    ),
  }),
]);

function channelConfig(config, channelId, singleOwnerGate) {
  const channel = config[channelId] ?? {};
  const withHome = config.dshHome !== undefined && channel.dshHome === undefined
    ? { ...channel, dshHome: config.dshHome }
    : channel;
  const base = config.rpcAuthority === undefined
    ? withHome
    : { ...withHome, rpcAuthority: config.rpcAuthority };
  // AI Office Connector stays independent and is excluded from SingleOwnerAccessGate.
  if (!singleOwnerGate || !isSingleOwnerChannel(channelId) || base.singleOwnerGate !== undefined) {
    return base;
  }
  return { ...base, singleOwnerGate };
}

function channelContext(ctx) {
  // rc.1 makes client-connection's webServer dependency optional so the
  // service can also run in headless profiles. dsh-im's channel RPC helpers
  // still use the scoped owner property when registering routes; expose the
  // active service on the channel scope when the loader supplied it through
  // the unscoped service lookup.
  const webServer = typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined;
  if (webServer === undefined || typeof ctx?.extend !== 'function') {
    return ctx;
  }
  return ctx.extend({ webServer });
}

function resolveChannelConfigPath(channelId, hostConfig, chConfig) {
  const dshHome = resolve(
    chConfig?.dshHome
    ?? hostConfig?.dshHome
    ?? process.env.DSH_HOME
    ?? join(homedir(), '.dsh'),
  );
  const dataDir = resolve(chConfig?.dataDir ?? join(dshHome, 'integrations', `dsh-${channelId}`));
  return resolve(chConfig?.configPath ?? join(dataDir, 'config.json'));
}

async function hasPersistedChannelConfig(spec, hostConfig, chConfig) {
  const filePath = resolveChannelConfigPath(spec.id, hostConfig, chConfig);
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    return true;
  }
  try {
    return spec.hasConfiguredEntries(JSON.parse(raw));
  } catch {
    return true;
  }
}

function hasExplicitChannelController(chConfig) {
  return Boolean(
    chConfig?.controller
    || typeof chConfig?.createController === 'function'
    || typeof chConfig?.createProvisioningManager === 'function',
  );
}

function createDelegatedChannelContext(scopedCtx, rpcChannel, onHandle, trackCleanup) {
  const rawConnection = scopedCtx?.connection;
  const rawRpc = rawConnection?.rpc;
  const overrides = {};
  if (rawRpc && typeof rawRpc.handle === 'function') {
    const proxyRpc = Object.create(rawRpc, {
      handle: {
        configurable: true,
        enumerable: true,
        value(channel, handler, options) {
          if (channel === rpcChannel) {
            return onHandle(handler, options);
          }
          return rawRpc.handle(channel, handler, options);
        },
      },
    });
    overrides.connection = Object.create(rawConnection, {
      rpc: {
        configurable: true,
        enumerable: true,
        value: proxyRpc,
      },
    });
  }
  if (typeof scopedCtx?.effect === 'function') {
    overrides.effect = (callback, label) => scopedCtx.effect(() => {
      const cleanup = callback();
      if (typeof cleanup === 'function') trackCleanup(cleanup);
      return cleanup;
    }, label);
  }
  if (typeof scopedCtx?.extend === 'function') {
    return scopedCtx.extend(overrides);
  }
  const descriptors = {};
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { configurable: true, enumerable: true, value };
  }
  return Object.create(scopedCtx, descriptors);
}

function registerLazyChannelRpc({
  spec,
  scopedCtx,
  chConfig,
  loadApply,
  logger,
  isDisposed,
}) {
  let realHandler = null;
  let activationPromise = null;
  const localCleanups = [];

  const trackCleanup = (fn) => {
    localCleanups.push(fn);
  };

  const runLocalCleanups = async () => {
    const pending = localCleanups.splice(0, localCleanups.length);
    for (const cleanup of pending.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        logger.error?.(`[dsh-im] failed to dispose lazy channel ${spec.id}`, error);
      }
    }
  };

  const ensureActivated = async () => {
    if (realHandler) return realHandler;
    if (isDisposed()) {
      throw new Error(`dsh-im channel ${spec.id} is disposed`);
    }
    if (!activationPromise) {
      activationPromise = (async () => {
        const start = await loadApply();
        const delegatedCtx = createDelegatedChannelContext(
          scopedCtx,
          spec.rpcChannel,
          (handler) => {
            realHandler = handler;
            return () => {
              if (realHandler === handler) realHandler = null;
            };
          },
          trackCleanup,
        );
        await start(delegatedCtx, chConfig);
        if (isDisposed()) {
          realHandler = null;
          await runLocalCleanups();
          throw new Error(`dsh-im channel ${spec.id} was disposed during activation`);
        }
        if (typeof realHandler !== 'function') {
          throw new Error(`dsh-im channel ${spec.id} did not register RPC handler on ${spec.rpcChannel}`);
        }
        return realHandler;
      })().catch((error) => {
        activationPromise = null;
        throw error;
      });
    }
    return activationPromise;
  };

  const proxyHandler = async (endpoint, payload, signal) => {
    if (signal?.aborted) {
      return { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.' } };
    }
    try {
      const handler = await ensureActivated();
      if (signal?.aborted) {
        return { ok: false, error: { code: 'cancelled', message: 'The request was cancelled.' } };
      }
      return await handler(endpoint, payload, signal);
    } catch (error) {
      logger.error?.(`[dsh-im] lazy activation failed for ${spec.id}`, error);
      return {
        ok: false,
        error: {
          code: 'internal',
          message: `Failed to activate ${spec.id} channel.`,
        },
      };
    }
  };

  const disposeProxy = scopedCtx.connection.rpc.handle(
    spec.rpcChannel,
    proxyHandler,
    { authority: resolveRpcAuthority(chConfig.rpcAuthority) },
  );
  if (typeof scopedCtx?.effect === 'function') {
    scopedCtx.effect(() => () => {
      realHandler = null;
      if (typeof disposeProxy === 'function') disposeProxy();
    }, `dsh-im: lazy rpc router for ${spec.id}`);
  }
}

export function createImHostPlugin(internals = {}) {
  return Object.freeze({
    name,
    inject,
    async apply(ctx, config = {}) {
      setImHostLanguage(config.language ?? process.env.DSH_IM_LANGUAGE);
      const scopedCtx = channelContext(ctx);
      if (typeof ctx?.inject === 'function') {
        scopedCtx.inject(['tools', 'systemPrompt'], (artifactCtx) => {
          installOutboundArtifactTool(artifactCtx);
        });
      } else {
        installOutboundArtifactTool(scopedCtx);
      }
      const singleOwnerGate = internals.singleOwnerGate
        ?? config.singleOwnerGate
        ?? await sharedSingleOwnerGate(config.dshHome);
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => installSingleOwnerRpc(scopedCtx, singleOwnerGate, config.rpcAuthority),
          'dsh-im: single-owner access rpc');
      } else {
        installSingleOwnerRpc(scopedCtx, singleOwnerGate, config.rpcAuthority);
      }
      const logger = typeof ctx?.logger === 'function'
        ? ctx.logger(name)
        : (ctx?.logger ?? console);
      const outboundBridge = internals.botOutboundBridge
        ?? config.botOutboundBridge
        ?? createBotOutboundBridge(scopedCtx, { dshHome: config.dshHome, logger });
      setActiveBotOutboundBridge(outboundBridge);
      let disposed = false;
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => () => {
          disposed = true;
          if (getActiveBotOutboundBridge() === outboundBridge) {
            setActiveBotOutboundBridge(null);
          }
        }, 'dsh-im: bot outbound bridge');
      }

      const canRegisterLazyRpc = typeof scopedCtx?.connection?.rpc?.handle === 'function';
      const loadChannelApply = (spec) => async () => {
        if (typeof internals[spec.internalKey] === 'function') {
          return internals[spec.internalKey];
        }
        if (typeof internals.loadChannel === 'function') {
          const loaded = await internals.loadChannel(spec.id);
          return typeof loaded === 'function' ? loaded : loaded?.apply;
        }
        const mod = await spec.load();
        return mod.apply;
      };

      const failures = [];
      let eagerCount = 0;
      for (const spec of CHANNEL_SPECS) {
        const chConfig = channelConfig(config, spec.id, singleOwnerGate);
        const injectedApply = typeof internals[spec.internalKey] === 'function';
        const eager = injectedApply
          || chConfig.eager === true
          || config.eagerChannels === true
          || hasExplicitChannelController(chConfig)
          || !canRegisterLazyRpc
          || await hasPersistedChannelConfig(spec, config, chConfig);

        if (!eager) {
          registerLazyChannelRpc({
            spec,
            scopedCtx,
            chConfig,
            loadApply: loadChannelApply(spec),
            logger,
            isDisposed: () => disposed,
          });
          continue;
        }

        eagerCount += 1;
        try {
          const start = await loadChannelApply(spec)();
          await start(scopedCtx, chConfig);
        } catch (error) {
          failures.push(error);
          logger.error?.(`[dsh-im] failed to activate ${spec.id}; continuing with the remaining channels`, error);
        }
      }
      if (eagerCount > 0 && failures.length === eagerCount) {
        throw new AggregateError(failures, 'dsh-im failed to activate every channel');
      }
    },
  });
}

export async function apply(ctx, config = {}) {
  return createImHostPlugin().apply(ctx, config);
}

export { createBotOutboundBridge, getActiveBotOutboundBridge };
