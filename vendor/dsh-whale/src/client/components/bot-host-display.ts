// Pure display helpers for Bot execution target provenance aligned onto
// structured `ExecutionTargetRef` (`local` | `primary-cloud` | `peer-device` | `other-cloud`).

import type { BotHostKind, BotRecord, ExecutionTargetKind, ExecutionTargetRef } from '../store/rpc';

export interface CloudDeviceSummary {
  machineId?: string | null;
  deviceId?: string | null;
  id?: string | null;
  alias?: string | null;
  name?: string | null;
  hostname?: string | null;
  platform?: string | null;
  os?: string | null;
  online?: boolean | null;
  status?: string | null;
  cloudShareEnabled?: boolean | null;
}

export type BotSourceBadgeKind = ExecutionTargetKind;

export interface BotSourceBadgeInfo {
  kind: BotSourceBadgeKind;
  label: string;
  tooltip: string;
  deviceName?: string;
  platformLabel?: string;
}

type BotHostLike = Pick<
  BotRecord,
  'target' | 'provenanceKind' | 'activeHostKind' | 'spaceId' | 'hostName' | 'hostState' | 'shareSource' | 'originMachineId' | 'originDeviceId' | 'originHostName' | 'originPlatform'
> & { id?: string | null };

function firstNonEmpty(...values: Array<string | null | undefined>): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function normalizeTargetKind(bot: BotHostLike | null | undefined): ExecutionTargetKind {
  if (!bot) return 'local';
  const hostKind: BotHostKind | undefined = bot.activeHostKind;
  if (
    bot.provenanceKind === 'peer-device'
    || bot.shareSource === 'live-peer'
    || hostKind === 'peer-device'
    || hostKind === 'device-shared'
    || hostKind === 'cloud-local-target'
  ) {
    return 'peer-device';
  }
  const structuredKind = bot.target?.kind;
  if (
    structuredKind === 'local'
    || structuredKind === 'primary-cloud'
    || structuredKind === 'peer-device'
    || structuredKind === 'other-cloud'
  ) {
    return structuredKind;
  }
  if (hostKind === 'primary-cloud' || hostKind === 'cloud-sandbox') return 'primary-cloud';
  if (hostKind === 'other-cloud') return 'other-cloud';
  return 'local';
}

const REAL_TARGET_KEY_RE = /^[0-9a-f]{64}$/;

export function isRealTargetKey(value: unknown): value is string {
  return typeof value === 'string' && REAL_TARGET_KEY_RE.test(value.trim());
}

export function provenanceKindOf(bot: BotHostLike | null | undefined): ExecutionTargetKind {
  return normalizeTargetKind(bot);
}

export function resolveBotTargetRef(bot: BotHostLike | null | undefined): ExecutionTargetRef {
  const kind = normalizeTargetKind(bot);
  if (kind === 'local') {
    // The local transport and model directory use their well-known alias.
    // Main-process placement keys are for receipts and validation only.
    return {
      ...bot?.target,
      kind,
      provenanceKind: 'local',
      targetKey: 'local',
      connectionId: 'local',
      spaceId: null,
      displayName: firstNonEmpty(bot?.target?.displayName, bot?.hostName, bot?.originHostName) || null,
    };
  }
  if (bot?.target) {
    const rawKey = typeof bot.target.targetKey === 'string' ? bot.target.targetKey.trim() : '';
    return {
      ...bot.target,
      kind,
      provenanceKind: kind,
      targetKey: isRealTargetKey(rawKey) ? rawKey : null,
    };
  }
  return {
    kind,
    provenanceKind: kind,
    targetKey: null,
    connectionId: null,
    spaceId: bot?.spaceId ?? null,
    displayName: firstNonEmpty(bot?.hostName, bot?.originHostName) || null,
  };
}

export function isDeviceSharedBot(bot: BotHostLike | null | undefined): boolean {
  return normalizeTargetKind(bot) === 'peer-device';
}

export function isCloudSandboxOrTargetBot(bot: BotHostLike | null | undefined): boolean {
  const kind = normalizeTargetKind(bot);
  return kind === 'primary-cloud' || kind === 'other-cloud';
}

export function isNonLocalBot(bot: BotHostLike | null | undefined): boolean {
  return normalizeTargetKind(bot) !== 'local';
}

export function botHostScopeOf(bot: BotHostLike | null | undefined): string {
  if (!bot) return 'local';
  if (bot.target?.targetKey && bot.target.targetKey !== 'local') {
    return bot.target.targetKey;
  }
  const kind = normalizeTargetKind(bot);
  if (kind === 'local') return 'local';
  if (kind === 'peer-device') {
    const machine = firstNonEmpty(bot.originMachineId, bot.originDeviceId) || 'peer';
    return bot.spaceId ? `peer-device:${bot.spaceId}:${machine}` : `peer-device:${machine}`;
  }
  return bot.spaceId ? `${kind}:${bot.spaceId}` : kind;
}

export function formatDeviceShortSuffix(id: string | null | undefined): string {
  const clean = String(id || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return clean.length >= 4 ? clean.slice(-4) : clean;
}

export function formatPlatformLabel(rawPlatform: string | null | undefined): string {
  const val = typeof rawPlatform === 'string' ? rawPlatform.trim() : '';
  if (!val) return '';
  const low = val.toLowerCase();
  if (low === 'darwin' || low === 'macos' || low === 'mac') return 'macOS';
  if (low === 'win32' || low === 'windows' || low === 'win') return 'Windows';
  if (low === 'linux') return 'Linux';
  if (low === 'android') return 'Android';
  if (low === 'ios') return 'iOS';
  return val;
}

function findMatchingCloudDevice(
  originMachineId: string,
  originDeviceId: string,
  devices: readonly CloudDeviceSummary[],
): CloudDeviceSummary | null {
  for (const dev of devices) {
    if (!dev) continue;
    const devMachine = firstNonEmpty(dev.machineId);
    const devId = firstNonEmpty(dev.deviceId, dev.id);
    if (originMachineId && devMachine && devMachine === originMachineId) return dev;
    if (originDeviceId && devId && devId === originDeviceId) return dev;
  }
  return null;
}

export function resolvePeerDeviceDisplayName(
  bot: BotHostLike,
  allBots: readonly BotHostLike[] = [],
  cloudDevices: readonly CloudDeviceSummary[] = [],
): string {
  const originMachineId = firstNonEmpty(bot.originMachineId);
  const originDeviceId = firstNonEmpty(bot.originDeviceId);
  const matched = findMatchingCloudDevice(originMachineId, originDeviceId, cloudDevices);

  const rawName = firstNonEmpty(
    bot.target?.displayName,
    matched?.alias,
    matched?.name,
    matched?.hostname,
    bot.originHostName,
    bot.hostName,
    originDeviceId,
    originMachineId,
  );
  const disambigId = firstNonEmpty(
    originMachineId,
    matched?.machineId,
    originDeviceId,
    matched?.deviceId,
    matched?.id,
  );
  if (!rawName) return disambigId;

  const targetNorm = rawName.toLowerCase();
  const distinctKeys = new Set<string>();
  for (const dev of cloudDevices) {
    if (!dev) continue;
    const label = firstNonEmpty(dev.alias, dev.name, dev.hostname);
    if (!label || label.toLowerCase() !== targetNorm) continue;
    distinctKeys.add(firstNonEmpty(dev.machineId, dev.deviceId, dev.id) || label);
  }
  for (const candidate of allBots) {
    if (!isDeviceSharedBot(candidate)) continue;
    const label = firstNonEmpty(candidate.target?.displayName, candidate.originHostName, candidate.hostName);
    if (!label || label.toLowerCase() !== targetNorm) continue;
    distinctKeys.add(firstNonEmpty(candidate.originMachineId, candidate.originDeviceId) || label);
  }
  if (disambigId) distinctKeys.add(disambigId);

  if (distinctKeys.size < 2) return rawName;
  const suffix = formatDeviceShortSuffix(disambigId);
  return suffix ? `${rawName} · ${suffix}` : rawName;
}

export function resolveBotSourceBadge(
  bot: BotHostLike | null | undefined,
  allBots: readonly BotHostLike[] = [],
  cloudDevices: readonly CloudDeviceSummary[] = [],
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): BotSourceBadgeInfo | null {
  if (!bot) return null;
  const zh = locale === 'zh-CN';
  const kind = normalizeTargetKind(bot);
  if (kind === 'local') return null;

  if (kind === 'peer-device') {
    const deviceName = resolvePeerDeviceDisplayName(bot, allBots, cloudDevices);
    const platformLabel = formatPlatformLabel(firstNonEmpty(bot.originPlatform));
    const label = deviceName || (zh ? '其他设备' : 'Peer device');
    const tooltip = [label, platformLabel].filter(Boolean).join(' · ');
    return {
      kind: 'peer-device',
      label,
      tooltip,
      deviceName: deviceName || undefined,
      platformLabel: platformLabel || undefined,
    };
  }

  if (kind === 'other-cloud') {
    const name = firstNonEmpty(bot.target?.displayName, bot.hostName) || (zh ? '外部云端' : 'External cloud');
    return {
      kind: 'other-cloud',
      label: name,
      tooltip: name,
      deviceName: name,
    };
  }

  const label = firstNonEmpty(bot.target?.displayName, bot.hostName) || (zh ? 'Wisle 云端' : 'Wisle Cloud');
  return {
    kind: 'primary-cloud',
    label,
    tooltip: zh ? '云端沙箱' : 'Cloud sandbox',
  };
}

export function resolveBotHostPathPrefix(
  bot: BotHostLike | null | undefined,
  allBots: readonly BotHostLike[] = [],
  cloudDevices: readonly CloudDeviceSummary[] = [],
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string | null {
  if (!bot || !isNonLocalBot(bot)) return null;
  const zh = locale === 'zh-CN';
  const kind = normalizeTargetKind(bot);
  if (kind === 'peer-device') {
    return resolvePeerDeviceDisplayName(bot, allBots, cloudDevices) || (zh ? '其他设备' : 'Peer device');
  }
  if (kind === 'other-cloud') {
    return firstNonEmpty(bot.target?.displayName, bot.hostName) || (zh ? '外部云端' : 'External cloud');
  }
  return firstNonEmpty(bot.target?.displayName, bot.hostName) || (zh ? 'Wisle 云端' : 'Wisle Cloud');
}

export function formatBotHomePathDisplay(
  bot: BotHostLike | null | undefined,
  rawPath: string | null | undefined,
  allBots: readonly BotHostLike[] = [],
  cloudDevices: readonly CloudDeviceSummary[] = [],
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string {
  const cleanPath = typeof rawPath === 'string' ? rawPath.trim() : '';
  const prefix = resolveBotHostPathPrefix(bot, allBots, cloudDevices, locale);
  if (!prefix) return cleanPath;
  return cleanPath ? `${prefix}: ${cleanPath}` : `${prefix}: /`;
}
