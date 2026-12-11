import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as plugin from '../lib/index.js';
import {
  CODING_PRESETS,
  ENGINEERING_POLICY_ORDER,
  ENGINEERING_POLICY_SECTION_NAME,
  ENGINEERING_POLICY_SHA256,
  ENGINEERING_POLICY_STATS,
  ENGINEERING_POLICY_TEXT,
  isCodingSession,
  isUnderLegacyWhaleHome,
} from '../lib/policy.js';

function makeAgentCtx(composed, coldFallback) {
  const presets = {
    composedPreset: () => composed,
    presetForSession: () => coldFallback,
  };
  return {
    get: (key) => (key === 'agentPresets' ? presets : undefined),
  };
}

describe('vendor/dsh-engineering-policy plugin & scoping matrix', () => {
  test('locked text bytes/words/order/interpolate and byte-identical assembly', () => {
    assert.equal(plugin.name, 'dsh-engineering-policy');
    assert.deepEqual(plugin.inject, ['systemPrompt']);
    assert.equal(ENGINEERING_POLICY_SECTION_NAME, 'wisle:engineering-policy');
    assert.equal(ENGINEERING_POLICY_ORDER, 10250);
    assert.equal(ENGINEERING_POLICY_STATS.bytes, 3142);
    assert.equal(ENGINEERING_POLICY_STATS.words, 472);
    assert.ok(ENGINEERING_POLICY_STATS.tokensApprox >= 500 && ENGINEERING_POLICY_STATS.tokensApprox <= 650);
    assert.match(ENGINEERING_POLICY_SHA256, /^[0-9a-f]{64}$/);
    assert.equal(CODING_PRESETS.has('standard'), true);
    assert.equal(CODING_PRESETS.has('ptc'), true);
    assert.equal(CODING_PRESETS.has('cordis'), true);
    assert.equal(CODING_PRESETS.has('minimal'), false);

    const sections = [];
    const hostCtx = {
      systemPrompt: { section: (spec) => sections.push(spec) },
      get: () => undefined,
    };
    plugin.apply(hostCtx);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].name, 'wisle:engineering-policy');
    assert.equal(sections[0].order, 10250);
    assert.equal(sections[0].interpolate, false);

    const codingCtx = {
      agent: {
        ctx: makeAgentCtx('standard', undefined),
        session: { header: { cwd: '/repo/app' } },
      },
    };
    const first = sections[0].text(codingCtx);
    const second = sections[0].text(codingCtx);
    assert.equal(first, ENGINEERING_POLICY_TEXT);
    assert.equal(first, second);

    const nonCodingCtx = {
      agent: {
        ctx: makeAgentCtx('minimal', undefined),
        session: { header: { cwd: '/repo/app' } },
      },
    };
    assert.equal(sections[0].text(nonCodingCtx), '');
  });

  test('isCodingSession includes coding presets (standard, ptc, cordis, cold-restore, subagent, dsh-whale:todo)', () => {
    const hostCtx = { get: () => undefined };
    for (const preset of ['standard', 'ptc', 'cordis']) {
      assert.equal(
        isCodingSession(hostCtx, {
          agent: { ctx: makeAgentCtx(preset, undefined), session: { header: { cwd: '/work/app' } } },
        }),
        true,
        `expected preset "${preset}" included`,
      );
    }
    assert.equal(
      isCodingSession(hostCtx, {
        agent: { ctx: makeAgentCtx(undefined, 'ptc'), session: { header: { cwd: '/work/app' } } },
      }),
      true,
    );
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/app', presentation: { owner: 'dsh-whale:todo', title: 'Fix bug' } },
          },
        },
      }),
      true,
    );
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/app', origin: 'subagent' },
            snapshotEvents: () => [{ type: 'subagent/descriptor', data: { agentPreset: 'standard' } }],
          },
        },
      }),
      true,
    );
  });

  test('isCodingSession excludes historical dsh-project Coordinator via header.presentation.owner and session/presentation event', () => {
    const hostCtx = { get: () => undefined };

    // P1-14: historical Coordinator created under `standard` preset with header.presentation.owner === 'dsh-project'.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: {
              cwd: '/work/my-project',
              presentation: { owner: 'dsh-project', title: 'My Project' },
            },
          },
        },
      }),
      false,
    );

    // Historical Coordinator whose presentation was updated via `session/presentation` event.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/my-project' },
            snapshotEvents: () => [
              { type: 'session/presentation', data: { owner: 'dsh-project', title: 'My Project' } },
            ],
          },
        },
      }),
      false,
    );

    // Nested presentation payload shape in `session/presentation` event.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('ptc', undefined),
          session: {
            header: { cwd: '/work/my-project' },
            snapshotEvents: () => [
              { type: 'session/presentation', data: { presentation: { owner: 'dsh-project', title: 'P2' } } },
            ],
          },
        },
      }),
      false,
    );

    // P2-4: historical `owner: 'project'` is excluded.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/my-project', presentation: { owner: 'project', title: 'Legacy' } },
          },
        },
      }),
      false,
    );

    // P2-4: `session/presentation: null` (or `{ presentation: null }`) authoritatively clears headerOwner.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/my-project', presentation: { owner: 'dsh-project', title: 'Old' } },
            snapshotEvents: () => [
              { type: 'session/presentation', data: null },
            ],
          },
        },
      }),
      true,
    );
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/my-project', presentation: { owner: 'dsh-project', title: 'Old' } },
            snapshotEvents: () => [
              { type: 'session/presentation', data: { presentation: null } },
            ],
          },
        },
      }),
      true,
    );

    // P2-4: Forked coding session ignores inherited non-coding `subagent/descriptor` & excluded markers.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/my-project', isSeeded: true },
            inheritedEventCount: 2,
            snapshotEvents: () => [
              { type: 'subagent/descriptor', data: { agentPreset: 'minimal' } },
              { type: 'whale/role', data: { role: 'assistant' } },
              { type: 'session/end-seed', data: { inherited: true } },
            ],
          },
        },
      }),
      true,
    );
    // Fallback to `session/end-seed` (`inherited: true`) when `inheritedEventCount` is omitted.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/my-project', isSeeded: true },
            snapshotEvents: () => [
              { type: 'subagent/descriptor', data: { agentPreset: 'minimal' } },
              { type: 'session/end-seed', data: { inherited: true } },
              { type: 'user/message', data: {} },
            ],
          },
        },
      }),
      true,
    );
    // Own non-coding `subagent/descriptor` after inherited cut IS excluded.
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: {
            header: { cwd: '/work/my-project', isSeeded: true },
            inheritedEventCount: 1,
            snapshotEvents: () => [
              { type: 'session/end-seed', data: { inherited: true } },
              { type: 'subagent/descriptor', data: { agentPreset: 'minimal' } },
            ],
          },
        },
      }),
      false,
    );
  });

  test('isCodingSession excludes read-only, unreconstructed, minimal, Whale assistant/task, Bots, and guest-readonly', () => {
    const hostCtx = { get: () => undefined };

    // No agent (read-only/registry assembly)
    assert.equal(isCodingSession(hostCtx, { session: { header: { agentPreset: 'standard' } } }), false);
    // Unreconstructed role (fail-closed)
    assert.equal(isCodingSession(hostCtx, { agent: { ctx: makeAgentCtx(undefined, undefined), session: { header: { agentPreset: 'standard' } } } }), false);
    // minimal preset
    assert.equal(isCodingSession(hostCtx, { agent: { ctx: makeAgentCtx('minimal', undefined), session: { header: { cwd: '/work/app' } } } }), false);
    // New Coordinator preset
    assert.equal(isCodingSession(hostCtx, { agent: { ctx: makeAgentCtx('dsh-project-coordinator', undefined), session: { header: { cwd: '/work/app' } } } }), false);
    // Whale assistant & readonly brief via presentation.owner or legacy home path
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: { header: { cwd: '/work/app', presentation: { owner: 'dsh-whale:assistant' } } },
        },
      }),
      false,
    );
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: { header: { cwd: '/work/app', presentation: { owner: 'dsh-whale:task' } } },
        },
      }),
      false,
    );
    // P3-2: legacy whale home is anchored to `$DSH_HOME/data/whale`; ordinary repos under `.../data/whale` are NOT excluded.
    const prevDshHome = process.env.DSH_HOME;
    const fakeDshHome = path.resolve('/tmp/fake-dsh-home');
    try {
      process.env.DSH_HOME = fakeDshHome;
      assert.equal(isUnderLegacyWhaleHome(path.join(fakeDshHome, 'data', 'whale', 'main'), fakeDshHome), true);
      assert.equal(isUnderLegacyWhaleHome(path.join(fakeDshHome, 'data', 'whale'), fakeDshHome), true);
      assert.equal(isUnderLegacyWhaleHome(path.resolve('/projects/acme/data/whale/app'), fakeDshHome), false);
      assert.equal(isUnderLegacyWhaleHome(path.resolve('/projects/acme/data/whale/app'), ''), false);

      assert.equal(
        isCodingSession(hostCtx, {
          agent: {
            ctx: makeAgentCtx('standard', undefined),
            session: { header: { cwd: path.join(fakeDshHome, 'data', 'whale', 'main') } },
          },
        }),
        false,
      );
      assert.equal(
        isCodingSession(hostCtx, {
          agent: {
            ctx: makeAgentCtx('standard', undefined),
            session: { header: { cwd: path.resolve('/projects/acme/data/whale/app') } },
          },
        }),
        true,
      );
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
    }
    // Bots via `dsh-bots:*` presentation owner
    for (const owner of ['dsh-bots:home', 'dsh-bots:chat', 'dsh-bots:group-member', 'dsh-bots:work', 'dsh-bots:automation']) {
      assert.equal(
        isCodingSession(hostCtx, {
          agent: {
            ctx: makeAgentCtx('standard', undefined),
            session: { header: { cwd: '/work/app', presentation: { owner } } },
          },
        }),
        false,
        `expected presentation owner "${owner}" excluded`,
      );
    }
    // guest-readonly
    assert.equal(
      isCodingSession(hostCtx, {
        agent: {
          ctx: makeAgentCtx('standard', undefined),
          session: { header: { cwd: '/work/app', guestReadonly: true } },
        },
      }),
      false,
    );
  });
});
