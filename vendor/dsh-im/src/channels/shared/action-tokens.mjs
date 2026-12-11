/**
 * Short HMAC-signed action token registry and command parser for IM channels
 * that fall back to text commands (DingTalk, WeCom, QQ, Weixin, WhatsApp).
 *
 * Commands supported:
 * - `/approve <code>`
 * - `/reject <code>`
 * - `/snooze <code>`
 * - `/answer <code> <text>`
 */
import crypto from 'node:crypto';

const SHARED_ACTION_TOKENS_SYMBOL = Symbol.for('whaleisle.dsh-im.action-tokens');
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_TOKENS = 2_000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function cleanStr(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function randomShortId(length = 4) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function signId(secret, id, record) {
  const payload = JSON.stringify([
    id,
    record.action ?? '',
    record.channel ?? '',
    record.accountId ?? '',
    record.targetId ?? '',
    record.botId ?? '',
    record.itemUid ?? '',
    record.groupId ?? '',
    record.planMessageId ?? '',
  ]);
  const digest = crypto.createHmac('sha256', secret).update(payload).digest();
  let tag = '';
  for (let i = 0; i < 4; i += 1) {
    tag += CODE_ALPHABET[digest[i] % CODE_ALPHABET.length];
  }
  return tag;
}

/**
 * Parse a text-channel action command:
 * `/approve <code>`, `/reject <code>`, `/snooze <code>`, `/answer <code> <text>`
 *
 * @param {string} rawText
 * @returns {{ verb: 'approve' | 'reject' | 'snooze' | 'answer', code: string, text: string } | null}
 */
export function parseActionCommand(rawText) {
  const trimmed = cleanStr(rawText);
  if (!trimmed.startsWith('/')) return null;

  const answerMatch = /^\/answer\s+([A-Za-z0-9_-]{4,24})(?:\s+([\s\S]+))?$/iu.exec(trimmed);
  if (answerMatch) {
    return {
      verb: 'answer',
      code: answerMatch[1].toUpperCase(),
      text: cleanStr(answerMatch[2]),
    };
  }

  const simpleMatch = /^\/(approve|reject|snooze)\s+([A-Za-z0-9_-]{4,24})$/iu.exec(trimmed);
  if (simpleMatch) {
    return {
      verb: /** @type {'approve' | 'reject' | 'snooze'} */ (simpleMatch[1].toLowerCase()),
      code: simpleMatch[2].toUpperCase(),
      text: '',
    };
  }

  return null;
}

/**
 * Map a command verb to the compatible canonical card actions.
 * @param {'approve' | 'reject' | 'snooze' | 'answer'} verb
 * @returns {string[]}
 */
function compatibleActionsForVerb(verb) {
  switch (verb) {
    case 'approve':
      return ['needs_you_approve', 'plan_gate_approve'];
    case 'reject':
      return ['plan_gate_reject'];
    case 'snooze':
      return ['needs_you_snooze'];
    case 'answer':
      return ['needs_you_answer'];
    default:
      return [];
  }
}

/**
 * Create an in-memory HMAC-signed short action token registry.
 * @param {{ secret?: string, ttlMs?: number, now?: () => number }} [options]
 */
export function createActionTokenRegistry(options = {}) {
  const secret = cleanStr(options.secret) || crypto.randomBytes(32).toString('hex');
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  /** @type {Map<string, any>} */
  const entries = new Map();

  function pruneExpired(now) {
    for (const [code, entry] of entries) {
      if (entry.expiresAt <= now) {
        entries.delete(code);
      }
    }
    while (entries.size > MAX_STORED_TOKENS) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  /**
   * Issue a short signed action token for a specific action & target context.
   * @param {{
   *   action: string,
   *   channel?: string | null,
   *   accountId?: string | null,
   *   targetId?: string | null,
   *   botId?: string | null,
   *   itemUid?: string | null,
   *   groupId?: string | null,
   *   planMessageId?: string | null,
   *   threadId?: string | null,
   *   replyTo?: string | null,
   *   ttlMs?: number,
   * }} record
   * @returns {string}
   */
  function issue(record) {
    const now = nowFn();
    pruneExpired(now);
    const normalized = {
      action: cleanStr(record?.action),
      channel: cleanStr(record?.channel).toLowerCase() || null,
      accountId: cleanStr(record?.accountId) || null,
      targetId: cleanStr(record?.targetId) || null,
      botId: cleanStr(record?.botId) || null,
      itemUid: cleanStr(record?.itemUid) || null,
      groupId: cleanStr(record?.groupId) || null,
      planMessageId: cleanStr(record?.planMessageId) || null,
      threadId: cleanStr(record?.threadId) || '',
      replyTo: cleanStr(record?.replyTo) || null,
    };
    const effectiveTtl = Number.isFinite(record?.ttlMs) && record.ttlMs > 0 ? Number(record.ttlMs) : ttlMs;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = randomShortId(4);
      const tag = signId(secret, id, normalized);
      const code = `${id}${tag}`;
      if (!entries.has(code)) {
        entries.set(code, {
          ...normalized,
          id,
          tag,
          code,
          createdAt: now,
          expiresAt: now + effectiveTtl,
          consumedAt: null,
        });
        return code;
      }
    }
    throw new Error('Failed to allocate unique action token');
  }

  /**
   * Verify and resolve a short signed action token for a given command verb and context.
   * @param {{
   *   code: string,
   *   verb: 'approve' | 'reject' | 'snooze' | 'answer',
   *   channel?: string | null,
   *   accountId?: string | null,
   *   targetId?: string | null,
   *   consume?: boolean,
   * }} params
   */
  function verify({ code, verb, channel = null, accountId = null, targetId = null, consume = true } = {}) {
    const normCode = cleanStr(code).toUpperCase();
    if (!normCode) {
      return { ok: false, code: 'invalid_token', error: '操作码无效或已过期。' };
    }
    const entry = entries.get(normCode);
    if (!entry) {
      return { ok: false, code: 'token_not_found', error: '未找到该操作码，可能已过期或已被使用。' };
    }
    const now = nowFn();
    if (entry.expiresAt <= now) {
      entries.delete(normCode);
      return { ok: false, code: 'token_expired', error: '该操作码已过期，请重新触发确认。' };
    }
    const expectedTag = signId(secret, entry.id, entry);
    const providedBuf = Buffer.from(entry.tag, 'utf8');
    const expectedBuf = Buffer.from(expectedTag, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return { ok: false, code: 'invalid_signature', error: '操作码签名校验失败。' };
    }
    const allowedActions = compatibleActionsForVerb(verb);
    if (!allowedActions.includes(entry.action)) {
      return {
        ok: false,
        code: 'action_mismatch',
        error: `该操作码不支持 /${verb} 命令。`,
      };
    }
    const normChannel = cleanStr(channel).toLowerCase();
    if (entry.channel && normChannel && entry.channel !== normChannel) {
      return { ok: false, code: 'channel_mismatch', error: '该操作码不属于当前 IM 渠道。' };
    }
    const normAccount = cleanStr(accountId);
    if (entry.accountId && normAccount && entry.accountId !== normAccount) {
      return { ok: false, code: 'account_mismatch', error: '该操作码不属于当前机器人账号。' };
    }
    const normTarget = cleanStr(targetId);
    if (entry.targetId && normTarget && entry.targetId !== normTarget) {
      return { ok: false, code: 'target_mismatch', error: '该操作码不属于当前会话。' };
    }
    if (entry.consumedAt !== null) {
      return {
        ok: true,
        duplicate: true,
        record: { ...entry },
      };
    }
    if (consume) {
      entry.consumedAt = now;
    }
    return {
      ok: true,
      duplicate: false,
      record: { ...entry },
    };
  }

  return Object.freeze({
    issue,
    verify,
    size: () => entries.size,
    clear: () => entries.clear(),
  });
}

export function getSharedActionTokenRegistry() {
  let registry = globalThis[SHARED_ACTION_TOKENS_SYMBOL];
  if (!registry) {
    registry = createActionTokenRegistry();
    globalThis[SHARED_ACTION_TOKENS_SYMBOL] = registry;
  }
  return registry;
}
