/**
 * Bounded-concurrency priority semaphore, LLM stream caller, and timeout guard
 * for `tidy-up-service.js`.
 */

export const TIDY_TIMEOUT_MS = 60_000;
export const TIDY_SEMAPHORE_CONCURRENCY = 2;
export const TIDY_PRIORITY_HIGH = 10;
export const TIDY_PRIORITY_LOW = 0;

/**
 * Bounded concurrency semaphore with priority ordering (FIFO within the same priority).
 */
export class PrioritySemaphore {
  /** @param {number} [limit] */
  constructor(limit = TIDY_SEMAPHORE_CONCURRENCY) {
    this.limit = typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.trunc(limit)
      : TIDY_SEMAPHORE_CONCURRENCY;
    this.active = 0;
    /** @type {Array<{ priority: number, resolve: (release: () => void) => void, reject: (err: unknown) => void, cleanup?: () => void }>} */
    this.queue = [];
  }

  /** @returns {() => void} */
  #makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.#drain();
    };
  }

  #drain() {
    while (this.active < this.limit && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      next.cleanup?.();
      this.active += 1;
      next.resolve(this.#makeRelease());
    }
  }

  /**
   * Acquire a concurrency slot. Higher `priority` numbers run before lower ones.
   * @param {number} [priority]
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<() => void>}
   */
  acquire(priority = 0, { signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Tidy-up aborted before acquiring semaphore slot'), {
        code: 'tidy_up_aborted',
        aborted: true,
      }));
    }
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(this.#makeRelease());
    }
    const prio = typeof priority === 'number' && Number.isFinite(priority) ? priority : 0;
    return new Promise((resolve, reject) => {
      /** @type {{ priority: number, resolve: (release: () => void) => void, reject: (err: unknown) => void, cleanup?: () => void }} */
      const entry = { priority: prio, resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(Object.assign(new Error('Tidy-up aborted while waiting for semaphore slot'), {
            code: 'tidy_up_aborted',
            aborted: true,
          }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      let insertAt = this.queue.length;
      for (let i = 0; i < this.queue.length; i += 1) {
        if (this.queue[i].priority < prio) {
          insertAt = i;
          break;
        }
      }
      this.queue.splice(insertAt, 0, entry);
    });
  }

  /**
   * Execute `fn` inside a priority-scheduled semaphore slot, always releasing on exit/timeout/error.
   * @template T
   * @param {number} priority
   * @param {() => Promise<T> | T} fn
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<T>}
   */
  async run(priority, fn, options = {}) {
    const release = await this.acquire(priority, options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getStats() {
    let highQueued = 0;
    let lowQueued = 0;
    for (const item of this.queue) {
      if (item.priority > 0) highQueued += 1;
      else lowQueued += 1;
    }
    return {
      limit: this.limit,
      active: this.active,
      queued: this.queue.length,
      highQueued,
      lowQueued,
    };
  }
}

/** @param {any} chunk */
function extractStreamChunkText(chunk) {
  if (typeof chunk?.delta === 'string') return chunk.delta;
  if (typeof chunk?.text === 'string') return chunk.text;
  return '';
}

/** @param {any} llmPkg @param {string} prompt @param {any} route @param {string} systemText @param {number} timeoutMs @param {AbortSignal | null} signal */
function buildTidyUpRequest(llmPkg, prompt, route, systemText, timeoutMs, signal) {
  const userMsg = llmPkg?.createUserMessage
    ? llmPkg.createUserMessage({ source: { kind: 'dsh-bots:tidy-up' }, content: [{ type: 'text', text: prompt }] })
    : { role: 'user', content: [{ type: 'text', text: prompt }] };
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const reqSignal = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([timeoutSignal, signal])
    : (signal ?? timeoutSignal);
  /** @type {Record<string, any>} */
  const req = {
    provider: route.provider,
    model: route.model,
    messages: [userMsg],
    system: systemText,
    maxTokens: 4096,
    purpose: 'bot-tidy-up',
    signal: reqSignal,
  };
  if (route.reasoningEffort) req.reasoningEffort = route.reasoningEffort;
  return req;
}

/** @param {any} llm @param {Record<string, any>} req @param {any} assembler */
async function consumeTidyUpStream(llm, req, assembler) {
  /** @type {string[]} */
  const fallbackTexts = [];
  for await (const chunk of llm.stream(req)) {
    if (assembler) {
      assembler.push(chunk);
    } else {
      const piece = extractStreamChunkText(chunk);
      if (piece) fallbackTexts.push(piece);
    }
  }
  if (!assembler) return fallbackTexts.join('').trim();
  return assembler.blocks()
    .filter((/** @type {any} */ b) => b?.type === 'text')
    .map((/** @type {any} */ b) => b.text)
    .join('\n')
    .trim();
}

/**
 * Call the host LLM stream without tools for Memory Tidy-up.
 * @param {any} ctx
 * @param {string} prompt
 * @param {any} route
 * @param {string} [systemText]
 * @param {number} [timeoutMs]
 * @param {AbortSignal | null} [signal]
 */
export async function callModelForTidyUp(
  ctx,
  prompt,
  route,
  systemText = 'Output only the requested BEGIN/END blocks without commentary.',
  timeoutMs = TIDY_TIMEOUT_MS,
  signal = null,
) {
  const llm = ctx?.get?.('llm');
  if (typeof llm?.stream !== 'function' || !route?.provider || !route?.model) return null;
  let llmPkg = null;
  try {
    llmPkg = await import('@deepseek-ai/dsh-llm');
  } catch {
    llmPkg = null;
  }
  const assembler = llmPkg?.BlockAssembler ? new llmPkg.BlockAssembler() : null;
  const req = buildTidyUpRequest(llmPkg, prompt, route, systemText, timeoutMs, signal);
  return consumeTidyUpStream(llm, req, assembler);
}

/**
 * Execute `fn` with an abort/timeout fence so a stuck bot always aborts and frees its semaphore slot.
 * @template T
 * @param {number} timeoutMs
 * @param {AbortSignal | undefined} externalSignal
 * @param {(signal: AbortSignal) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function runWithBotTimeout(timeoutMs, externalSignal, fn) {
  if (externalSignal?.aborted) {
    throw Object.assign(new Error('Tidy-up aborted'), { code: 'tidy_up_aborted', aborted: true });
  }
  const ac = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {(() => void) | null} */
  let onAbort = null;
  try {
    const workPromise = Promise.resolve().then(() => fn(ac.signal));
    workPromise.catch(() => { /* Timed out or aborted; failure handled by guardPromise race. */ });
    const guardPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = Object.assign(new Error(`Tidy-up timed out after ${timeoutMs}ms`), {
          code: 'tidy_up_timeout',
          timedOut: true,
        });
        ac.abort(err);
        reject(err);
      }, timeoutMs);
      timer.unref?.();
      if (externalSignal) {
        onAbort = () => {
          const err = Object.assign(new Error('Tidy-up aborted'), { code: 'tidy_up_aborted', aborted: true });
          ac.abort(err);
          reject(err);
        };
        externalSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
    return await Promise.race([workPromise, guardPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onAbort) externalSignal.removeEventListener('abort', onAbort);
  }
}
