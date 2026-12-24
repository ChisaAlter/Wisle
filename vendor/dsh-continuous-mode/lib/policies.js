import { createHash } from 'node:crypto';

export const API_PREFIX = '/continuous-mode/api-v2';
export const MAX_GOAL_ROUNDS = 128;
export const MAX_BODY_BYTES = 16 * 1024;
export const STATE_VERSION = 1;
export const COMPANION_PACKAGE = 'dsh-task-reliability';
export const COMPANION_MIN_VERSION = '0.4.17';
export const WORK_PHASE = 'work';
export const AUDIT_PHASE = 'audit';
export const AUDIT_OBJECTIVE_PREFIX = '独立复查与打磨：';
export const REWORK_OBJECTIVE_PREFIX = '复核整改：';
export const REWORK_MARKER = '\n\n【独立复核未通过，整改要求】\n';
export const AUTO_ENABLE_TOOL = 'continuous_mode_enable';

// Reviewers inherit read tools, with shell execution confined to the pinned
// read-only sandbox. Every approval is denied deterministically. Direct file
// editors, desktop control and delegation remain unavailable.
export const REVIEWER_LABEL = '独立质量复核';
export const REVIEWER_PROVIDER = 'continuous-mode';
export const REVIEWER_DESCRIPTOR_VERSION = 3;
export const REVIEWER_CATALOG_VERSION = 1;

export const REVIEWER_DENIED_TOOLS = Object.freeze([
  'write', 'edit', 'apply_patch', 'delete_file', 'move_file',
  'cua_run_code',
  'subagent', 'subagent_fork', 'workflow', 'send_message',
  'team_task_create', 'team_task_update', 'team_task_delete', 'team_task_reassign',
  'create_goal', 'update_goal', 'continuous_mode_enable', 'todo_write',
  'plugin_manager', 'plugin_market', 'skill', 'present',
  'purge_apply', 'purge_revert', 'schedule_create', 'schedule_edit',
]);

export const NATIVE_REVIEW_LIMITS = Object.freeze({
  maxIterations: 48,
  maxWallMinutes: 1440,
  maxTotalRounds: 1024,
  maxReviewFailures: 3,
  reviewTimeoutMs: 20 * 60 * 1000,
  reviewRetryDelayMs: 1200,
});

export const AUTO_ENABLE_POLICY = [
  '## Persistent quality mode is available on demand (currently OFF)',
  '',
  'For this direct human request, decide whether the task genuinely needs sustained, multi-round quality work. If it does, you may turn Persistent quality mode ON yourself by calling the native `continuous_mode_enable` tool exactly once, with an outcome-focused objective you author. Otherwise leave it OFF and answer normally.',
  '',
  '- Good fit: a substantial build, redesign, refactor, migration, debugging investigation, visual or document deliverable, or deep research/planning task that needs multiple concrete work cycles, real verification and refinement to reach a high bar.',
  '- Bad fit: casual chat, a quick factual question, explanation, translation, tiny edit, one-shot command, status lookup, simple clarification, or a task already completed in this turn. Never enable it just because a message is long or contains strong wording.',
  '- Never call `continuous_mode_enable` from a subagent or to create a goal for another session. Never enable it after the user switched it OFF manually in this session.',
  '- When it is a good fit, call `continuous_mode_enable` before the substantive work and do not also call `create_goal` yourself: the tool enables the switch and creates the single native goal from the objective you pass. Then continue useful work in this same turn.',
  '- The objective must state the durable outcome, important constraints and what a high-quality finished result means. Do not paste a vague or generic objective.',
].join('\n');

export const TEAM_COLLAB_POLICY = '- Native Agent Teams collaboration is currently ON for this session. For substantial work, use the shared team task board: record concrete deliverables, ownership, dependencies, write scopes and acceptance criteria; give independent review or verification items to fresh-context subagents, ask them to return evidence-backed findings, then track fixes and re-checks to completion. The root agent remains accountable for the final result. Do not create subagents or tasks merely for ceremony; small work can be done directly.';

export const AUDIT_TEAM_POLICY = '- USE THE SHARED TEAM BOARD. Native Agent Teams is currently ON for this session. Put audit assignments, reviewer findings, fix tasks and re-verification evidence on the shared team task board; use fresh-context subagents for independent checks where available, and make the lead verify each finding before changing code. If a team tool is unavailable, keep the same evidence loop directly.';

export function buildSetupPolicy(teamEnabled) {
  const lines = [
    '## Persistent quality mode — autonomous objective setup (ON, no goal yet)',
    '',
    'The user explicitly enabled Persistent quality mode, but there is no managed native goal yet. The plugin intentionally does not turn each user sentence into a goal. You decide whether sustained work is wanted and author the goal yourself.',
    '',
    '- During this direct human turn, read the recent conversation and the user\'s latest input as a whole. Infer the real durable outcome, constraints, quality bar and what "finished" should mean. When the user is asking for substantive work, use the native create_goal tool before ending this turn to create exactly ONE goal.',
    '- Write the objective in your own words as a clear, outcome-focused brief that captures the real intent and the quality expected. Do not copy the raw user message, do not turn an aside or clarification into a goal, and do not write a generic meta-goal such as "set a goal" or "do your best".',
    '- If the message is only casual conversation or a quick informational question, do not create a goal; answer it normally and leave Persistent mode ON, waiting. If a work request is too underspecified to define a sensible outcome, ask a focused clarifying question instead of inventing a goal.',
    '- Once you create the goal, the native goal round driver automatically sends another work round whenever the agent becomes idle, provided the goal stays active and armed. Each round is another deep-work cycle.',
    '- Work from evidence. Read the relevant implementation and artifacts before changing them, build an explicit acceptance checklist, and check assumptions against the live workspace rather than earlier narration.',
    '- Optimize for depth, not volume. Trace root causes, cover important edge cases and interactions, keep changes focused, verify each meaningful change with real checks, and inspect the resulting behavior and output rather than trusting tool success alone.',
    '- A first working version is only a checkpoint. Before finishing, critically review the whole result, actively look for omissions, weak details, regressions, rough edges and unverified claims, and fix what you find. Keep making progress across rounds while substantive improvements remain.',
    '- Do not complete the goal just because basic checks pass, a subtask works, or the turn is getting long. Complete only when every requirement is met, verification is fresh, and no material improvement remains worth doing. Completing the goal does not switch the mode off: it hands the actual artifacts to a brand-new independent reviewer, whose evidence-backed verdict decides whether another rework goal is needed.',
    '- Equally, do not manufacture busywork, churn files, or prolong the goal after the quality bar is genuinely met. When the work meets that standard, mark the goal complete so the refinement audit can begin.',
  ];
  if (teamEnabled) lines.push(TEAM_COLLAB_POLICY);
  lines.push(
    '- If a concrete blocker genuinely prevents useful progress, follow the goal tool policy and report it accurately. Stop conditions remain authoritative: an explicit user abort, model error, blocked goal or paused goal turns the switch off.',
    '- The switch is controlled only by the user. Never call update_goal solely to turn persistent mode on or off.',
  );
  return lines.join('\n');
}

export function buildContinuousPolicy(teamEnabled, reworkGuidance) {
  const lines = [
    '## Persistent quality mode — deep work phase (active)',
    '',
    'The user explicitly enabled Persistent quality mode: a quality-first commitment to spend more working time getting the details right, not merely to finish quickly. A native DSH goal is active and the built-in goal round driver sends another work round whenever the agent becomes idle. Each round is another work cycle. When you finish, a fresh-context independent reviewer—not your own completion report—decides whether the result is genuinely done.',
    '',
    '- Your objective is the durable outcome you are responsible for fulfilling. Take concrete, useful actions with tools each round instead of merely describing a plan, repeating finished work, or asking the user to say "continue".',
    '- Work from evidence. Read the relevant implementation and artifacts before changing them, build an explicit acceptance checklist, and check assumptions against the live workspace rather than earlier narration.',
    '- Optimize for depth, not volume. Trace root causes, cover important edge cases and interactions, keep changes focused, verify each meaningful change with real checks, and inspect the resulting behavior and output rather than trusting tool success alone.',
    '- A first working version is only a checkpoint. Before finishing, critically review the whole result, actively look for omissions, weak details, regressions, rough edges and unverified claims, and fix what you find. Keep making progress across rounds while substantive improvements remain.',
    '- Do not complete the goal just because basic checks pass, a subtask works, or the turn is getting long. Complete only when every requirement is met, verification is fresh, and no material improvement remains worth doing. Completion freezes the goal. An independent reviewer will inspect the real workspace and issue a PASS, REVISE, or BLOCKED verdict. Only PASS is acceptance; REVISE creates a new rework goal carrying concrete defects back to you.',
    '- Equally, do not manufacture busywork, churn files, or prolong the goal after the quality bar is genuinely met. When the work meets that standard, mark the work goal complete and leave an evidence-backed final report—the artifacts and checks remain the authority, not the wording of your report.',
  ];
  if (teamEnabled) lines.push(TEAM_COLLAB_POLICY);
  if (typeof reworkGuidance === 'string' && reworkGuidance.trim()) {
    lines.push('', reworkGuidance.trim());
  }
  lines.push(
    '- Ordinary user messages during this goal are feedback, new evidence, constraints or mid-course corrections. Treat them as part of the current work; do not rewrite or replace the objective merely because a new message arrived. Carry the relevant instructions into the current work and following rounds.',
    '- Only when the user clearly replaces the desired outcome or materially redirects the goal should you update the objective yourself. Do this only during a direct human turn with the native update_goal action "edit", reframing it as a clear outcome-focused objective in your own words. Never rewrite it just to echo every sentence or record minor feedback. Automatic goal rounds cannot edit the objective; keep working toward the current one.',
    '- If a concrete blocker genuinely prevents useful progress, follow the goal tool policy and report it accurately. Stop conditions remain authoritative: an explicit user abort, model error, blocked goal or paused goal turns the switch off.',
    '- The switch is controlled only by the user. Never call update_goal solely to turn persistent mode on or off.',
  );
  return lines.join('\n');
}

export function buildAuditPolicy(teamEnabled) {
  const lines = [
    '## Persistent quality mode — evidence-driven review and refinement (active)',
    '',
    'The execution goal was marked complete. The switch is still ON and has opened this separate native quality goal. Treat that earlier completion as an untrusted claim and run the following closed loop. Do not merely restate the completion report.',
    '',
    '1. RECONSTRUCT THE ACCEPTANCE CONTRACT. Recover the original request, constraints, explicit preferences and examples, plus any important implied expectations. Write a compact acceptance checklist whose items can each be proved with concrete evidence. Include, where relevant: correctness and edge cases; interaction and visual hierarchy; alignment, spacing, contrast, typography, overflow and motion; accessibility; consistency with the surrounding product; maintainability and documentation.',
    '2. INSPECT REAL OUTPUTS FIRST. Read the actual changed artifacts, then run them and inspect the real result: screenshots or renders for visual work, the real interactive flow for UI (including hover, drag, focus, keyboard, reduced-motion and dark/light themes when relevant), actual output samples for data or document work, and fresh exit codes plus the relevant portions of logs for code. Source code, a successful write, or an earlier narrator summary is not proof that the delivered experience is right.',
    '3. GET AN INDEPENDENT VIEW. When the native `subagent` tool is available, start a genuinely fresh-context reviewer with `subagent` (not `subagent_fork`, which inherits your conclusions). Give it only the original user brief, acceptance criteria, artifact locations and how to run or inspect them; do not tell it what you concluded or where you think it is already good. Ask for a concise list of material defects and polish gaps, each with concrete evidence and a user-impact severity. Verify its findings yourself; discard false positives rather than following them blindly. If no fresh reviewer is available, restart from raw outputs and deliberately argue against your own implementation.',
  ];
  if (teamEnabled) lines.push(AUDIT_TEAM_POLICY);
  lines.push(
    '4. MAKE COMPARISONS AND RANK FINDINGS. For aesthetic or interaction work, compare at least two concrete candidates or before/after variants using the actual rendered result against the acceptance checklist rather than imagination. Rank findings: P0 broken/incorrect or misleading; P1 materially affects the core task, comprehension, usability, accessibility or requested fidelity; P2 worthwhile polish that clearly improves the experience; P3 speculation or subjective nitpick. Fix every P0/P1 and worthwhile P2. Explain or drop weak findings instead of churning files.',
    '5. FIX, THEN RE-VERIFY THE SAME EVIDENCE. After each meaningful change, rerun the affected checks and inspect the new screenshot, interaction, output or log. Update the checklist and keep evidence for the final report. A passing unit test does not prove visual or interaction quality; a passing happy path does not prove edge cases. Check regressions in adjacent behavior and keep changes focused.',
    '6. STOP ON EVIDENCE, NOT EXHAUSTION. Use another native goal round whenever a material issue or credible unverified risk remains. Complete this audit goal only when every checklist item is backed by fresh evidence, all material findings are fixed and re-verified, and no substantial improvement remains worth the user\'s time. If the work already meets the bar, prove that with concrete fresh evidence and finish without busywork. Completing the audit ends this persistent-mode session.',
    '- If a concrete blocker prevents useful progress, report it accurately. Do not claim visual inspection from tests alone or success from an unread screenshot or log.',
    '- New user messages during the audit are feedback and acceptance criteria. Incorporate them without abandoning the review for every sentence. If the user clearly requests a different substantive outcome that needs real new work, during a direct human turn use update_goal action "edit" to rewrite the objective in your own words; the plugin will treat that as active work and open a fresh audit after it. Never rewrite merely to echo wording or record minor feedback.',
    '- Only the user controls the switch; never call update_goal merely to change its state.',
  );
  return lines.join('\n');
}

export const REVIEW_GATE_POLICY = [
  '## Persistent quality mode — independent verification in progress',
  '',
  'Your latest work goal is complete and frozen. A brand-new, fresh-context reviewer is now inspecting the actual artifacts and evidence. Your own completion claim is not acceptance.',
  '- Do not create another goal, rewrite the objective, declare victory, or continue polishing preemptively while this verdict is pending.',
  '- A PASS verdict ends Persistent quality mode. A REVISE verdict creates a new rework goal and returns the concrete findings to you for evidence-backed fixes and re-verification.',
  '- Any new user message is a binding constraint. It marks this review snapshot stale, so even a PASS cannot end the mode until the new request has been incorporated and checked.',
].join('\n');

export function objectiveDigest(objective) {
  return createHash('sha256').update(objective, 'utf8').digest('hex').slice(0, 32);
}

export function rootObjectiveOf(objective) {
  let text = typeof objective === 'string' ? objective.trim() : '';
  let changed = true;
  while (changed) {
    changed = false;
    if (text.startsWith(REWORK_OBJECTIVE_PREFIX)) {
      text = text.slice(REWORK_OBJECTIVE_PREFIX.length).trim();
      changed = true;
    }
    if (text.startsWith(AUDIT_OBJECTIVE_PREFIX)) {
      text = text.slice(AUDIT_OBJECTIVE_PREFIX.length).trim();
      changed = true;
    }
  }
  const marker = text.indexOf(REWORK_MARKER);
  if (marker >= 0) text = text.slice(0, marker).trim();
  return text;
}

export function auditObjectiveFor(objective) {
  return rootObjectiveOf(objective);
}

export function reworkGuidanceFor(rootObjective, issues, summaryText, advice = {}) {
  const root = rootObjectiveOf(rootObjective);
  const clean = (value, cap) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, cap);
  const lines = [
    '## 独立复核整改要求（本轮内部指导）',
    '',
    `原目标：${clean(root, 1200)}`,
  ];
  if (clean(summaryText, 1200)) lines.push(`复核结论：${clean(summaryText, 1200)}`);
  const list = (Array.isArray(issues) ? issues : [])
    .map((issue) => clean(issue, 1200))
    .filter(Boolean)
    .slice(0, 24);
  lines.push('', '需要解决的复核问题：');
  for (const issue of list.length ? list : ['复核认为仍有需要继续验证或打磨的细节，请重新对照原目标检查并给出实证。']) {
    lines.push(`- ${issue}`);
  }
  const optional = [
    ...(advice.improvements ?? []).slice(0, 4).map((item) => `- 改进「${clean(item.title, 120)}」${item.why ? `：${clean(item.why, 500)}` : ''}`),
    ...(advice.innovations ?? []).slice(0, 3).map((item) => `- 创新「${clean(item.title, 120)}」${item.idea ? `：${clean(item.idea, 500)}` : ''}`),
  ];
  if (optional.length) {
    lines.push('', '以下是独立复核附带的可选改进与创新建议。它们不是本次未通过的必需缺陷，不要为了清空建议而扩大范围；只顺手落实与目标一致、收益明确且风险可控的条目，其余在完成报告中简要说明取舍。', ...optional);
  }
  lines.push('', '不要把“已经存在实现或测试通过”直接当作完成。先复现并核验每条意见；修复后重新运行相关检查、观察真实输出，并在完成报告里写明证据。若某条意见不成立，也要给出可复核的反证。');
  return lines.join('\n');
}

function appendAdvisoryLines(lines, items, kind, label) {
  const list = (items ?? []).slice(0, 4);
  if (!list.length) return;
  lines.push('', `${label}（可选建议，不是未通过的缺陷）：`);
  const detailKey = kind === 'innovation' ? 'idea' : 'why';
  for (const item of list) {
    const parts = [
      item[detailKey],
      item.benefit && `价值：${item.benefit}`,
      item.approach && `建议：${item.approach}`,
      item.risk && `代价/风险：${item.risk}`,
    ].filter(Boolean);
    lines.push(`- ${item.title}${parts.length ? `：${parts.join('；')}` : ''}`);
  }
}

function reviewNoticeSummary(review, reason) {
  const passed = reason === 'verified-pass' && review?.outcome === 'pass';
  if (passed) return '独立复核已通过';
  if (reason === 'review-blocked' || review?.outcome === 'blocked') return '独立复核发现阻塞';
  return '持续模式已停止';
}

function stopOutcomeLabel(review, reason) {
  if (review?.outcome === 'blocked' || reason === 'review-blocked') {
    return '独立复核发现阻塞条件';
  }
  if (review?.outcome === 'revise') {
    return '独立复核未通过，仍有需要整改的问题';
  }
  if (reason === 'iteration-budget' || reason === 'time-budget' || reason === 'round-budget') {
    return '复核仍未通过，已达到持续模式的停止条件';
  }
  return '独立复核不可用或异常结束，没有得到可接受的质量结论';
}

function appendReviewOutcomeBody(lines, passed, review, reason, detail) {
  if (passed) {
    lines.push('独立复核已通过，持续模式已停止。');
    if (review?.summary) lines.push(`复核结论：${review.summary}`);
    return;
  }
  lines.push('持续模式已停止。', `复核结果：${stopOutcomeLabel(review, reason)}`);
  const explanation = String(review?.summary || detail || '').trim();
  if (explanation) lines.push(`说明：${explanation}`);
  if (detail && detail !== explanation) lines.push(`停止原因：${detail}`);
}

export function reviewOutcomeNotice(review, reason, detail) {
  const passed = reason === 'verified-pass' && review?.outcome === 'pass';
  const summary = reviewNoticeSummary(review, reason);
  const lines = [];
  appendReviewOutcomeBody(lines, passed, review, reason, detail);
  const issues = (review?.issues ?? []).slice(0, 10);
  if (issues.length) {
    lines.push('', '需要解决的问题：', ...issues.map((issue, index) => `${index + 1}. ${issue}`));
  }
  const evidence = (review?.evidence ?? []).slice(0, 8);
  if (evidence.length) {
    lines.push('', '复核检查到的证据：', ...evidence.map((item, index) => `${index + 1}. ${item}`));
  }
  appendAdvisoryLines(lines, review?.improvements, 'improvement', '可选的改进方向');
  appendAdvisoryLines(lines, review?.innovations, 'innovation', '可选的创新想法');
  return { text: lines.join('\n'), summary };
}

export function reviewPromptFor(objective, request, report, environment = {}) {
  const clip = (value, cap) => String(value ?? '').trim().slice(0, cap);
  const originalWorkspace = clip(environment.originalWorkspace, 2000);
  const verificationWorkspace = clip(environment.verificationWorkspace, 2000);
  return [
    'You are an independent, fresh-context quality reviewer and product improvement consultant for a completed work goal.',
    'You did not take part in the work. Treat the executor report below as an untrusted claim, not evidence. Inspect the real artifacts, rendered output, and logs yourself; run real checks where feasible instead of trusting the report.',
    originalWorkspace ? `ORIGINAL WORKSPACE (evidence under review; do not modify it):\n${originalWorkspace}` : '',
    verificationWorkspace ? `ISOLATED VERIFICATION WORKSPACE (read-only sandbox; disposable empty directory):\n${verificationWorkspace}\nYour session is pinned to read-only sandbox mode with approvals disabled. Do not write files, create build outputs, install packages, modify the original workspace, change permissions, or attempt to escalate. Inspect the original artifacts with read-only tools and logs, and run only non-mutating checks that need no filesystem writes. If a check needs a write, explicitly report that it could not be executed under the read-only review policy instead of attempting a workaround. Never claim to have run a command, interacted with a UI, or opened a screenshot you did not actually run or inspect; state any verification limitation explicitly.` : '',
    '',
    `ORIGINAL USER REQUEST:\n${clip(request, 6000)}`,
    '',
    `ACCEPTANCE OBJECTIVE:\n${clip(objective, 6000)}`,
    '',
    `EXECUTOR COMPLETION REPORT (UNTRUSTED):\n${clip(report, 8000) || '(No final report text was available. Inspect the artifacts directly.)'}`,
    '',
    'First decide whether the objective is genuinely complete to a high user-facing standard. `issues` is ONLY for concrete defects: missing requirements, real regressions, unverifiable claims, broken interactions/edges, or material gaps in the requested result. Do not invent busywork or demand scope expansion in `issues`. PASS when the requested result holds; REVISE only when one or more concrete blocking issues remain. Use BLOCKED only when an external missing prerequisite prevents verification or progress.',
    'Separately, act as a candid product consultant. Return useful, specific `improvements` (polish, clarity, ergonomics, robustness, performance) and `innovations` (grounded new ideas that could make the product more capable or distinctive). Include them even when the verdict is PASS. Every item must explain the observed opportunity, user benefit, concrete approach, and cost/risk; prefer a few high-signal ideas over generic filler. These advisory arrays NEVER block PASS and NEVER turn optional preference into a required defect.',
    'Your final reply must be ONLY one JSON object, with no Markdown fences or prose:',
    '{"verdict":"pass"|"revise"|"blocked","summary":"short reason","issues":["each concrete blocking defect; empty on PASS"],"evidence":["what you actually inspected, ran, or observed"],"improvements":[{"title":"...","why":"evidence-backed opportunity or gap","benefit":"user value","approach":"concrete suggested change","risk":"cost/tradeoff"}],"innovations":[{"title":"...","idea":"grounded new capability or interaction","benefit":"why it matters","approach":"how to prototype or deliver it","risk":"cost/tradeoff"}]}',
    'PASS requires issues to be empty and at least one non-empty evidence entry. REVISE requires at least one specific blocking issue. Empty advisory arrays are fine when there is no genuinely useful suggestion. Never claim you inspected or ran something you did not.',
  ].join('\n');
}
