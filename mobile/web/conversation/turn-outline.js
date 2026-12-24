import { foldEvents } from './fold.js';

/** @param {any} entry */
function position(entry) {
  return entry.event?.seq ?? entry.seqStart ?? entry.seq;
}

/** Build row keys with the same fold that drives the virtual list.
 * @param {any[]} events
 * @param {any} projected
 */
export function conversationTurns(events, projected) {
  const outline = Array.isArray(projected) ? projected.filter((entry) =>
    Number.isSafeInteger(entry?.seq) && entry.seq >= 0) : [];
  if (!outline.length) {
    const turns = [];
    for (const row of foldEvents(events)) {
      if (row.role === 'user') {
        turns.push({ key: `user:${row.id}`, prompt: row.text.slice(0, 80), response: '' });
      } else if (row.role === 'assistant' && row.text && turns.length) {
        turns[turns.length - 1].response = row.text.slice(0, 120);
      }
    }
    return turns;
  }
  /** @type {{seq: number, key: string}[]} */
  const prompts = [];
  for (const entry of events) {
    const event = entry.event || entry;
    if (event.type !== 'user/message' && entry.item?.type !== 'user_message') continue;
    const [row] = foldEvents([entry]);
    if (row?.role === 'user' && Number.isSafeInteger(position(entry))) {
      prompts.push({ seq: position(entry), key: `user:${row.id}` });
    }
  }
  const first = events.length ? position(events[0]) : null;
  let index = 0;
  return outline.map((entry, i) => {
    const beforeSeq = outline[i + 1]?.seq;
    while (index < prompts.length && prompts[index].seq < entry.seq) index++;
    const candidate = prompts[index];
    const loaded = Number.isSafeInteger(first) && first <= entry.seq && candidate
      && (beforeSeq == null || candidate.seq < beforeSeq);
    return {
      seq: entry.seq, beforeSeq, key: loaded ? candidate.key : '',
      prompt: String(entry.prompt || ''), response: String(entry.response || ''),
    };
  });
}

/** Older pages descend from the next turn's exclusive boundary. Never replace the live log.
 * @param {{seq: number, beforeSeq?: number}} target
 * @param {(before: number | undefined) => Promise<{events: any[], hasMore: boolean}>} fetchPage
 */
export async function readHistoricalTurn(target, fetchPage) {
  let before = target.beforeSeq;
  const pages = [];
  for (;;) {
    const { events: entries, hasMore } = await fetchPage(before);
    const first = entries.length ? position(entries[0]) : null;
    if (!Number.isSafeInteger(first) || (before != null && first >= before)) {
      throw new Error('该轮记录暂时无法读取，请稍后重试。');
    }
    const end = before;
    pages.push(entries.filter((entry) => position(entry) >= target.seq && (end == null || position(entry) < end)));
    if (first <= target.seq || !hasMore) break;
    before = first;
  }
  const rows = foldEvents(pages.reverse().flat());
  if (!rows.length) throw new Error('该轮没有可显示的消息');
  return rows;
}
