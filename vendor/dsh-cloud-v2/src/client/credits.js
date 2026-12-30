const transactionLabels = {
  hold: '已预留', refund: '已退还', expire: '到期退还', settle: '已结算', overrun: '超额结算',
  redeem: '已兑换', cycle_grant: '周期发放', prepaid_topup: '已充值',
};

export function emptyCredits() {
  return {
    loaded: false, remaining: null, quota: null, resetDays: null, planLabel: null, held: null,
    overrun: null, cycleRemaining: null, prepaid: null, coldExportSupported: false, frozen: false,
  };
}

function points(amount) {
  return Number.isSafeInteger(amount) ? amount / 1000 : null;
}

function ledgerDescription(kind, reason) {
  if (reason === 'transfer:session') return '会话迁移';
  if (/^Settled hold(?:\s|$)/i.test(reason)) return '预留点数结算';
  if (typeof reason === 'string' && reason.trim() && !/chld_|^[a-z_]+:[a-z_]+$/i.test(reason)) return reason;
  return ({
    hold: '点数预留', refund: '点数退还', expire: '预留到期', settle: '预留点数结算',
    overrun: '超额用量', redeem: '兑换码兑换', cycle_grant: '套餐点数', prepaid_topup: '预付充值',
  })[kind] || '点数调整';
}

export function formatLedgerRow(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.desc === 'string' && typeof entry.delta === 'string') {
    return { ...entry, desc: ledgerDescription(entry.entryKind, entry.desc) };
  }
  const amount = points(entry.amountSigned);
  if (amount == null) return null;
  const kind = entry.entryKind;
  const status = transactionLabels[kind] || entry.status || '已入账';
  return {
    id: entry.id, time: entry.createdAtMs ? new Date(entry.createdAtMs).toLocaleString('zh-CN') : '',
    desc: ledgerDescription(kind, entry.reason), delta: `${amount > 0 ? '+' : ''}${amount.toLocaleString('zh-CN', { maximumFractionDigits: 3 })}`,
    status, entryKind: kind, amountMilliCredits: entry.amountSigned,
  };
}

export function normalizeCreditsUpdate(snapshot, previous, prevLedger) {
  const response = snapshot.creditsResponse;
  const balance = response?.balance || snapshot.balance;
  const raw = snapshot.credits;
  let nextCredits = previous;
  if (balance) {
    const { planId, cycleResetAtMs } = balance;
    const remaining = points(balance.totalAvailable);
    nextCredits = {
      loaded: remaining !== null, remaining, planId, cycleResetAtMs, frozen: balance.frozen === true,
      cycleRemaining: points(balance.cycleGrantRemaining), prepaid: points(balance.prepaidRemaining),
      held: points(balance.heldMilliCredits), overrun: points(balance.overrunReceivable),
      quota: points(balance.cycleGranted), coldExportSupported: !balance.readOnlyFallback,
      resetDays: cycleResetAtMs ? Math.max(0, Math.ceil((cycleResetAtMs - Date.now()) / 86_400_000)) : null,
      planLabel: ({ free: '免费版', pro: 'Pro', team: '团队版' })[planId] || planId || null,
    };
  } else if (raw) {
    const remaining = raw.remaining ?? points(raw.totalAvailable ?? raw.balanceMilliCredits);
    nextCredits = {
      ...previous, ...raw, remaining, loaded: remaining != null || raw.frozen === true,
      quota: raw.quota ?? points(raw.quotaMilliCredits),
    };
  }
  const rows = response?.ledger?.entries ?? snapshot.ledger?.entries ?? snapshot.ledgerEntries ?? raw?.ledger;
  const nextLedger = Array.isArray(rows) ? rows.map(formatLedgerRow).filter(Boolean) : prevLedger;
  return { nextCredits, nextLedger };
}

export function creditScope(conn) {
  return conn ? [conn.connectionId, conn.userId, conn.tenantId, conn.spaceId, conn.generationId].join('\0') : '';
}

export function matchesCreditAccount(result, conn) {
  return result?.ok === true && conn && ['connectionId', 'tenantId', 'spaceId', 'generationId']
    .every((field) => result[field] === undefined || result[field] === conn[field]);
}
