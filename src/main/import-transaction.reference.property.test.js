'use strict';

/**
 * ============================================================================
 * 导入事务崩溃恢复语义规格（独立于实现，从用户可观察承诺出发）
 * ============================================================================
 *
 * 背景：
 *   目录导入事务通过 `<dest>.import-tmp-<opId>`（暂存目录）、
 *   `<dest>.import-bak-<opId>`（旧目标备份目录）与
 *   `<dest>.import-txn-<opId>`（单操作 JSON 日志）实现原子目录替换。
 *   正常流程：复制新内容到 tmp -> 写日志 staged -> 写日志 replacing ->
 *   （若 dest 存在则 dest -> bak）-> tmp -> dest -> 写日志 committed ->
 *   删除 bak -> 删除 txn。
 *   崩溃可能发生在上述任意一步，或磁盘因异常/外部干预处于任意状态。
 *
 * 恢复入口：
 *   - 异步单目标入口：`recoverImportTransactions(dest, opts)`
 *   - 同步整树扫描入口：`reconcileImportTransactionsSync(sweepRoot, opts)`
 *
 * 用户可观察承诺（本规格不引用、不照抄被测实现中的任何决策函数）：
 *
 * 1. 零数据丢失（原子保留完整副本）
 *    - 事务开始前 dest 若已有旧数据（OLD），崩溃恢复后 dest 必须完整保留
 *      OLD 或 NEW 二者之一的精确字节（目录树结构与每个文件字节完全一致），
 *      绝不允许删除磁盘上唯一存活的数据副本。
 *    - 事务开始前 dest 若不存在，恢复后 dest 要么保持不存在（未提交），
 *      要么完整落盘为 NEW（已完成提交）。
 *    - 若日志声称进入替换/提交阶段，但磁盘上没有任何可恢复的目标或备份副本，
 *      不得静默宣称恢复成功，也不得删除可能仅存的 tmp，必须报 pending 阻塞。
 *
 * 2. 默认拒绝的权限与信任边界（Fail-Closed）
 *    所有校验失败均通过返回 `pending`（并触发 `onPending`）报告，不抛未捕获异常，
 *    且 `recovered` 为空、`removedTmp` 为空、磁盘上所有目录与字节保持原样：
 *    - 日志损坏 / 非 JSON 对象 / `version !== 1` -> pending(`unreadable-journal`)。
 *    - 未提供 `allowedOpIds`、空集合、或 `journal.opId` 不在集合中 ->
 *      pending(`unregistered-journal`)。
 *    - 未提供 `allowedTxnDests`、缺少该 `opId` 键、值为非字符串/空串、
 *      或与 `journal.dest` 不一致 -> pending(`unbound-destination`)。
 *    - 信任边界违规（`journal.opId` 与文件名不符、`dest`/`tmp`/`bak` 越出扫描根或
 *      经联接点/符号链接逃逸、`tmp`/`bak` 不是 `<dest>.import-{tmp,bak}-<opId>` 同级路径、
 *      日志物理位置不在 `dest` 父目录、或异步入口 `journal.dest !== root`）->
 *      pending(`untrusted-journal`)。
 *
 * 3. 无日志遗留目录保护与有日志归属互斥
 *    - 磁盘上存在没有同目录配对 `<dest>.import-txn-<id>` 日志文件的
 *      `<dest>.import-tmp` / `<dest>.import-tmp-<id>` /
 *      `<dest>.import-bak` / `<dest>.import-bak-<id>` 目录时，
 *      它们可能是旧版崩溃后唯一的数据副本，必须原样保留并报告
 *      `pending`（`opId: 'legacy:<目录名>'`）。
 *    - 反之，若 `<dest>.import-tmp-<opId>` 或 `<dest>.import-bak-<opId>`
 *      同目录存在对应的 `<dest>.import-txn-<opId>`，该目录归属于该日志事务，
 *      绝不能同时被误报为“无日志遗留（`legacy:...`）”，更不能在事务已恢复并删除
 *      `bak`/`tmp` 之后仍在 `pending` 中残留 `legacy:...` 条目。
 *
 * 4. 授权且可信日志的按阶段恢复语义
 *    - `staging` / `staged`（尚未开始替换 dest）：
 *      * 正常情况下 bak 不应存在。当 `bak` 不存在时：保留 `dest` 原样（存在保留原字节，
 *        不存在保持不存在）；若 `tmp` 存在则删除并记入 `removedTmp`；删除 `txn`；
 *        `opId` 记入 `recovered`。
 *      * 若 `bak` 异常存在（与“尚未开始替换”阶段矛盾）：绝不允许删掉 `txn`（及 `tmp`）
 *        却把 `bak` 孤立留在磁盘上并宣称干净恢复——那样不仅在 `dest` 缺失时令数据不可见，
 *        还会让二次恢复从“已恢复”翻转为“阻塞”（破坏幂等性）。此时必须 fail-closed：
 *        保留磁盘全部副本与 `txn` 不动，报 `pending` 阻塞。
 *    - `replacing`（`dest -> bak` 与 `tmp -> dest` 切换窗口）：
 *      * `dest` 缺失且 `tmp` 存在：完成提交（`tmp` 成为 `dest`，保留 `NEW` 字节）；
 *        若 `bak` 存在则删除；删除 `txn`；`opId` 记入 `recovered`（`tmp` 为重命名，不计入 `removedTmp`）。
 *      * `dest` 缺失、`tmp` 缺失、但 `bak` 存在：回滚恢复（`bak` 成为 `dest`，保留 `OLD` 字节）；
 *        删除 `txn`；`opId` 记入 `recovered`。
 *      * `dest` 存在：保留 `dest` 字节不变；清理 `bak`（若存在）与 `tmp`（若存在且计入 `removedTmp`）；
 *        删除 `txn`；`opId` 记入 `recovered`。
 *      * `dest`、`tmp`、`bak` 全缺失：无副本可恢复，fail-closed 保留 `txn`，
 *        报 `pending`（`all-copies-missing`）。
 *    - `committed`（已记录提交，可能尚未清理 bak/txn）：
 *      * `dest` 存在：保留 `dest` 字节不变；清理 `bak`（若存在）与 `tmp`（若存在且计入 `removedTmp`）；
 *        删除 `txn`；`opId` 记入 `recovered`。
 *      * `dest` 缺失但 `bak` 存在：绝不删除最后副本，将 `bak` 恢复为 `dest`（保留 `bak` 字节）；
 *        清理 `tmp`（若存在且计入 `removedTmp`）与 `txn`；`opId` 记入 `recovered`。
 *      * `dest` 缺失且 `bak` 缺失：无论 `tmp` 是否存在，都不得删除任何残留副本，
 *        fail-closed 保留磁盘原状，报 `pending`（`all-copies-missing`）。
 *    - `needsRecovery` / `rolledBack` / 其他未知或空状态：
 *      * fail-closed：保留磁盘全部副本与 `txn` 不动，报 `pending`（`reason = state || 'unknown'`）。
 *
 * 5. 清理完备性
 *    - 凡事务记入 `recovered`，其归属的 `<dest>.import-{tmp,bak,txn}-<opId>`
 *      在恢复后必须全部从磁盘清除。
 *
 * 6. 幂等性
 *    - 对恢复后的磁盘状态以相同授权参数再次执行恢复：
 *      * 磁盘目录树与全部文件字节零变化；
 *      * 第二次 `recovered` 与 `removedTmp` 必为空；
 *      * 第二次 `pending` 与第一次完全等价（干净恢复后二次仍为空，阻塞项保持稳定不新增也不消失）。
 *
 * 7. 同步与异步语义等价性
 *    - 同一目标目录的磁盘状态与授权参数下，异步 `recoverImportTransactions(dest, opts)`
 *      与同步 `reconcileImportTransactionsSync(parent, opts)` 的最终磁盘字节、`recovered`、
 *      `removedTmp` 及是否阻塞与 `pending` 集合必须一致（仅允许已知接口形态差异：
 *      同步 `pending` 条目额外携带 `path` 字段；无日志 `bak` 在异步 reason 为
 *      `unjournaled-backup-preserved`、同步为 `unjournaled-staging-preserved`）。
 *
 * 8. 隔离性（不干扰无关数据与隐藏目录边界）
 *    - 同目录下无关文件/目录的字节在恢复前后必须完全不变；
 *    - 同步整树扫描会进入 `.agent-presets`，但不会进入其他以 `.` 开头的隐藏目录。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const {
  recoverImportTransactions,
  reconcileImportTransactionsSync,
} = require('./import-transaction');
const { withOwnedTempDir } = require('../shared/fs-safe');
const { fuzzAssert } = require('../../scripts/lib/fuzz.cjs');

const TMP_SUFFIX = '.import-tmp';
const BAK_SUFFIX = '.import-bak';
const TXN_SUFFIX = '.import-txn';

const CRASH_RUNS = 24;
const MATRIX_RUNS = 24;
const MULTI_TARGET_RUNS = 14;

/**
 * @typedef {Record<string, Buffer>} DirTree
 */

/**
 * @typedef {object} LegacyExtra
 * @property {string} suffixKind - 'bare-tmp' | 'bare-bak' | 'orphan-tmp' | 'orphan-bak'
 * @property {string} extraId
 * @property {DirTree} tree
 */

/**
 * @typedef {object} SingleTargetSpec
 * @property {string} destName
 * @property {string} opId
 * @property {DirTree | null} destTree
 * @property {DirTree | null} tmpTree
 * @property {DirTree | null} bakTree
 * @property {null | {
 *   kind: 'valid' | 'invalid-json' | 'wrong-version' | 'null-json' | 'primitive-json',
 *   state: string,
 *   tamper: 'none' | 'opId-mismatch' | 'dest-outside-root' | 'dest-other-sibling' | 'tmp-wrong-name' | 'bak-wrong-name' | 'txn-wrong-dir',
 * }} txn
 * @property {'authorized' | 'omitted' | 'empty-set' | 'other-op' | 'missing-dest-map' | 'missing-dest-key' | 'non-string-dest' | 'wrong-dest'} auth
 * @property {LegacyExtra[]} legacyExtras
 * @property {DirTree} unrelatedTree
 */

// ---------------------------------------------------------------------------
// 文件系统树构造与全量字节快照辅助（纯测试夹具，不涉及恢复逻辑）
// ---------------------------------------------------------------------------

/**
 * 将 `DirTree`（相对路径 -> Buffer）写入磁盘目录。
 * @param {string} dir
 * @param {DirTree} tree
 */
function writeTree(dir, tree) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, buf] of Object.entries(tree)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
  }
}

/**
 * 递归读取目录内所有文件的精确字节；目录不存在返回 `null`。
 * 空目录返回 `{}`。
 * @param {string} dir
 * @returns {DirTree | null}
 */
function readTree(dir) {
  if (!fs.existsSync(dir)) return null;
  /** @type {DirTree} */
  const out = {};
  /** @param {string} current @param {string} prefix */
  const walk = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        out[rel] = fs.readFileSync(abs);
      }
    }
  };
  walk(dir, '');
  return out;
}

/**
 * 比较两个 `DirTree | null` 是否结构与字节完全一致。
 * @param {DirTree | null} actual
 * @param {DirTree | null} expected
 * @param {string} label
 */
function assertTreeEqual(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, `${label}: 期望目录不存在，但磁盘上存在`);
    return;
  }
  assert.notEqual(actual, null, `${label}: 期望目录存在，但磁盘上缺失`);
  const actualKeys = Object.keys(/** @type {DirTree} */ (actual)).sort();
  const expectedKeys = Object.keys(expected).sort();
  assert.deepEqual(actualKeys, expectedKeys, `${label}: 文件列表不一致`);
  for (const key of expectedKeys) {
    const aBuf = /** @type {DirTree} */ (actual)[key];
    const eBuf = expected[key];
    assert.equal(
      Buffer.compare(aBuf, eBuf),
      0,
      `${label}: 文件 ${key} 字节不一致（实际=${aBuf.toString('hex')}，期望=${eBuf.toString('hex')}）`,
    );
  }
}

/**
 * 对整个根目录下所有条目做递归字节快照，用于验证二次恢复零变动。
 * @param {string} root
 * @returns {{ dirs: string[], files: Record<string, string> }}
 */
function snapshotFullTree(root) {
  /** @type {string[]} */
  const dirs = [];
  /** @type {Record<string, string>} */
  const files = {};
  /** @param {string} current @param {string} prefix */
  const walk = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        dirs.push(rel);
        walk(abs, rel);
      } else if (entry.isFile()) {
        files[rel] = fs.readFileSync(abs).toString('hex');
      }
    }
  };
  walk(root, '');
  return { dirs, files };
}

/**
 * 规范化待处理列表用于跨实现/跨次比较（忽略顺序与同步模式附加的 `path`）。
 * @param {Array<{ opId: string, reason: string }>} pending
 * @returns {Array<{ opId: string, reason: string }>}
 */
function normalizePending(pending) {
  return pending
    .map((p) => ({ opId: p.opId, reason: p.reason }))
    .sort((a, b) => (a.opId === b.opId ? a.reason.localeCompare(b.reason) : a.opId.localeCompare(b.opId)));
}

/**
 * 计算额外无日志遗留目录的目录名及其所属类型（tmp 或 bak）。
 * @param {string} destName
 * @param {LegacyExtra} extra
 * @returns {{ name: string, kind: 'tmp' | 'bak' }}
 */
function legacyDirInfo(destName, extra) {
  if (extra.suffixKind === 'bare-tmp') return { name: `${destName}${TMP_SUFFIX}`, kind: 'tmp' };
  if (extra.suffixKind === 'bare-bak') return { name: `${destName}${BAK_SUFFIX}`, kind: 'bak' };
  if (extra.suffixKind === 'orphan-tmp') return { name: `${destName}${TMP_SUFFIX}-${extra.extraId}`, kind: 'tmp' };
  return { name: `${destName}${BAK_SUFFIX}-${extra.extraId}`, kind: 'bak' };
}

// ---------------------------------------------------------------------------
// 独立纯函数参考模型（严格按顶部规格编写，不调用任何被测实现）
// ---------------------------------------------------------------------------

/**
 * 单目标恢复语义的独立纯函数参考模型。
 *
 * 输入抽象磁盘状态与调用模式（'async' | 'sync'），输出：
 *   - 恢复后的抽象磁盘状态（可用于校验磁盘与递归计算二次恢复的幂等结果）
 *   - 期望的返回值 `{ recovered, pending, removedTmp }`
 *
 * @param {SingleTargetSpec} spec
 * @param {'async' | 'sync'} mode
 * @returns {{
 *   nextState: SingleTargetSpec,
 *   recovered: string[],
 *   pending: Array<{ opId: string, reason: string }>,
 *   removedTmp: boolean,
 * }}
 */
function referenceRecoverSingle(spec, mode) {
  const { destName, opId } = spec;
  let finalDest = spec.destTree;
  let finalTmp = spec.tmpTree;
  let finalBak = spec.bakTree;
  let finalTxn = spec.txn;
  /** @type {string[]} */
  const recovered = [];
  /** @type {Array<{ opId: string, reason: string }>} */
  const pending = [];
  let removedTmp = false;

  const hasTxnInParent = spec.txn !== null && spec.txn.tamper !== 'txn-wrong-dir';

  // 规则 2 & 4：若存在日志文件，先按权限/信任边界与阶段语义求值。
  // 异步入口仅扫描 dest 父目录，故 `txn-wrong-dir`（放在旁路子目录）在异步入口不可见，
  // 而在同步整树扫描中可见且应因物理路径不匹配被拒为 untrusted-journal。
  const txnVisible = spec.txn !== null && (mode === 'sync' || spec.txn.tamper !== 'txn-wrong-dir');
  if (txnVisible && spec.txn !== null) {
    const txn = spec.txn;
    if (txn.kind !== 'valid') {
      pending.push({ opId, reason: 'unreadable-journal' });
    } else if (spec.auth === 'omitted' || spec.auth === 'empty-set' || spec.auth === 'other-op') {
      pending.push({ opId, reason: 'unregistered-journal' });
    } else if (
      spec.auth === 'missing-dest-map'
      || spec.auth === 'missing-dest-key'
      || spec.auth === 'non-string-dest'
      || spec.auth === 'wrong-dest'
    ) {
      pending.push({ opId, reason: 'unbound-destination' });
    } else if (txn.tamper !== 'none') {
      pending.push({ opId, reason: 'untrusted-journal' });
    } else {
      // 授权且可信：按事务阶段执行用户可观察恢复语义。
      const { state } = txn;
      if (state === 'staging' || state === 'staged') {
        if (finalBak !== null) {
          // 规格 4A：staged/staging 阶段却存在 bak，与协议阶段矛盾，必须保守阻塞而非删 txn 留孤儿 bak。
          pending.push({ opId, reason: 'unexpected-backup-in-staging' });
        } else {
          if (finalTmp !== null) {
            finalTmp = null;
            removedTmp = true;
          }
          finalTxn = null;
          recovered.push(opId);
        }
      } else if (state === 'replacing') {
        if (finalDest === null && finalTmp === null && finalBak === null) {
          pending.push({ opId, reason: 'all-copies-missing' });
        } else if (finalDest === null && finalTmp !== null) {
          // 崩溃在 dest->bak 与 tmp->dest 之间（或新建目录刚入 replacing）：完成提交。
          finalDest = finalTmp;
          finalTmp = null;
          finalBak = null;
          finalTxn = null;
          recovered.push(opId);
        } else if (finalDest === null && finalBak !== null) {
          // tmp 丢失，仅剩旧备份：回滚恢复。
          finalDest = finalBak;
          finalBak = null;
          finalTxn = null;
          recovered.push(opId);
        } else {
          // dest 已在位：保留 dest 字节，清理所有事务残留。
          finalBak = null;
          if (finalTmp !== null) {
            finalTmp = null;
            removedTmp = true;
          }
          finalTxn = null;
          recovered.push(opId);
        }
      } else if (state === 'committed') {
        if (finalDest !== null) {
          finalBak = null;
          if (finalTmp !== null) {
            finalTmp = null;
            removedTmp = true;
          }
          finalTxn = null;
          recovered.push(opId);
        } else if (finalBak !== null) {
          // 目标丢失但备份尚存：绝不删最后副本，恢复 bak -> dest。
          finalDest = finalBak;
          finalBak = null;
          if (finalTmp !== null) {
            finalTmp = null;
            removedTmp = true;
          }
          finalTxn = null;
          recovered.push(opId);
        } else {
          // 目标与备份均缺失：保留可能存在的 tmp 与 txn，阻塞不删。
          pending.push({ opId, reason: 'all-copies-missing' });
        }
      } else {
        // needsRecovery / rolledBack / 未知或空状态：保守不自动改写。
        pending.push({ opId, reason: state || 'unknown' });
      }
    }
  }

  // 规则 3：同目录无配对 txn 文件的 tmp/bak 目录作为无日志遗留原样保留并报 pending。
  // 若同目录已有对应 txn，则无论该 txn 恢复成功还是 fail-closed，都不再重复按 legacy 报告。
  const legacyBakReason = mode === 'async' ? 'unjournaled-backup-preserved' : 'unjournaled-staging-preserved';
  if (!hasTxnInParent) {
    if (finalTmp !== null) {
      pending.push({ opId: `legacy:${destName}${TMP_SUFFIX}-${opId}`, reason: 'unjournaled-staging-preserved' });
    }
    if (finalBak !== null) {
      pending.push({ opId: `legacy:${destName}${BAK_SUFFIX}-${opId}`, reason: legacyBakReason });
    }
  }
  for (const extra of spec.legacyExtras) {
    const info = legacyDirInfo(destName, extra);
    pending.push({
      opId: `legacy:${info.name}`,
      reason: info.kind === 'bak' ? legacyBakReason : 'unjournaled-staging-preserved',
    });
  }

  /** @type {SingleTargetSpec} */
  const nextState = {
    ...spec,
    destTree: finalDest,
    tmpTree: finalTmp,
    bakTree: finalBak,
    txn: finalTxn,
  };

  return { nextState, recovered, pending, removedTmp };
}

// ---------------------------------------------------------------------------
// 在真实隔离目录中构造单目标夹具并执行对比 + 幂等验证
// ---------------------------------------------------------------------------

/**
 * 根据 `SingleTargetSpec` 在真实磁盘目录 `caseDir` 中物化全部文件与目录，
 * 并构建对应的调用授权选项。
 *
 * @param {string} caseDir
 * @param {string} outsideDir
 * @param {SingleTargetSpec} spec
 */
function materializeSingleCase(caseDir, outsideDir, spec) {
  const sweepRoot = path.join(caseDir, 'root');
  fs.mkdirSync(sweepRoot, { recursive: true });
  const dest = path.join(sweepRoot, spec.destName);
  const tmp = `${dest}${TMP_SUFFIX}-${spec.opId}`;
  const bak = `${dest}${BAK_SUFFIX}-${spec.opId}`;
  const txnCanonical = `${dest}${TXN_SUFFIX}-${spec.opId}`;
  const unrelatedDir = path.join(sweepRoot, 'unrelated-keep');

  writeTree(unrelatedDir, spec.unrelatedTree);
  if (spec.destTree !== null) writeTree(dest, spec.destTree);
  if (spec.tmpTree !== null) writeTree(tmp, spec.tmpTree);
  if (spec.bakTree !== null) writeTree(bak, spec.bakTree);

  for (const extra of spec.legacyExtras) {
    const info = legacyDirInfo(spec.destName, extra);
    writeTree(path.join(sweepRoot, info.name), extra.tree);
  }

  let txnDiskPath = txnCanonical;
  let journalOpId = spec.opId;
  let journalDest = dest;
  if (spec.txn !== null) {
    const txn = spec.txn;
    if (txn.tamper === 'txn-wrong-dir') {
      const strayDir = path.join(sweepRoot, 'stray-sub');
      fs.mkdirSync(strayDir, { recursive: true });
      txnDiskPath = path.join(strayDir, path.basename(txnCanonical));
    }
    if (txn.kind === 'invalid-json') {
      fs.writeFileSync(txnDiskPath, '{"version":1,"state":', 'utf8');
    } else if (txn.kind === 'null-json') {
      fs.writeFileSync(txnDiskPath, 'null', 'utf8');
    } else if (txn.kind === 'primitive-json') {
      fs.writeFileSync(txnDiskPath, '42', 'utf8');
    } else if (txn.kind === 'wrong-version') {
      fs.writeFileSync(txnDiskPath, JSON.stringify({
        version: 2, opId: spec.opId, dest, tmp, bak, state: txn.state,
      }), 'utf8');
    } else {
      let jTmp = tmp;
      let jBak = bak;
      if (txn.tamper === 'opId-mismatch') {
        journalOpId = `${spec.opId}-other`;
      } else if (txn.tamper === 'dest-outside-root') {
        journalDest = path.join(outsideDir, spec.destName);
        jTmp = `${journalDest}${TMP_SUFFIX}-${spec.opId}`;
        jBak = `${journalDest}${BAK_SUFFIX}-${spec.opId}`;
      } else if (txn.tamper === 'dest-other-sibling') {
        journalDest = path.join(sweepRoot, `${spec.destName}-other`);
        jTmp = `${journalDest}${TMP_SUFFIX}-${spec.opId}`;
        jBak = `${journalDest}${BAK_SUFFIX}-${spec.opId}`;
      } else if (txn.tamper === 'tmp-wrong-name') {
        jTmp = `${dest}${TMP_SUFFIX}-wrong`;
      } else if (txn.tamper === 'bak-wrong-name') {
        jBak = `${dest}${BAK_SUFFIX}-wrong`;
      }
      fs.writeFileSync(txnDiskPath, JSON.stringify({
        version: 1,
        opId: journalOpId,
        dest: journalDest,
        tmp: jTmp,
        bak: jBak,
        state: txn.state,
      }), 'utf8');
    }
  }

  /** @type {{ allowedOpIds?: Set<string>, allowedTxnDests?: Record<string, unknown> } | undefined} */
  let authOpts;
  if (spec.auth === 'omitted') {
    authOpts = undefined;
  } else if (spec.auth === 'empty-set') {
    authOpts = { allowedOpIds: new Set(), allowedTxnDests: { [journalOpId]: journalDest } };
  } else if (spec.auth === 'other-op') {
    authOpts = { allowedOpIds: new Set(['unrelated-op-id']), allowedTxnDests: { [journalOpId]: journalDest } };
  } else if (spec.auth === 'missing-dest-map') {
    authOpts = { allowedOpIds: new Set([journalOpId]) };
  } else if (spec.auth === 'missing-dest-key') {
    authOpts = { allowedOpIds: new Set([journalOpId]), allowedTxnDests: { 'unrelated-op-id': journalDest } };
  } else if (spec.auth === 'non-string-dest') {
    authOpts = { allowedOpIds: new Set([journalOpId]), allowedTxnDests: { [journalOpId]: 42 } };
  } else if (spec.auth === 'wrong-dest') {
    authOpts = { allowedOpIds: new Set([journalOpId]), allowedTxnDests: { [journalOpId]: path.join(sweepRoot, 'different-target') } };
  } else {
    authOpts = { allowedOpIds: new Set([journalOpId]), allowedTxnDests: { [journalOpId]: journalDest } };
  }

  return { sweepRoot, dest, tmp, bak, txnDiskPath, unrelatedDir, authOpts };
}

/**
 * 对单个真实用例执行恢复 + 与参考模型逐项核对 + 二次恢复幂等验证。
 *
 * @param {string} caseDir
 * @param {string} outsideDir
 * @param {SingleTargetSpec} spec
 * @param {'async' | 'sync'} mode
 */
async function runAndVerifySingle(caseDir, outsideDir, spec, mode) {
  const mat = materializeSingleCase(caseDir, outsideDir, spec);
  const expected1 = referenceRecoverSingle(spec, mode);
  const expected2 = referenceRecoverSingle(expected1.nextState, mode);

  /** @type {Array<{ opId: string, reason: string, path?: string }>} */
  const onPendingSeen1 = [];
  const callOpts1 = mat.authOpts
    ? { ...mat.authOpts, onPending: (p) => onPendingSeen1.push(p) }
    : { onPending: (p) => onPendingSeen1.push(p) };

  const actual1 = mode === 'async'
    ? await recoverImportTransactions(mat.dest, callOpts1)
    : reconcileImportTransactionsSync(mat.sweepRoot, callOpts1);

  const label = `[${mode} op=${spec.opId} state=${spec.txn ? spec.txn.state : 'no-txn'} auth=${spec.auth} tamper=${spec.txn ? spec.txn.tamper : 'none'}]`;

  // 1. 核对返回值：recovered / removedTmp / pending / onPending 回调
  assert.deepEqual(actual1.recovered, expected1.recovered, `${label}: recovered 不一致`);
  assert.deepEqual(
    actual1.removedTmp,
    expected1.removedTmp ? [mat.tmp] : [],
    `${label}: removedTmp 不一致`,
  );
  assert.deepEqual(
    onPendingSeen1,
    actual1.pending,
    `${label}: onPending 回调序列与 pending 返回值不一致`,
  );
  if (mode === 'sync') {
    for (const item of actual1.pending) {
      assert.equal(typeof item.path, 'string', `${label}: 同步 pending 条目应包含 path`);
    }
  }
  assert.deepEqual(
    normalizePending(actual1.pending),
    normalizePending(expected1.pending),
    `${label}: pending 不一致`,
  );

  // 2. 核对最终磁盘目录与精确字节
  assertTreeEqual(readTree(mat.dest), expected1.nextState.destTree, `${label}: dest 字节`);
  assertTreeEqual(readTree(mat.tmp), expected1.nextState.tmpTree, `${label}: tmp 残留`);
  assertTreeEqual(readTree(mat.bak), expected1.nextState.bakTree, `${label}: bak 残留`);
  assert.equal(
    fs.existsSync(mat.txnDiskPath),
    expected1.nextState.txn !== null,
    `${label}: txn 日志存在性不一致`,
  );
  assertTreeEqual(readTree(mat.unrelatedDir), spec.unrelatedTree, `${label}: 无关兄弟目录被篡改`);
  for (const extra of spec.legacyExtras) {
    const info = legacyDirInfo(spec.destName, extra);
    assertTreeEqual(
      readTree(path.join(mat.sweepRoot, info.name)),
      extra.tree,
      `${label}: 无日志遗留目录 ${info.name} 必须原样保留`,
    );
  }

  // 3. 核对二次恢复幂等性：零磁盘变动、recovered/removedTmp 为空、pending 稳定
  const snapAfter1 = snapshotFullTree(mat.sweepRoot);
  /** @type {Array<{ opId: string, reason: string }>} */
  const onPendingSeen2 = [];
  const callOpts2 = mat.authOpts
    ? { ...mat.authOpts, onPending: (p) => onPendingSeen2.push(p) }
    : { onPending: (p) => onPendingSeen2.push(p) };
  const actual2 = mode === 'async'
    ? await recoverImportTransactions(mat.dest, callOpts2)
    : reconcileImportTransactionsSync(mat.sweepRoot, callOpts2);
  const snapAfter2 = snapshotFullTree(mat.sweepRoot);

  assert.deepEqual(snapAfter2, snapAfter1, `${label}: 二次恢复改动了磁盘状态（破坏幂等性）`);
  assert.deepEqual(actual2.recovered, [], `${label}: 二次恢复 recovered 必须为空`);
  assert.deepEqual(actual2.removedTmp, [], `${label}: 二次恢复 removedTmp 必须为空`);
  assert.deepEqual(onPendingSeen2, actual2.pending, `${label}: 二次恢复 onPending 不一致`);
  assert.deepEqual(
    normalizePending(actual2.pending),
    normalizePending(actual1.pending),
    `${label}: 二次恢复 pending 与首次结果不等价（破坏幂等性）`,
  );
  assert.deepEqual(
    normalizePending(actual2.pending),
    normalizePending(expected2.pending),
    `${label}: 二次恢复 pending 与参考模型不一致`,
  );
}

// ---------------------------------------------------------------------------
// fast-check 状态与崩溃点生成器（仅使用 fc.record / fc.constantFrom 等基础组合子）
// ---------------------------------------------------------------------------

/**
 * 为指定角色（old/new/bak/extra/unrelated）构造唯一可区分的多文件目录树，
 * 确保任意误覆盖、截断或张冠李戴都能被精确字节断言立刻捕获。
 * @param {string} tag
 * @returns {fc.Arbitrary<DirTree>}
 */
function taggedTreeArb(tag) {
  const bytesArb = fc.uint8Array({ minLength: 1, maxLength: 16 });
  return fc.record({
    rootPayload: bytesArb,
    includeNested: fc.constantFrom(false, false, true),
    nestedPayload: bytesArb,
    marker: fc.constantFrom('a', 'b', 'c'),
  }).map(({ rootPayload, includeNested, nestedPayload, marker }) => {
    /** @type {DirTree} */
    const tree = {
      'manifest.bin': Buffer.concat([Buffer.from(`${tag}:${marker}:`, 'utf8'), Buffer.from(rootPayload)]),
    };
    if (includeNested) {
      tree['nested/data.bin'] = Buffer.concat([Buffer.from(`${tag}-sub:`, 'utf8'), Buffer.from(nestedPayload)]);
    }
    return tree;
  });
}

const destNameArb = fc.constantFrom('dest', 'sess-a', 'skill-alpha', 'attachments');
const opIdArb = fc.constantFrom('op1', 'm4k1x-2a3-1', 'rec-99', 'a0-b1-c2');

const legacyExtrasArb = fc.array(
  fc.record({
    suffixKind: fc.constantFrom('bare-tmp', 'bare-bak', 'orphan-tmp', 'orphan-bak'),
    extraId: fc.constantFrom('legacy1', 'old-2'),
    tree: taggedTreeArb('LEGACY'),
  }),
  { minLength: 0, maxLength: 1 },
);

const authModeArb = fc.constantFrom(
  'authorized',
  'authorized',
  'authorized',
  'omitted',
  'empty-set',
  'other-op',
  'missing-dest-map',
  'missing-dest-key',
  'non-string-dest',
  'wrong-dest',
);

// 协议可达崩溃点：完整对应 replaceDirJournaled / commitStagedDir 生命周期的每一个检查点。
const protocolCrashArb = fc.record({
  destName: destNameArb,
  opId: opIdArb,
  hadDest: fc.boolean(),
  checkpoint: fc.constantFrom(
    'before-txn',
    'after-staged',
    'after-replacing-before-bak',
    'after-dest-to-bak',
    'after-tmp-to-dest',
    'after-committed-before-rm-bak',
    'after-rm-bak-before-rm-txn',
    'needs-recovery',
    'rolled-back-before-rm-txn',
  ),
  auth: authModeArb,
  oldTree: taggedTreeArb('OLD'),
  newTree: taggedTreeArb('NEW'),
  legacyExtras: legacyExtrasArb,
  unrelatedTree: taggedTreeArb('KEEP'),
}).map(({ destName, opId, hadDest, checkpoint, auth, oldTree, newTree, legacyExtras, unrelatedTree }) => {
  /** @type {DirTree | null} */
  let destTree = hadDest ? oldTree : null;
  /** @type {DirTree | null} */
  let tmpTree = newTree;
  /** @type {DirTree | null} */
  let bakTree = null;
  /** @type {SingleTargetSpec['txn']} */
  let txn = null;

  if (checkpoint === 'before-txn') {
    txn = null;
  } else if (checkpoint === 'after-staged') {
    txn = { kind: 'valid', state: 'staged', tamper: 'none' };
  } else if (checkpoint === 'after-replacing-before-bak') {
    txn = { kind: 'valid', state: 'replacing', tamper: 'none' };
  } else if (checkpoint === 'after-dest-to-bak') {
    destTree = null;
    bakTree = hadDest ? oldTree : null;
    txn = { kind: 'valid', state: 'replacing', tamper: 'none' };
  } else if (checkpoint === 'after-tmp-to-dest') {
    destTree = newTree;
    tmpTree = null;
    bakTree = hadDest ? oldTree : null;
    txn = { kind: 'valid', state: 'replacing', tamper: 'none' };
  } else if (checkpoint === 'after-committed-before-rm-bak') {
    destTree = newTree;
    tmpTree = null;
    bakTree = hadDest ? oldTree : null;
    txn = { kind: 'valid', state: 'committed', tamper: 'none' };
  } else if (checkpoint === 'after-rm-bak-before-rm-txn') {
    destTree = newTree;
    tmpTree = null;
    bakTree = null;
    txn = { kind: 'valid', state: 'committed', tamper: 'none' };
  } else if (checkpoint === 'needs-recovery') {
    destTree = null;
    bakTree = hadDest ? oldTree : null;
    txn = { kind: 'valid', state: 'needsRecovery', tamper: 'none' };
  } else {
    // rolled-back-before-rm-txn：tmp->dest 失败后已把 bak 恢复回 dest，写 rolledBack 后未删 txn 即崩溃。
    destTree = hadDest ? oldTree : null;
    bakTree = null;
    txn = { kind: 'valid', state: 'rolledBack', tamper: 'none' };
  }

  /** @type {SingleTargetSpec} */
  return {
    destName,
    opId,
    destTree,
    tmpTree,
    bakTree,
    txn,
    auth,
    legacyExtras,
    unrelatedTree,
  };
});

// 任意磁盘状态与信任篡改矩阵：高占比覆盖授权有效日志的全 (state × dest × tmp × bak) 组合，
// 同时系统性覆盖无日志、损坏日志、权限拒绝与信任边界篡改分支。
const matrixScenarioArb = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      hasTxn: fc.constant(true),
      txnKind: fc.constant(/** @type {'valid'} */ ('valid')),
      tamper: fc.constant(/** @type {'none'} */ ('none')),
      auth: fc.constant(/** @type {'authorized'} */ ('authorized')),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      hasTxn: fc.constantFrom(true, true, true, false),
      txnKind: fc.constantFrom('valid', 'valid', 'invalid-json', 'wrong-version', 'null-json', 'primitive-json'),
      tamper: fc.constantFrom(
        'none',
        'opId-mismatch',
        'dest-outside-root',
        'dest-other-sibling',
        'tmp-wrong-name',
        'bak-wrong-name',
        'txn-wrong-dir',
      ),
      auth: authModeArb,
    }),
  },
);

const diskMatrixArb = fc.record({
  destName: destNameArb,
  opId: opIdArb,
  hasDest: fc.boolean(),
  hasTmp: fc.boolean(),
  hasBak: fc.boolean(),
  scenario: matrixScenarioArb,
  txnState: fc.constantFrom('staging', 'staged', 'replacing', 'committed', 'needsRecovery', 'rolledBack', 'weird-state', ''),
  destTree: taggedTreeArb('DEST'),
  tmpTree: taggedTreeArb('TMP'),
  bakTree: taggedTreeArb('BAK'),
  legacyExtras: legacyExtrasArb,
  unrelatedTree: taggedTreeArb('KEEP'),
}).map((row) => {
  /** @type {SingleTargetSpec} */
  return {
    destName: row.destName,
    opId: row.opId,
    destTree: row.hasDest ? row.destTree : null,
    tmpTree: row.hasTmp ? row.tmpTree : null,
    bakTree: row.hasBak ? row.bakTree : null,
    txn: row.scenario.hasTxn
      ? { kind: row.scenario.txnKind, state: row.txnState, tamper: row.scenario.tamper }
      : null,
    auth: row.scenario.auth,
    legacyExtras: row.legacyExtras,
    unrelatedTree: row.unrelatedTree,
  };
});

// ---------------------------------------------------------------------------
// 属性测试套件
// ---------------------------------------------------------------------------

test('协议崩溃点差分：同步恢复 reconcileImportTransactionsSync 符合参考模型且幂等', async () => {
  await withOwnedTempDir('dshd-txn-ref-sync-crash-', async (baseDir) => {
    const realBase = fs.realpathSync(baseDir);
    const outsideDir = path.join(realBase, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    let seq = 0;

    await fuzzAssert(
      fc.asyncProperty(protocolCrashArb, async (spec) => {
        const caseDir = path.join(realBase, `c-${seq++}`);
        fs.mkdirSync(caseDir, { recursive: true });
        await runAndVerifySingle(caseDir, outsideDir, spec, 'sync');
      }),
      'import-transaction reference sync protocol crash points',
      { numRuns: CRASH_RUNS },
    );
  });
});

test('协议崩溃点差分：异步恢复 recoverImportTransactions 符合参考模型且幂等', async () => {
  await withOwnedTempDir('dshd-txn-ref-async-crash-', async (baseDir) => {
    const realBase = fs.realpathSync(baseDir);
    const outsideDir = path.join(realBase, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    let seq = 0;

    await fuzzAssert(
      fc.asyncProperty(protocolCrashArb, async (spec) => {
        const caseDir = path.join(realBase, `c-${seq++}`);
        fs.mkdirSync(caseDir, { recursive: true });
        await runAndVerifySingle(caseDir, outsideDir, spec, 'async');
      }),
      'import-transaction reference async protocol crash points',
      { numRuns: CRASH_RUNS },
    );
  });
});

test('全磁盘状态与信任边界矩阵差分：同步与异步恢复均符合参考模型且幂等', async () => {
  await withOwnedTempDir('dshd-txn-ref-matrix-', async (baseDir) => {
    const realBase = fs.realpathSync(baseDir);
    const outsideDir = path.join(realBase, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    let seq = 0;

    await fuzzAssert(
      fc.asyncProperty(diskMatrixArb, async (spec) => {
        const caseSync = path.join(realBase, `s-${seq}`);
        const caseAsync = path.join(realBase, `a-${seq}`);
        seq += 1;
        fs.mkdirSync(caseSync, { recursive: true });
        fs.mkdirSync(caseAsync, { recursive: true });
        await runAndVerifySingle(caseSync, outsideDir, spec, 'sync');
        await runAndVerifySingle(caseAsync, outsideDir, spec, 'async');
      }),
      'import-transaction reference disk matrix sync and async',
      { numRuns: MATRIX_RUNS },
    );
  });
});

test('多目标整树与隐藏目录边界：同步扫描覆盖 sessions/skills/.agent-presets 且跳过其他点目录', async () => {
  const multiTargetArb = fc.record({
    sessionSpec: protocolCrashArb.map((s) => ({ ...s, destName: 'sess-a', opId: `s-${s.opId}`, legacyExtras: [] })),
    presetSpec: protocolCrashArb.map((s) => ({ ...s, destName: 'preset-1', opId: `p-${s.opId}`, legacyExtras: [] })),
    hiddenPayload: taggedTreeArb('HIDDEN'),
  });

  await withOwnedTempDir('dshd-txn-ref-multi-', async (baseDir) => {
    const realBase = fs.realpathSync(baseDir);
    let seq = 0;

    await fuzzAssert(
      fc.asyncProperty(multiTargetArb, async ({ sessionSpec, presetSpec, hiddenPayload }) => {
        const caseDir = path.join(realBase, `m-${seq++}`);
        const home = path.join(caseDir, 'home');
        const sessionsParent = path.join(home, 'sessions', 'proj');
        const presetsParent = path.join(home, '.agent-presets');
        const ignoredHidden = path.join(home, '.other-hidden');
        fs.mkdirSync(sessionsParent, { recursive: true });
        fs.mkdirSync(presetsParent, { recursive: true });
        fs.mkdirSync(ignoredHidden, { recursive: true });

        // 放入其他隐藏目录下的伪事务，验证同步扫描不会进入非白名单点目录。
        const ignoredDest = path.join(ignoredHidden, 'secret');
        const ignoredTmp = `${ignoredDest}${TMP_SUFFIX}-hid1`;
        const ignoredTxn = `${ignoredDest}${TXN_SUFFIX}-hid1`;
        writeTree(ignoredTmp, hiddenPayload);
        fs.writeFileSync(ignoredTxn, JSON.stringify({
          version: 1,
          opId: 'hid1',
          dest: ignoredDest,
          tmp: ignoredTmp,
          bak: `${ignoredDest}${BAK_SUFFIX}-hid1`,
          state: 'staged',
        }), 'utf8');

        const targets = [
          { parent: sessionsParent, spec: sessionSpec },
          { parent: presetsParent, spec: presetSpec },
        ];
        /** @type {Set<string>} */
        const allowedOpIds = new Set(['hid1']);
        /** @type {Record<string, unknown>} */
        const allowedTxnDests = { hid1: ignoredDest };

        /** @type {string[]} */
        const expectedRecovered = [];
        /** @type {Array<{ opId: string, reason: string }>} */
        const expectedPending = [];
        /** @type {string[]} */
        const expectedRemovedTmp = [];
        /** @type {Array<{ dest: string, tmp: string, bak: string, txn: string, next: SingleTargetSpec }>} */
        const materialized = [];

        for (const { parent, spec } of targets) {
          const dest = path.join(parent, spec.destName);
          const tmp = `${dest}${TMP_SUFFIX}-${spec.opId}`;
          const bak = `${dest}${BAK_SUFFIX}-${spec.opId}`;
          const txnPath = `${dest}${TXN_SUFFIX}-${spec.opId}`;
          if (spec.destTree !== null) writeTree(dest, spec.destTree);
          if (spec.tmpTree !== null) writeTree(tmp, spec.tmpTree);
          if (spec.bakTree !== null) writeTree(bak, spec.bakTree);
          if (spec.txn !== null) {
            fs.writeFileSync(txnPath, JSON.stringify({
              version: 1, opId: spec.opId, dest, tmp, bak, state: spec.txn.state,
            }), 'utf8');
          }

          // 按每个目标自身的授权设置决定是否注册进整树授权清单。
          if (spec.auth === 'authorized') {
            allowedOpIds.add(spec.opId);
            allowedTxnDests[spec.opId] = dest;
          } else if (spec.auth === 'missing-dest-map' || spec.auth === 'missing-dest-key') {
            allowedOpIds.add(spec.opId);
          } else if (spec.auth === 'non-string-dest') {
            allowedOpIds.add(spec.opId);
            allowedTxnDests[spec.opId] = 42;
          } else if (spec.auth === 'wrong-dest') {
            allowedOpIds.add(spec.opId);
            allowedTxnDests[spec.opId] = path.join(home, 'wrong-dest');
          }

          const exp = referenceRecoverSingle(spec, 'sync');
          expectedRecovered.push(...exp.recovered);
          expectedPending.push(...exp.pending);
          if (exp.removedTmp) expectedRemovedTmp.push(tmp);
          materialized.push({ dest, tmp, bak, txn: txnPath, next: exp.nextState });
        }

        const out1 = reconcileImportTransactionsSync(home, { allowedOpIds, allowedTxnDests });
        assert.deepEqual([...out1.recovered].sort(), [...expectedRecovered].sort());
        assert.deepEqual([...out1.removedTmp].sort(), [...expectedRemovedTmp].sort());
        assert.deepEqual(normalizePending(out1.pending), normalizePending(expectedPending));

        for (const item of materialized) {
          assertTreeEqual(readTree(item.dest), item.next.destTree, `multi dest ${item.dest}`);
          assertTreeEqual(readTree(item.tmp), item.next.tmpTree, `multi tmp ${item.tmp}`);
          assertTreeEqual(readTree(item.bak), item.next.bakTree, `multi bak ${item.bak}`);
          assert.equal(fs.existsSync(item.txn), item.next.txn !== null);
        }

        // 非白名单隐藏目录必须完全未被触碰。
        assertTreeEqual(readTree(ignoredTmp), hiddenPayload, '.other-hidden tmp must be untouched');
        assert.equal(fs.existsSync(ignoredTxn), true, '.other-hidden txn must be untouched');

        // 整树二次恢复幂等性。
        const snap1 = snapshotFullTree(home);
        const out2 = reconcileImportTransactionsSync(home, { allowedOpIds, allowedTxnDests });
        const snap2 = snapshotFullTree(home);
        assert.deepEqual(snap2, snap1, 'multi-target second recovery mutated disk');
        assert.deepEqual(out2.recovered, []);
        assert.deepEqual(out2.removedTmp, []);
        assert.deepEqual(normalizePending(out2.pending), normalizePending(out1.pending));
      }),
      'import-transaction reference multi-target sync sweep',
      { numRuns: MULTI_TARGET_RUNS },
    );
  });
});
