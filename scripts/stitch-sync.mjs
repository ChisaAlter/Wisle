#!/usr/bin/env node
/**
 * Wisle -> Stitch Loop custom data stream sync CLI.
 *
 * Usage:
 *   node scripts/stitch-sync.mjs --dry-run
 *   node scripts/stitch-sync.mjs
 *   node scripts/stitch-sync.mjs --stream=quality-qa,github-ci --mode=rolling
 *   node scripts/stitch-sync.mjs --upload-file=work/mutation/report.json --dry-run
 */

import {
  collectGithubCi,
  collectQualityQa,
  collectRuntimeDiagnostics,
  collectUsageSessions,
} from './stitch-sync/collectors.mjs';
import {
  handleUploadFile,
  listRemoteContexts,
  parsePositiveInt,
  publishContext,
  readLocalSyncState,
  readRepoMetadata,
  resolveWorkspaceId,
  writeLocalSyncState,
} from './stitch-sync/common.mjs';

/**
 * @typedef {'quality-qa' | 'github-ci' | 'runtime-diagnostics' | 'usage-sessions'} StreamName
 * @typedef {import('./stitch-sync/common.mjs').SyncOptions} SyncOptions
 * @typedef {import('./stitch-sync/common.mjs').PublishResult} PublishResult
 */

/** @type {readonly StreamName[]} */
const ALL_STREAMS = ['quality-qa', 'github-ci', 'runtime-diagnostics', 'usage-sessions'];
const DEFAULT_REPOS = ['ChisaAlter/Wisle', 'ChisaAlter/Wisle-Site', 'ChisaAlter/Wisle-Cloud'];
/** @type {Record<StreamName, (options: SyncOptions, repoMeta: import('./stitch-sync/common.mjs').RepoMetadata) => Promise<{ payload: import('./stitch-sync/common.mjs').ContextPayload; summary: Record<string, unknown> }>>} */
const COLLECTOR_BY_STREAM = {
  'quality-qa': collectQualityQa,
  'github-ci': collectGithubCi,
  'runtime-diagnostics': collectRuntimeDiagnostics,
  'usage-sessions': collectUsageSessions,
};

function printHelp() {
  console.log(`Wisle Stitch Loop 数据流同步脚本

用法:
  node scripts/stitch-sync.mjs [选项]

选项:
  --stream=<list>          数据流列表：all | quality-qa | github-ci | runtime-diagnostics | usage-sessions (默认: all)
  --dry-run                仅采集并用 stitch --dry-run 校验，不写入云端
  --mode=<rolling|append>  rolling=原地刷新已有上下文(默认), append=每次新建切片
  --expire-days=<N>        上下文过期天数 (默认: 30)
  --env=<name>             环境标注 (默认: WISLE_STITCH_ENV 或 local)
  --workspace=<id>         显式指定 Stitch 工作区 ID (默认读取 .stitch.json 或 STITCH_WORKSPACE)
  --repos=<list>           GitHub 仓库列表 (默认: ${DEFAULT_REPOS.join(',')})
  --with-eval              在 quality-qa 中附加运行离线 scripts/eval-harness.mjs 摘要
  --upload-file=<path>     上传单个本地文件到工作区 (封装 stitch upload file，遵循 --dry-run)
  --upload-name=<name>     配合 --upload-file 指定显示名称
  --upload-desc=<text>     配合 --upload-file 指定说明
  --json                   输出结构化 JSON 结果
  -h, --help               显示帮助`);
}

/** @param {string[]} tokens @returns {StreamName[]} */
function resolveStreams(tokens) {
  if (tokens.length === 0 || tokens.includes('all')) return [...ALL_STREAMS];
  const valid = new Set(/** @type {readonly string[]} */ (ALL_STREAMS));
  /** @type {StreamName[]} */
  const chosen = [];
  for (const token of tokens.map((t) => t.trim()).filter(Boolean)) {
    if (!valid.has(token)) {
      throw new Error(`Unknown stream "${token}". Valid: ${ALL_STREAMS.join(', ')}`);
    }
    const stream = /** @type {StreamName} */ (token);
    if (!chosen.includes(stream)) chosen.push(stream);
  }
  return chosen;
}

/** @param {string} key @param {string} value @param {Omit<SyncOptions, 'streams'>} state */
function applyKeyValueFlag(key, value, state) {
  /** @type {Record<string, () => void>} */
  const handlers = {
    stream: () => {
      state.streamTokens.push(...value.split(','));
    },
    mode: () => {
      const val = value.trim();
      if (val !== 'rolling' && val !== 'append') {
        throw new Error(`Invalid --mode value: ${val} (expected rolling or append)`);
      }
      state.mode = val;
    },
    'expire-days': () => {
      state.expireDays = parsePositiveInt(value, 30);
    },
    env: () => {
      state.environment = value.trim() || state.environment;
    },
    workspace: () => {
      state.workspace = value.trim() || undefined;
    },
    repos: () => {
      state.repos = value.split(',').map((s) => s.trim()).filter(Boolean);
    },
    'upload-file': () => {
      state.uploadFile = value.trim();
    },
    'upload-name': () => {
      state.uploadName = value.trim();
    },
    'upload-desc': () => {
      state.uploadDesc = value.trim();
    },
  };
  const handler = handlers[key];
  if (!handler) throw new Error(`Unknown argument: --${key}`);
  handler();
}

/** @param {string[]} argv @returns {SyncOptions} */
function parseArgs(argv) {
  /** @type {Omit<SyncOptions, 'streams'>} */
  const state = {
    streamTokens: [],
    dryRun: false,
    mode: 'rolling',
    expireDays: 30,
    environment: process.env.WISLE_STITCH_ENV?.trim() || 'local',
    workspace: process.env.STITCH_WORKSPACE?.trim() || undefined,
    repos: [...DEFAULT_REPOS],
    withEval: false,
    uploadFile: undefined,
    uploadName: undefined,
    uploadDesc: undefined,
    jsonOutput: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else if (arg === '--dry-run') state.dryRun = true;
    else if (arg === '--with-eval') state.withEval = true;
    else if (arg === '--json') state.jsonOutput = true;
    else if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      applyKeyValueFlag(arg.slice(2, eq), arg.slice(eq + 1), state);
    } else if (arg.startsWith('--') && argv[i + 1]) {
      applyKeyValueFlag(arg.slice(2), argv[++i], state);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { ...state, streams: resolveStreams(state.streamTokens) };
}

/** @param {string} workspace @param {'rolling' | 'append'} mode @returns {Promise<Map<string, string>>} */
async function buildRemoteIndex(workspace, mode) {
  /** @type {Map<string, string>} */
  const remoteBySource = new Map();
  if (mode !== 'rolling') return remoteBySource;
  const remoteContexts = await listRemoteContexts(workspace);
  for (const item of remoteContexts) {
    if (item.dataSource && item.id && !remoteBySource.has(item.dataSource)) {
      remoteBySource.set(item.dataSource, item.id);
    }
  }
  return remoteBySource;
}

/** @param {SyncOptions} options @param {string} workspace @param {PublishResult[]} results @param {boolean} allOk */
function printSummary(options, workspace, results, allOk) {
  if (options.jsonOutput) {
    console.log(
      JSON.stringify(
        { ok: allOk, workspace, mode: options.mode, dryRun: options.dryRun, results },
        null,
        2,
      ),
    );
    return;
  }
  console.log(
    `[wisle stitch-sync] workspace=${workspace} mode=${options.mode} dryRun=${String(options.dryRun)}`,
  );
  for (const r of results) {
    console.log(
      `  - ${r.ok ? 'OK' : 'FAIL'} ${r.stream} (${r.dataSource}) action=${r.action} id=${r.contextId ?? '-'} bytes=${r.payloadBytes} summary=${JSON.stringify(r.summary)}`,
    );
    if (r.error) console.error(`    error: ${r.error}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workspace = await resolveWorkspaceId(options.workspace);
  if (options.uploadFile) {
    await handleUploadFile(workspace, options);
    return;
  }

  const [repoMeta, localState, remoteBySource] = await Promise.all([
    readRepoMetadata(),
    readLocalSyncState(workspace),
    buildRemoteIndex(workspace, options.mode),
  ]);

  const collected = await Promise.all(
    options.streams.map((stream) => COLLECTOR_BY_STREAM[stream](options, repoMeta)),
  );
  const results = [];

  for (const item of collected) {
    const knownId =
      options.mode === 'rolling'
        ? localState.contexts[item.payload.dataSource]?.contextId ??
          remoteBySource.get(item.payload.dataSource)
        : undefined;
    const result = await publishContext({
      workspace,
      payload: item.payload,
      existingContextId: knownId,
      dryRun: options.dryRun,
      summary: item.summary,
    });
    results.push(result);
    if (!options.dryRun && result.ok && result.contextId) {
      localState.contexts[item.payload.dataSource] = {
        contextId: result.contextId,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  if (!options.dryRun && results.some((r) => r.ok)) {
    await writeLocalSyncState(localState);
  }

  const allOk = results.every((r) => r.ok);
  printSummary(options, workspace, results, allOk);
  if (!allOk) process.exit(1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
