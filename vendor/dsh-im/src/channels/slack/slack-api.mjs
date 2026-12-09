import { fetchFileStream } from '../shared/file-download.mjs';
import { fetchImageBuffer, ImagePromptError } from '../shared/image-prompt.mjs';
import { t } from '../shared/i18n.mjs';

const DEFAULT_BASE_URL = 'https://slack.com/api/';
const SLACK_FILE_HOST = 'files.slack.com';
const LEGACY_SLACK_FILE_HOST = 'slack.com';
const SLACK_FILE_PATH_PREFIX = '/files-pri/';
const SLACK_FILE_HOSTS = Object.freeze([SLACK_FILE_HOST]);
const SLACK_UPLOAD_PATH_PREFIX = '/upload/';
const DEFAULT_FILE_UPLOAD_TIMEOUT_MS = 120_000;

export const SLACK_BLOCK_KIT_LIMITS = Object.freeze({
  maxBlocks: 50,
  maxHeaderLength: 150,
  maxSectionTextLength: 3_000,
  maxFields: 10,
  maxFieldTextLength: 2_000,
  maxActions: 25,
  maxButtonTextLength: 75,
  maxActionIdLength: 255,
  maxActionValueLength: 2_000,
  maxContextElements: 10,
  maxContextTextLength: 2_000,
  maxUrlLength: 3_000,
  maxAltTextLength: 2_000,
});

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function abortReason(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError');
}

function positiveTimeout(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`);
  return value;
}

function preserveProviderMetadata(target, source) {
  if (source?.providerCode !== undefined) target.providerCode = source.providerCode;
  if (Number.isInteger(source?.status)) target.status = source.status;
  return target;
}

function slackArtifactPreparationError(cause) {
  let code = 'artifact-provider-failed';
  let message = 'Slack file upload preparation failed';
  if (cause?.code === 'slack-file_upload_size_restricted') {
    code = 'artifact-too-large';
    message = 'Slack rejected the result file because it is too large';
  } else if (cause?.code === 'slack-missing-scope') {
    code = 'artifact-permission-required';
    message = 'Slack file delivery requires the files:write scope';
  } else if (cause?.code?.startsWith?.('slack-')) {
    code = 'artifact-provider-rejected';
    message = 'Slack rejected file upload preparation';
  }
  const error = new Error(message, { cause });
  error.code = code;
  return preserveProviderMetadata(error, cause);
}

function uncertainSlackDelivery(cause) {
  const error = new Error('Slack file completion result is uncertain', { cause });
  error.code = 'artifact-delivery-uncertain';
  return preserveProviderMetadata(error, cause);
}

function isRedirectStatus(status) {
  return Number.isInteger(status) && status >= 300 && status < 400;
}

async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Preserve the download failure when response cleanup also fails.
  }
}

function secureSlackFileUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error('Image download URL must use HTTPS');
  if (url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('Image download URL is not hosted by the messaging platform');
  }
  if (url.hostname === LEGACY_SLACK_FILE_HOST && url.pathname.startsWith(SLACK_FILE_PATH_PREFIX)) {
    url.hostname = SLACK_FILE_HOST;
  }
  if (url.hostname !== SLACK_FILE_HOST || !url.pathname.startsWith(SLACK_FILE_PATH_PREFIX)) {
    throw new Error('Image download URL is not hosted by the messaging platform');
  }
  url.hash = '';
  return url;
}

function secureSlackUploadUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password
    || (url.port && url.port !== '443') || url.hostname !== SLACK_FILE_HOST
    || !url.pathname.startsWith(SLACK_UPLOAD_PATH_PREFIX)) {
    throw new Error('Slack returned an unsafe file upload URL');
  }
  url.hash = '';
  return url;
}

function redirectUrl(response, source) {
  const location = response?.headers?.get?.('location');
  if (!location) return null;
  try {
    return new URL(location, source);
  } catch {
    return null;
  }
}

function responseOAuthScopes(response) {
  const raw = response?.headers?.get?.('x-oauth-scopes');
  if (raw === null || raw === undefined) return null;
  return new Set(raw.split(',').map((scope) => scope.trim()).filter(Boolean));
}

function isSlackWorkspaceRedirect(target) {
  return target?.protocol === 'https:'
    && !target.username
    && !target.password
    && (!target.port || target.port === '443')
    && target.hostname.endsWith('.slack.com')
    && target.hostname !== SLACK_FILE_HOST
    && target.pathname === '/'
    && target.searchParams.has('redir');
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    timer?.unref?.();
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

function slackId(value, name) {
  const result = cleanString(value);
  if (!result || !/^[A-Z][A-Z0-9]{4,30}$/i.test(result)) {
    throw new TypeError(`Invalid Slack ${name}`);
  }
  return result;
}

function requiredString(value, name) {
  const result = cleanString(value);
  if (!result) throw new TypeError(`Slack ${name} is required`);
  return result;
}

function sanitizeSlackMentions(value) {
  return String(value ?? '')
    .replace(/<@([A-Z0-9]+)>/gi, '@$1')
    .replace(/<!(channel|here|everyone)(?:\^[^>]*)?>/gi, '@$1');
}

function safeOutgoingText(value, { trim = true } = {}) {
  const raw = typeof value === 'string' ? value : '';
  const text = trim ? raw.trim() : raw;
  if (!text) throw new TypeError('Slack message text is required');
  return sanitizeSlackMentions(text);
}

function isSafeHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SLACK_BLOCK_KIT_LIMITS.maxUrlLength) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateTextObject(obj, { allowMrkdwn = true, maxLength = SLACK_BLOCK_KIT_LIMITS.maxSectionTextLength, label = 'text' } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, reason: `${label} must be a Slack text object` };
  }
  const type = obj.type;
  if (type !== 'plain_text' && !(allowMrkdwn && type === 'mrkdwn')) {
    return { ok: false, reason: `${label}.type "${String(type)}" is invalid` };
  }
  const text = cleanString(obj.text);
  if (!text) return { ok: false, reason: `${label}.text is required` };
  if (text.length > maxLength) {
    return { ok: false, reason: `${label}.text exceeds ${maxLength} characters` };
  }
  const normalized = {
    type,
    text: sanitizeSlackMentions(text),
    ...(type === 'plain_text' && typeof obj.emoji === 'boolean' ? { emoji: obj.emoji } : {}),
  };
  return { ok: true, value: normalized };
}

function validateButtonElement(el, index) {
  if (!el || typeof el !== 'object' || Array.isArray(el) || el.type !== 'button') {
    return { ok: false, reason: `actions[${index}] must be a button element` };
  }
  const textCheck = validateTextObject(el.text, {
    allowMrkdwn: false,
    maxLength: SLACK_BLOCK_KIT_LIMITS.maxButtonTextLength,
    label: `actions[${index}].text`,
  });
  if (!textCheck.ok) return textCheck;
  const actionId = cleanString(el.action_id) ?? `dsh_card_action_${index}`;
  if (actionId.length > SLACK_BLOCK_KIT_LIMITS.maxActionIdLength) {
    return { ok: false, reason: `actions[${index}].action_id exceeds ${SLACK_BLOCK_KIT_LIMITS.maxActionIdLength} characters` };
  }
  const button = {
    type: 'button',
    text: textCheck.value,
    action_id: actionId,
  };
  if (el.url !== undefined && el.url !== null) {
    if (!isSafeHttpUrl(el.url)) {
      return { ok: false, reason: `actions[${index}].url must be a valid http(s) URL` };
    }
    button.url = el.url.trim();
  }
  if (el.value !== undefined && el.value !== null) {
    const val = String(el.value);
    if (val.length > SLACK_BLOCK_KIT_LIMITS.maxActionValueLength) {
      return { ok: false, reason: `actions[${index}].value exceeds ${SLACK_BLOCK_KIT_LIMITS.maxActionValueLength} characters` };
    }
    button.value = val;
  }
  if (el.style !== undefined && el.style !== null) {
    if (el.style !== 'primary' && el.style !== 'danger') {
      return { ok: false, reason: `actions[${index}].style must be primary or danger` };
    }
    button.style = el.style;
  }
  return { ok: true, value: button };
}

function validateSectionBlock(block, idx) {
  const hasText = block.text !== undefined && block.text !== null;
  const hasFields = block.fields !== undefined && block.fields !== null;
  if (!hasText && !hasFields) {
    return { ok: false, reason: `blocks[${idx}] section requires text or fields` };
  }
  const out = { type: 'section' };
  if (hasText) {
    const textCheck = validateTextObject(block.text, {
      allowMrkdwn: true,
      maxLength: SLACK_BLOCK_KIT_LIMITS.maxSectionTextLength,
      label: `blocks[${idx}].text`,
    });
    if (!textCheck.ok) return textCheck;
    out.text = textCheck.value;
  }
  if (hasFields) {
    if (!Array.isArray(block.fields) || block.fields.length === 0 || block.fields.length > SLACK_BLOCK_KIT_LIMITS.maxFields) {
      return { ok: false, reason: `blocks[${idx}].fields must contain 1..${SLACK_BLOCK_KIT_LIMITS.maxFields} items` };
    }
    const fields = [];
    for (let f = 0; f < block.fields.length; f += 1) {
      const fCheck = validateTextObject(block.fields[f], {
        allowMrkdwn: true,
        maxLength: SLACK_BLOCK_KIT_LIMITS.maxFieldTextLength,
        label: `blocks[${idx}].fields[${f}]`,
      });
      if (!fCheck.ok) return fCheck;
      fields.push(fCheck.value);
    }
    out.fields = fields;
  }
  if (block.accessory !== undefined && block.accessory !== null) {
    if (block.accessory.type === 'button') {
      const btnCheck = validateButtonElement(block.accessory, 0);
      if (!btnCheck.ok) return btnCheck;
      out.accessory = btnCheck.value;
    } else if (block.accessory.type === 'image') {
      if (!isSafeHttpUrl(block.accessory.image_url)) {
        return { ok: false, reason: `blocks[${idx}].accessory.image_url must be a valid http(s) URL` };
      }
      const alt = cleanString(block.accessory.alt_text);
      if (!alt || alt.length > SLACK_BLOCK_KIT_LIMITS.maxAltTextLength) {
        return { ok: false, reason: `blocks[${idx}].accessory.alt_text is invalid` };
      }
      out.accessory = { type: 'image', image_url: block.accessory.image_url.trim(), alt_text: alt };
    } else {
      return { ok: false, reason: `blocks[${idx}].accessory type is unsupported` };
    }
  }
  return { ok: true, value: out };
}

function validateSingleBlock(block, idx) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    return { ok: false, reason: `blocks[${idx}] must be an object` };
  }
  switch (block.type) {
    case 'header': {
      const textCheck = validateTextObject(block.text, {
        allowMrkdwn: false,
        maxLength: SLACK_BLOCK_KIT_LIMITS.maxHeaderLength,
        label: `blocks[${idx}].text`,
      });
      if (!textCheck.ok) return textCheck;
      return { ok: true, value: { type: 'header', text: textCheck.value } };
    }
    case 'section':
      return validateSectionBlock(block, idx);
    case 'divider':
      return { ok: true, value: { type: 'divider' } };
    case 'actions': {
      if (!Array.isArray(block.elements) || block.elements.length === 0
        || block.elements.length > SLACK_BLOCK_KIT_LIMITS.maxActions) {
        return { ok: false, reason: `blocks[${idx}].elements must contain 1..${SLACK_BLOCK_KIT_LIMITS.maxActions} items` };
      }
      const elements = [];
      for (let i = 0; i < block.elements.length; i += 1) {
        const elCheck = validateButtonElement(block.elements[i], i);
        if (!elCheck.ok) return elCheck;
        elements.push(elCheck.value);
      }
      return { ok: true, value: { type: 'actions', elements } };
    }
    case 'context': {
      if (!Array.isArray(block.elements) || block.elements.length === 0
        || block.elements.length > SLACK_BLOCK_KIT_LIMITS.maxContextElements) {
        return { ok: false, reason: `blocks[${idx}].elements must contain 1..${SLACK_BLOCK_KIT_LIMITS.maxContextElements} items` };
      }
      const elements = [];
      for (let i = 0; i < block.elements.length; i += 1) {
        const el = block.elements[i];
        if (el?.type === 'image') {
          if (!isSafeHttpUrl(el.image_url)) {
            return { ok: false, reason: `blocks[${idx}].elements[${i}].image_url must be http(s)` };
          }
          const alt = cleanString(el.alt_text);
          if (!alt || alt.length > SLACK_BLOCK_KIT_LIMITS.maxAltTextLength) {
            return { ok: false, reason: `blocks[${idx}].elements[${i}].alt_text is invalid` };
          }
          elements.push({ type: 'image', image_url: el.image_url.trim(), alt_text: alt });
        } else {
          const textCheck = validateTextObject(el, {
            allowMrkdwn: true,
            maxLength: SLACK_BLOCK_KIT_LIMITS.maxContextTextLength,
            label: `blocks[${idx}].elements[${i}]`,
          });
          if (!textCheck.ok) return textCheck;
          elements.push(textCheck.value);
        }
      }
      return { ok: true, value: { type: 'context', elements } };
    }
    case 'image': {
      if (!isSafeHttpUrl(block.image_url)) {
        return { ok: false, reason: `blocks[${idx}].image_url must be a valid http(s) URL` };
      }
      const alt = cleanString(block.alt_text);
      if (!alt || alt.length > SLACK_BLOCK_KIT_LIMITS.maxAltTextLength) {
        return { ok: false, reason: `blocks[${idx}].alt_text is required` };
      }
      const out = { type: 'image', image_url: block.image_url.trim(), alt_text: alt };
      if (block.title !== undefined && block.title !== null) {
        const titleCheck = validateTextObject(block.title, {
          allowMrkdwn: false,
          maxLength: SLACK_BLOCK_KIT_LIMITS.maxAltTextLength,
          label: `blocks[${idx}].title`,
        });
        if (!titleCheck.ok) return titleCheck;
        out.title = titleCheck.value;
      }
      return { ok: true, value: out };
    }
    default:
      return { ok: false, reason: `Unsupported Slack block type: ${String(block.type)}` };
  }
}

export function validateSlackBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { ok: false, reason: 'Slack blocks must be a non-empty array' };
  }
  if (blocks.length > SLACK_BLOCK_KIT_LIMITS.maxBlocks) {
    return { ok: false, reason: `Slack blocks exceed maximum of ${SLACK_BLOCK_KIT_LIMITS.maxBlocks}` };
  }
  const normalized = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const check = validateSingleBlock(blocks[i], i);
    if (!check.ok) return check;
    normalized.push(check.value);
  }
  return { ok: true, blocks: normalized };
}

function blockFallbackLines(blocks) {
  if (!Array.isArray(blocks)) return [];
  const lines = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.text?.text) lines.push(String(block.text.text).trim());
    if (Array.isArray(block.fields)) {
      for (const field of block.fields) {
        if (field?.text) lines.push(String(field.text).trim());
      }
    }
    if (Array.isArray(block.elements)) {
      const parts = block.elements.map((el) => {
        const label = el?.text?.text ?? el?.text ?? el?.label ?? '';
        const url = el?.url ? ` (${el.url})` : '';
        return `${String(label).trim()}${url}`.trim();
      }).filter(Boolean);
      if (parts.length > 0) lines.push(parts.join(' · '));
    }
  }
  return lines.filter(Boolean);
}

export function formatSlackCardFallbackText(card, fallbackText = '') {
  const explicit = cleanString(fallbackText)
    ?? cleanString(card?.fallbackText)
    ?? cleanString(card?.text);
  if (explicit) return sanitizeSlackMentions(explicit);
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    return t('卡片消息');
  }
  const lines = [];
  const title = cleanString(card.title ?? card.header);
  if (title) lines.push(title);
  const subtitle = cleanString(card.subtitle);
  if (subtitle) lines.push(subtitle);
  const body = cleanString(card.body ?? card.summary ?? card.description ?? card.markdown);
  if (body) lines.push(body);
  if (Array.isArray(card.sections)) {
    for (const sec of card.sections) {
      if (typeof sec === 'string' && sec.trim()) {
        lines.push(sec.trim());
      } else if (sec && typeof sec === 'object') {
        const secText = cleanString(sec.text?.text ?? sec.text ?? sec.markdown ?? sec.body ?? sec.title);
        if (secText) lines.push(secText);
        if (Array.isArray(sec.fields)) {
          for (const field of sec.fields) {
            const label = cleanString(field?.label ?? field?.title ?? field?.name);
            const value = cleanString(field?.value ?? field?.text?.text ?? field?.text);
            if (label && value) lines.push(`${label}: ${value}`);
            else if (value || label) lines.push(value || label);
          }
        }
      }
    }
  }
  if (Array.isArray(card.fields)) {
    for (const field of card.fields) {
      if (typeof field === 'string' && field.trim()) {
        lines.push(field.trim());
      } else if (field && typeof field === 'object') {
        const label = cleanString(field.label ?? field.title ?? field.name);
        const value = cleanString(field.value ?? field.text?.text ?? field.text);
        if (label && value) lines.push(`${label}: ${value}`);
        else if (value || label) lines.push(value || label);
      }
    }
  }
  const actionItems = [
    ...(Array.isArray(card.actions) ? card.actions : []),
    ...(Array.isArray(card.buttons) ? card.buttons : []),
    ...(Array.isArray(card.links) ? card.links : []),
  ];
  for (const act of actionItems) {
    if (!act || typeof act !== 'object') continue;
    const label = cleanString(act.text?.text ?? act.text ?? act.label ?? act.title) || cleanString(act.url ?? act.href);
    const url = cleanString(act.url ?? act.href);
    if (label && url && label !== url) lines.push(`${label}: ${url}`);
    else if (label) lines.push(label);
  }
  lines.push(...blockFallbackLines(card.blocks));
  const footer = cleanString(card.footer);
  if (footer) lines.push(footer);
  const combined = sanitizeSlackMentions(lines.filter(Boolean).join('\n').trim());
  return combined || t('卡片消息');
}

function buildFieldTextObject(field) {
  if (typeof field === 'string') {
    return field.trim() ? { type: 'mrkdwn', text: field.trim() } : null;
  }
  if (Array.isArray(field) && field.length >= 2) {
    const label = cleanString(field[0]);
    const val = cleanString(String(field[1] ?? ''));
    if (!label && !val) return null;
    return { type: 'mrkdwn', text: label && val ? `*${label}*\n${val}` : (val || label) };
  }
  if (!field || typeof field !== 'object') return null;
  if (field.type === 'mrkdwn' || field.type === 'plain_text') {
    return field;
  }
  const label = cleanString(field.label ?? field.title ?? field.name);
  const value = cleanString(field.value !== undefined && field.value !== null ? String(field.value) : (field.text?.text ?? field.text));
  if (label && value) return { type: 'mrkdwn', text: `*${label}*\n${value}` };
  if (value || label) return { type: 'mrkdwn', text: value || label };
  return null;
}

function convertActionItemToButton(item, index) {
  if (!item || typeof item !== 'object') {
    return { ok: false, reason: `card action[${index}] must be an object` };
  }
  if (item.type === 'button' && item.text && typeof item.text === 'object') {
    return validateButtonElement(item, index);
  }
  const label = cleanString(item.label ?? item.text?.text ?? item.text ?? item.title);
  if (!label) return { ok: false, reason: `card action[${index}] requires a label` };
  const url = item.url ?? item.href;
  const actionId = cleanString(item.actionId ?? item.action_id) ?? `dsh_card_action_${index}`;
  const style = item.style === 'primary' || item.style === 'danger' ? item.style : undefined;
  return validateButtonElement({
    type: 'button',
    text: { type: 'plain_text', text: label, emoji: true },
    action_id: actionId,
    ...(url !== undefined ? { url } : {}),
    ...(item.value !== undefined ? { value: typeof item.value === 'string' ? item.value : JSON.stringify(item.value) } : {}),
    ...(style ? { style } : {}),
  }, index);
}

export function buildSlackCardBlocks(card, fallbackText = '') {
  const safeFallback = formatSlackCardFallbackText(card, fallbackText);
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    return { ok: false, reason: 'Slack card must be a non-null object', blocks: null, text: safeFallback };
  }

  if (card.blocks !== undefined) {
    if (!Array.isArray(card.blocks)) {
      return { ok: false, reason: 'Slack card blocks must be an array', blocks: null, text: safeFallback };
    }
    const rawBlocks = [...card.blocks];
    const title = cleanString(card.title ?? card.header);
    if (title && rawBlocks[0]?.type !== 'header') {
      rawBlocks.unshift({
        type: 'header',
        text: { type: 'plain_text', text: title, emoji: true },
      });
    }
    const validated = validateSlackBlocks(rawBlocks);
    if (!validated.ok) {
      return { ok: false, reason: validated.reason, blocks: null, text: safeFallback };
    }
    return { ok: true, blocks: validated.blocks, text: safeFallback };
  }

  const rawBlocks = [];
  const title = cleanString(card.title ?? card.header);
  if (title) {
    rawBlocks.push({ type: 'header', text: { type: 'plain_text', text: title, emoji: true } });
  }
  const subtitle = cleanString(card.subtitle);
  if (subtitle) {
    rawBlocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: subtitle }] });
  }
  const body = cleanString(card.body ?? card.summary ?? card.description ?? card.markdown);
  if (body) {
    rawBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: body } });
  }

  if (card.sections !== undefined) {
    if (!Array.isArray(card.sections)) {
      return { ok: false, reason: 'Slack card sections must be an array', blocks: null, text: safeFallback };
    }
    for (let i = 0; i < card.sections.length; i += 1) {
      const sec = card.sections[i];
      if (typeof sec === 'string') {
        if (sec.trim()) rawBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: sec.trim() } });
        continue;
      }
      if (!sec || typeof sec !== 'object' || Array.isArray(sec)) {
        return { ok: false, reason: `Slack card sections[${i}] is invalid`, blocks: null, text: safeFallback };
      }
      if (sec.type === 'divider') {
        rawBlocks.push({ type: 'divider' });
        continue;
      }
      const secTitle = cleanString(sec.title);
      const secBody = cleanString(sec.text?.text ?? sec.text ?? sec.markdown ?? sec.body);
      const combinedText = secTitle && secBody ? `*${secTitle}*\n${secBody}` : (secBody || secTitle);
      const secFields = Array.isArray(sec.fields)
        ? sec.fields.map(buildFieldTextObject).filter(Boolean)
        : [];
      if (!combinedText && secFields.length === 0) {
        return { ok: false, reason: `Slack card sections[${i}] has no content`, blocks: null, text: safeFallback };
      }
      rawBlocks.push({
        type: 'section',
        ...(combinedText ? { text: typeof sec.text === 'object' ? sec.text : { type: 'mrkdwn', text: combinedText } } : {}),
        ...(secFields.length > 0 ? { fields: secFields } : {}),
        ...(sec.accessory ? { accessory: sec.accessory } : {}),
      });
    }
  }

  if (card.fields !== undefined) {
    if (!Array.isArray(card.fields)) {
      return { ok: false, reason: 'Slack card fields must be an array', blocks: null, text: safeFallback };
    }
    const fieldObjs = card.fields.map(buildFieldTextObject).filter(Boolean);
    if (fieldObjs.length > 0) {
      rawBlocks.push({ type: 'section', fields: fieldObjs });
    }
  }

  const rawActions = [];
  for (const key of ['actions', 'buttons', 'links']) {
    if (card[key] !== undefined) {
      if (!Array.isArray(card[key])) {
        return { ok: false, reason: `Slack card ${key} must be an array`, blocks: null, text: safeFallback };
      }
      rawActions.push(...card[key]);
    }
  }
  if (rawActions.length > 0) {
    const buttons = [];
    for (let i = 0; i < rawActions.length; i += 1) {
      const btnCheck = convertActionItemToButton(rawActions[i], i);
      if (!btnCheck.ok) {
        return { ok: false, reason: btnCheck.reason, blocks: null, text: safeFallback };
      }
      buttons.push(btnCheck.value);
    }
    rawBlocks.push({ type: 'actions', elements: buttons });
  }

  if (card.footer !== undefined && card.footer !== null) {
    const footerText = cleanString(card.footer);
    if (footerText) {
      rawBlocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: footerText }] });
    }
  } else if (card.context !== undefined && card.context !== null) {
    const ctxItems = Array.isArray(card.context) ? card.context : [card.context];
    const elements = ctxItems
      .map((entry) => (typeof entry === 'string' ? cleanString(entry) : cleanString(entry?.text)))
      .filter(Boolean)
      .map((entryText) => ({ type: 'mrkdwn', text: entryText }));
    if (elements.length > 0) {
      rawBlocks.push({ type: 'context', elements });
    }
  }

  const validated = validateSlackBlocks(rawBlocks);
  if (!validated.ok) {
    return { ok: false, reason: validated.reason, blocks: null, text: safeFallback };
  }
  return { ok: true, blocks: validated.blocks, text: safeFallback };
}

function apiFailure(method, payload, tokenKind) {
  const reason = cleanString(payload?.error) ?? 'unknown_error';
  const error = new Error(`Slack ${method} failed: ${reason.replaceAll('_', ' ')}`);
  error.providerCode = reason;
  if (['invalid_auth', 'not_authed', 'token_revoked', 'account_inactive'].includes(reason)) {
    error.code = tokenKind === 'app' ? 'slack-invalid-app-token' : 'slack-invalid-bot-token';
  } else if (reason === 'missing_scope') {
    error.code = 'slack-missing-scope';
  } else if (reason === 'method_not_supported_for_channel_type'
    || reason === 'channel_type_not_supported'
    || reason === 'deprecated_endpoint') {
    error.code = 'slack-stream-unavailable';
  } else {
    error.code = `slack-${reason}`;
  }
  return error;
}

export function validSlackBotToken(value) {
  return typeof value === 'string'
    && /^xoxb-[A-Za-z0-9-]{16,}$/.test(value.trim());
}

export function validSlackAppToken(value) {
  return typeof value === 'string'
    && /^xapp-[A-Za-z0-9-]{16,}$/.test(value.trim());
}

export class SlackApi {
  #botToken;
  #appToken;
  #fetch;
  #baseUrl;
  #botScopes = null;
  #fileUploadTimeoutMs;

  constructor({
    botToken,
    appToken,
    fetchImpl = fetch,
    baseUrl = DEFAULT_BASE_URL,
    fileUploadTimeoutMs = DEFAULT_FILE_UPLOAD_TIMEOUT_MS,
  }) {
    if (botToken !== undefined && !validSlackBotToken(botToken)) {
      throw new TypeError('Slack Bot Token is invalid');
    }
    if (appToken !== undefined && !validSlackAppToken(appToken)) {
      throw new TypeError('Slack App Token is invalid');
    }
    if (!botToken && !appToken) throw new TypeError('SlackApi requires a token');
    if (typeof fetchImpl !== 'function') throw new TypeError('SlackApi requires fetch');
    this.#botToken = botToken?.trim();
    this.#appToken = appToken?.trim();
    this.#fetch = fetchImpl;
    this.#baseUrl = new URL(baseUrl);
    this.#fileUploadTimeoutMs = positiveTimeout(fileUploadTimeoutMs, 'fileUploadTimeoutMs');
  }

  authTest(options = {}) {
    return this.#request('auth.test', { ...options, tokenKind: 'bot' });
  }

  openConnection(options = {}) {
    return this.#request('apps.connections.open', {
      ...options,
      tokenKind: 'app',
      body: undefined,
    });
  }

  async fileInfo({ fileId, signal } = {}) {
    const value = await this.#request('files.info', {
      tokenKind: 'bot',
      signal,
      body: { file: slackId(fileId, 'file id') },
    });
    if (!value?.file || typeof value.file !== 'object' || Array.isArray(value.file)) {
      throw new Error('Slack files.info returned no file object');
    }
    return value.file;
  }

  postMessage({ channelId, text, threadTs, card, blocks, signal }) {
    const hasCardInput = card !== undefined && card !== null || blocks !== undefined && blocks !== null;
    const built = hasCardInput ? buildSlackCardBlocks(card ?? { blocks }, text) : null;
    const outText = built ? built.text : text;
    return this.#request('chat.postMessage', {
      tokenKind: 'bot',
      signal,
      body: {
        channel: slackId(channelId, 'channel id'),
        text: safeOutgoingText(outText),
        ...(built?.ok ? { blocks: built.blocks } : {}),
        ...(threadTs ? { thread_ts: cleanString(threadTs) } : {}),
        mrkdwn: true,
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      },
    });
  }

  async postCard({ channelId, threadTs, card, text = '', fallbackText = '', signal } = {}) {
    const built = buildSlackCardBlocks(card, fallbackText || text);
    const channel = slackId(channelId, 'channel id');
    const safeText = safeOutgoingText(built.text);
    const cleanThread = threadTs ? cleanString(threadTs) : null;
    const baseBody = {
      channel,
      text: safeText,
      ...(cleanThread ? { thread_ts: cleanThread } : {}),
      mrkdwn: true,
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    };
    if (!built.ok) {
      const res = await this.#request('chat.postMessage', { tokenKind: 'bot', signal, body: baseBody });
      return { ...res, degraded: true, degradeReason: built.reason, fallbackText: safeText };
    }
    try {
      const res = await this.#request('chat.postMessage', {
        tokenKind: 'bot',
        signal,
        body: { ...baseBody, blocks: built.blocks },
      });
      return { ...res, degraded: false, blocks: built.blocks };
    } catch (error) {
      if (['invalid_blocks', 'invalid_blocks_format', 'msg_too_long'].includes(error?.providerCode)) {
        const res = await this.#request('chat.postMessage', { tokenKind: 'bot', signal, body: baseBody });
        return { ...res, degraded: true, degradeReason: error.providerCode, fallbackText: safeText };
      }
      throw error;
    }
  }

  updateMessage({ channelId, ts, text, signal }) {
    return this.#request('chat.update', {
      tokenKind: 'bot',
      signal,
      body: {
        channel: slackId(channelId, 'channel id'),
        ts: requiredString(ts, 'message timestamp'),
        text: safeOutgoingText(text),
        parse: 'none',
        link_names: false,
      },
    });
  }

  addReaction({ channelId, messageTs, emojiName, signal, timeoutMs }) {
    return this.#request('reactions.add', {
      tokenKind: 'bot',
      signal,
      timeoutMs,
      retry: false,
      body: {
        channel: slackId(channelId, 'channel id'),
        timestamp: requiredString(messageTs, 'message timestamp'),
        name: requiredString(emojiName, 'reaction name'),
      },
    });
  }

  removeReaction({ channelId, messageTs, emojiName, signal, timeoutMs }) {
    return this.#request('reactions.remove', {
      tokenKind: 'bot',
      signal,
      timeoutMs,
      retry: false,
      body: {
        channel: slackId(channelId, 'channel id'),
        timestamp: requiredString(messageTs, 'message timestamp'),
        name: requiredString(emojiName, 'reaction name'),
      },
    });
  }

  startStream({ channelId, threadTs, recipientTeamId, recipientUserId, markdownText, signal }) {
    return this.#request('chat.startStream', {
      tokenKind: 'bot',
      signal,
      body: {
        channel: slackId(channelId, 'channel id'),
        thread_ts: requiredString(threadTs, 'thread timestamp'),
        ...(recipientTeamId ? { recipient_team_id: slackId(recipientTeamId, 'team id') } : {}),
        ...(recipientUserId ? { recipient_user_id: slackId(recipientUserId, 'user id') } : {}),
        ...(cleanString(markdownText) ? { markdown_text: safeOutgoingText(markdownText) } : {}),
      },
    });
  }

  appendStream({ channelId, ts, markdownText, signal }) {
    return this.#request('chat.appendStream', {
      tokenKind: 'bot',
      signal,
      body: {
        channel: slackId(channelId, 'channel id'),
        ts: requiredString(ts, 'stream timestamp'),
        markdown_text: safeOutgoingText(markdownText, { trim: false }),
      },
    });
  }

  stopStream({ channelId, ts, markdownText, signal }) {
    return this.#request('chat.stopStream', {
      tokenKind: 'bot',
      signal,
      body: {
        channel: slackId(channelId, 'channel id'),
        ts: requiredString(ts, 'stream timestamp'),
        ...(cleanString(markdownText) ? {
          markdown_text: safeOutgoingText(markdownText, { trim: false }),
        } : {}),
      },
    });
  }

  async uploadFile({ channelId, threadTs, file, signal }) {
    if (!file || typeof file !== 'object'
      || typeof file.fileName !== 'string' || !file.fileName
      || !Buffer.isBuffer(file.bytes)) {
      throw new TypeError('A Slack file is required');
    }
    if (signal?.aborted) throw abortReason(signal);
    const uploadSignal = requestSignal(signal, this.#fileUploadTimeoutMs);
    let ticket;
    try {
      ticket = await this.#request('files.getUploadURLExternal', {
        tokenKind: 'bot',
        signal: uploadSignal,
        timeoutMs: this.#fileUploadTimeoutMs,
        body: { filename: file.fileName, length: file.bytes.byteLength },
      });
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      throw slackArtifactPreparationError(error);
    }
    let fileId;
    let uploadUrl;
    try {
      fileId = requiredString(ticket?.file_id, 'file id');
      uploadUrl = secureSlackUploadUrl(ticket?.upload_url);
    } catch (error) {
      throw slackArtifactPreparationError(error);
    }
    let uploaded;
    try {
      uploaded = await this.#fetch(uploadUrl, {
        method: 'POST',
        headers: { 'content-type': file.mediaType ?? 'application/octet-stream' },
        body: file.bytes,
        signal: uploadSignal,
        redirect: 'error',
      });
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      throw slackArtifactPreparationError(error);
    }
    if (!Number.isInteger(uploaded?.status)) {
      throw slackArtifactPreparationError(new Error('Slack file upload returned an invalid response'));
    }
    if (uploaded.status !== 200) {
      await cancelResponseBody(uploaded);
      const error = new Error(`Slack file upload failed with HTTP ${uploaded.status}`);
      error.status = uploaded.status;
      if (uploaded.status === 413) {
        error.code = 'artifact-too-large';
      } else if (uploaded.status === 429) {
        error.code = 'artifact-rate-limited';
      } else {
        error.code = 'artifact-provider-rejected';
      }
      throw error;
    }
    await cancelResponseBody(uploaded);

    let completionBody;
    try {
      completionBody = {
        files: [{ id: fileId, title: file.fileName }],
        channel_id: slackId(channelId, 'channel id'),
        ...(threadTs ? { thread_ts: requiredString(threadTs, 'thread timestamp') } : {}),
      };
    } catch (error) {
      throw slackArtifactPreparationError(error);
    }
    if (uploadSignal.aborted) {
      if (signal?.aborted) throw abortReason(signal);
      throw slackArtifactPreparationError(uploadSignal.reason);
    }
    try {
      const completed = await this.#request('files.completeUploadExternal', {
        tokenKind: 'bot',
        signal: uploadSignal,
        timeoutMs: this.#fileUploadTimeoutMs,
        retry: false,
        body: completionBody,
      });
      if (!Array.isArray(completed?.files)
        || !completed.files.some((entry) => cleanString(entry?.id) === fileId)) {
        throw new Error('Slack file completion did not confirm the uploaded file');
      }
      return completed;
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      if (error?.code === 'slack-missing-scope') throw slackArtifactPreparationError(error);
      throw uncertainSlackDelivery(error);
    }
  }

  async downloadFile({ url, signal, maxBytes }) {
    return this.#downloadFile({ url, signal, maxBytes, stream: false });
  }

  async downloadFileStream({ url, signal }) {
    return this.#downloadFile({ url, signal, stream: true });
  }

  async #downloadFile({ url, signal, maxBytes, stream }) {
    if (!this.#botToken) throw new TypeError('Slack bot token is required for file download');
    const target = secureSlackFileUrl(url);
    const fetchSlackFile = async (requestUrl, options) => {
      const response = await this.#fetch(requestUrl, options);
      if (!isRedirectStatus(response?.status)) return response;

      const next = redirectUrl(response, requestUrl);
      if ((this.#botScopes && !this.#botScopes.has('files:read'))
        || isSlackWorkspaceRedirect(next)) {
        await cancelResponseBody(response);
        throw new ImagePromptError(
          'slack-file-access-required',
          'Slack redirected a private file request to the workspace because file access was not granted',
          t('Slack 未授权机器人读取该文件。请为应用添加 files:read 后重新安装，再重新发送图片。'),
        );
      }
      return response;
    };
    const options = {
      fetchImpl: fetchSlackFile,
      headers: { authorization: `Bearer ${this.#botToken}` },
      signal,
      allowedHosts: SLACK_FILE_HOSTS,
    };
    return stream
      ? fetchFileStream(target, options)
      : fetchImageBuffer(target, { ...options, maxBytes });
  }

  async #request(method, {
    tokenKind,
    body,
    signal,
    timeoutMs = 15_000,
    retry = true,
  }) {
    const token = tokenKind === 'app' ? this.#appToken : this.#botToken;
    if (!token) throw new TypeError(`Slack ${tokenKind} token is required for ${method}`);
    const formEncoded = method === 'files.getUploadURLExternal' || method === 'files.info';
    let response;
    try {
      response = await this.#fetch(new URL(method, this.#baseUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': body === undefined || formEncoded
            ? 'application/x-www-form-urlencoded;charset=utf-8'
            : 'application/json;charset=utf-8',
          'user-agent': 'DeepSeek-Harness-dsh-im (https://github.com/xmanrui/dsh-im, 0.2.2)',
        },
        ...(body === undefined ? {} : {
          body: formEncoded ? new URLSearchParams(body).toString() : JSON.stringify(body),
        }),
        signal: requestSignal(signal, timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
      throw new Error(`Slack ${method} transport failed`);
    }

    if (tokenKind === 'bot') {
      const scopes = responseOAuthScopes(response);
      if (scopes) this.#botScopes = scopes;
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error(`Slack ${method} returned invalid JSON`);
    }
    if (response.status === 429 && retry) {
      const seconds = Number(response.headers.get('retry-after')) || 1;
      await delay(Math.min(10_000, Math.max(100, seconds * 1_000)), signal);
      return this.#request(method, { tokenKind, body, signal, timeoutMs, retry: false });
    }
    if (!response.ok || payload?.ok !== true) {
      const error = apiFailure(method, payload, tokenKind);
      error.status = response.status;
      throw error;
    }
    return payload;
  }
}

export async function inspectSlackCredentials({ botToken, appToken }, options = {}) {
  if (!validSlackBotToken(botToken)) {
    const error = new TypeError(t('Slack Bot Token 必须以 xoxb- 开头。'));
    error.code = 'slack-invalid-bot-token';
    throw error;
  }
  if (!validSlackAppToken(appToken)) {
    const error = new TypeError(t('Slack App Token 必须以 xapp- 开头。'));
    error.code = 'slack-invalid-app-token';
    throw error;
  }
  const api = new SlackApi({ botToken, appToken, ...options });
  const [identity, connection] = await Promise.all([api.authTest(), api.openConnection()]);
  if (!identity?.team_id || !identity?.user_id || !identity?.bot_id) {
    throw new Error(t('Slack Bot Token 没有返回完整的机器人身份。'));
  }
  let socketUrl;
  try {
    socketUrl = new URL(connection?.url);
  } catch {
    socketUrl = null;
  }
  if (!socketUrl || socketUrl.protocol !== 'wss:') {
    const error = new Error(t('Slack App Token 无法创建 Socket Mode 连接，请确认已启用 Socket Mode 和 connections:write。'));
    error.code = 'slack-socket-mode';
    throw error;
  }
  return {
    platformId: `${identity.team_id}:${identity.user_id}`,
    name: cleanString(identity.user) ?? 'DeepSeek Harness',
    username: cleanString(identity.user),
    teamId: String(identity.team_id),
    teamName: cleanString(identity.team),
  };
}
