'use strict';

/** @typedef {import('./shortcut-types').NormalizedBinding} Binding */

/**
 * Track the physical keys that belong to a single focused frame and catalog.
 * A held first key reaches the page normally. Only the second key is consumed.
 */
function createChordTracker() {
  /** @type {Set<string>} */
  const held = new Set();
  /** @type {Map<string, 'press' | 'repeat'>} */
  const consumed = new Map();
  /** @type {Electron.WebFrameMain | null} */
  let owner = null;
  /** @type {string | undefined} */
  let revision;

  function reset() {
    held.clear();
    consumed.clear();
    owner = null;
    revision = undefined;
  }

  /**
   * @param {Electron.Input} input
   * @param {Binding} single
   * @param {boolean} matches
   * @param {(pair: Binding) => boolean} accepts
   * @returns {Binding | undefined}
   */
  function press(input, single, matches, accepts) {
    const { code, isAutoRepeat } = input;
    if (!isAutoRepeat) consumed.delete(code);
    if (isAutoRepeat && !held.has(code) && !matches) return;
    held.add(code);
    if (held.size === 2) {
      const [first, second] = [...held].sort();
      const pair = { code: first, secondCode: second, modifiers: single.modifiers };
      if (accepts(pair)) return pair;
    }
    return matches ? single : undefined;
  }

  /**
   * @param {Electron.Event} event
   * @param {Electron.Input} input
   * @param {Electron.WebFrameMain} frame
   * @param {string} currentRevision
   * @param {Binding} single
   * @param {boolean} matches
   * @param {(pair: Binding) => boolean} accepts
   * @returns {Binding | undefined} Command to dispatch on key down, if any.
   */
  function handle(event, input, frame, currentRevision, single, matches, accepts) {
    if (frame !== owner || currentRevision !== revision) {
      held.clear();
      owner = frame;
      revision = currentRevision;
    }
    const { code, isAutoRepeat } = input;
    const modifier = /^(Control|Alt|Shift|Meta)(Left|Right)$/u.test(code);
    if (modifier) held.clear();
    if (input.type === 'keyUp') {
      if (consumed.get(code) === 'press') event.preventDefault();
      consumed.delete(code);
      held.delete(code);
      return;
    }
    if (modifier) return;
    if (isAutoRepeat && consumed.has(code) && !matches) {
      event.preventDefault();
      return;
    }
    const binding = press(input, single, matches, accepts);
    if (!binding) return;
    if (!isAutoRepeat) {
      if (binding.secondCode !== undefined) {
        for (const key of held) consumed.set(key, 'repeat');
      }
      consumed.set(code, 'press');
    }
    // Electron may omit both keyups after interception.
    held.clear();
    return binding;
  }

  return { reset, handle };
}

module.exports = { createChordTracker };
