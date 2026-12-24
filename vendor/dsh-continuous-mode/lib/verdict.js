import { randomUUID } from 'node:crypto';
import { MAX_BODY_BYTES } from './policies.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function errorText(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function boundedInteger(value, fallback, min, max) {
  let raw = value;
  if (typeof raw === 'function') raw = raw();
  else if (raw && typeof raw === 'object' && typeof raw.get === 'function') raw = raw.get();
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

export function versionTuple(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? '').trim());
  return match ? match.slice(1).map(Number) : null;
}

export function versionAtLeast(value, minimum) {
  const have = versionTuple(value);
  const need = versionTuple(minimum);
  if (!have || !need) return false;
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== need[index]) return have[index] > need[index];
  }
  return true;
}

export function textFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export function userTextFromEvent(data) {
  return textFromContent(data?.content) || textFromContent(data?.message?.content);
}

export function isHumanMessageEvent(event) {
  if (event?.type !== 'user/message') return false;
  const source = event.data?.source ?? event.data?.message?.source;
  return !source?.kind || source.kind === 'user';
}

export function sessionEventsOf(session) {
  try {
    const events = session?.snapshotEvents?.() ?? session?.events;
    return Array.isArray(events) ? events : [];
  } catch {
    return [];
  }
}

export function lastAssistantText(session) {
  const events = sessionEventsOf(session);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'assistant/message') continue;
    const text = textFromContent(event.data?.message?.content);
    if (text) return text;
  }
  return '';
}

export function reviewerTurnOutcome(session, startIndex) {
  const events = sessionEventsOf(session).slice(Math.max(0, startIndex));
  const endings = events.filter((event) => event?.type === 'turn/end');
  if (!endings.length) return { ok: false, error: 'reviewer produced no completed turn' };
  for (const ending of endings) {
    const reason = ending.data?.reason;
    if (reason?.kind === 'completed') continue;
    const message = reason?.error?.message;
    return {
      ok: false,
      error: `reviewer turn ended with ${reason?.kind ?? 'an unknown non-completed state'}${message ? `: ${message}` : ''}`,
    };
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'assistant/message') continue;
    const text = textFromContent(event.data?.message?.content);
    if (text) return { ok: true, text };
  }
  return { ok: false, error: 'reviewer produced no final text' };
}

export function latestHumanRequest(session, fallback) {
  const events = sessionEventsOf(session);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isHumanMessageEvent(event)) continue;
    const text = userTextFromEvent(event.data);
    if (text) return text.slice(0, 6000);
  }
  return fallback.slice(0, 6000);
}

function noticeSummaryFrom(text) {
  const first = String(text ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  const compact = first.replace(/^[【\[]|[】\]]$/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return compact || '持续模式通知';
}

export function reviewUserMessage(text, options = {}) {
  const requested = typeof options === 'string'
    ? options
    : options && typeof options.summary === 'string' ? options.summary : '';
  const summary = requested.replace(/\s+/g, ' ').trim().slice(0, 120) || noticeSummaryFrom(text);
  return {
    id: `msg-${randomUUID().replace(/-/g, '')}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin',
      plugin: 'dsh-continuous-mode',
      form: 'notice',
      summary,
    },
  };
}

function normalizeAdvisoryEntry(item, kind) {
  const clip = (raw, cap) => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, cap);
  const source = typeof item === 'string'
    ? { title: item }
    : item && typeof item === 'object' && !Array.isArray(item) ? item : null;
  if (!source) return null;
  const pick = (...keys) => {
    for (const key of keys) {
      if (typeof source[key] === 'string' && source[key].trim()) return source[key];
    }
    return '';
  };
  const title = clip(pick('title', 'name', 'summary', 'suggestion', 'idea', 'description'), 240);
  const mainKey = kind === 'innovation' ? 'idea' : 'why';
  const main = clip(kind === 'innovation'
    ? pick('idea', 'what', 'proposal', 'description', 'why', 'detail')
    : pick('why', 'reason', 'observation', 'opportunity', 'description', 'detail'), 1000);
  if (!title && !main) return null;
  return {
    title: title || clip(main, 120),
    [mainKey]: main,
    benefit: clip(pick('benefit', 'value', 'impact'), 800),
    approach: clip(pick('approach', 'how', 'suggestion', 'prototype'), 1000),
    risk: clip(pick('risk', 'cost', 'tradeoff', 'effort'), 800),
  };
}

export function normalizeReviewAdvisories(value, kind) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => normalizeAdvisoryEntry(item, kind)).filter(Boolean).slice(0, 8);
}

function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  let raw = text.trim();
  if (!raw) return null;
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) raw = fenced[1].trim();
  if (!raw.startsWith('{')) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    raw = raw.slice(start, end + 1);
  }
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function parseReviewVerdict(text) {
  const value = extractJsonObject(text);
  if (!value) return null;
  const verdict = typeof value.verdict === 'string' ? value.verdict.trim().toLowerCase() : '';
  if (!['pass', 'revise', 'blocked'].includes(verdict)) return null;
  const summaryText = typeof value.summary === 'string' ? value.summary.trim().slice(0, 1600) : '';
  const issues = Array.isArray(value.issues)
    ? value.issues
      .map((item) => (typeof item === 'string' ? item.trim() : typeof item?.issue === 'string' ? item.issue.trim() : ''))
      .filter(Boolean)
      .slice(0, 24)
      .map((item) => item.slice(0, 1200))
    : [];
  const evidence = Array.isArray(value.evidence)
    ? value.evidence.filter((item) => typeof item === 'string' && item.trim()).slice(0, 20).map((item) => item.trim().slice(0, 800))
    : [];
  if (verdict === 'pass' && (issues.length || !evidence.length)) return null;
  if (verdict === 'revise' && !issues.length) return null;
  return {
    verdict,
    summary: summaryText,
    issues,
    evidence,
    improvements: normalizeReviewAdvisories(value.improvements, 'improvement'),
    innovations: normalizeReviewAdvisories(value.innovations, 'innovation'),
  };
}

export function validateSessionId(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
    throw new HttpError(400, 'sessionId must be a non-empty string');
  }
  return value;
}

export function summary(goal) {
  if (!goal) return null;
  return {
    id: goal.id,
    revision: goal.revision,
    phase: goal.phase,
    activation: goal.activation,
    roundsStarted: goal.roundsStarted,
    maxGoalRounds: goal.maxGoalRounds,
  };
}

export function writeJson(response, status, value) {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

export async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) throw new HttpError(400, 'request body must be a JSON object');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }
  return parsed;
}
