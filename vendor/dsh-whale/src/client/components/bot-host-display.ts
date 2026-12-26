// Pure display helpers for Bot host provenance, restrained cloud/device source labels,
// 4-char short suffix disambiguation for duplicate peer hostnames, and host-prefixed paths.

import type { BotRecord } from '../store/rpc';
import { parsePeerEntityId } from '../store/peer-routing';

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

export type BotSourceBadgeKind = 'cloud-sandbox' | 'device-shared' | 'cloud-local-target';

export interface BotSourceBadgeInfo {
  kind: BotSourceBadgeKind;
  label: string;
  tooltip: string;
  deviceName?: string;
  platformLabel?: string;
}

type BotHostLike = Pick<
  BotRecord,
  'activeHostKind' | 'hostName' | 'hostState' | 'shareSource' | 'originMachineId' | 'originDeviceId' | 'originHostName' | 'originPlatform'
> & { id?: string | null };

function firstNonEmpty(...values: Array<string | null | undefined>): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function isDeviceSharedBot(bot: BotHostLike | null | undefined): boolean {
  if (!bot) return false;
  return bot.activeHostKind === 'device-shared'
    || bot.shareSource === 'live-peer'
    || Boolean(bot.id && parsePeerEntityId(bot.id));
}

export function isCloudSandboxOrTargetBot(bot: BotHostLike | null | undefined): boolean {
  if (!bot) return false;
  return bot.activeHostKind === 'cloud-sandbox' || bot.activeHostKind === 'cloud-local-target';
}

export function isNonLocalBot(bot: BotHostLike | null | undefined): boolean {
  return isDeviceSharedBot(bot) || isCloudSandboxOrTargetBot(bot);
}

/**
 * 4-char lowercase alphanumeric suffix aligned with `dsh-cloud/client-src/hybrid-environment.js`.
 */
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

/**
 * Resolve the peer source device display name, appending a stable 4-char suffix
 * (e.g. `MacBook Pro · a3f9`) when two or more distinct devices/peers share the same hostname.
 */
export function resolvePeerDeviceDisplayName(
  bot: BotHostLike,
  allBots: readonly BotHostLike[] = [],
  cloudDevices: readonly CloudDeviceSummary[] = [],
): string {
  const parsedPeer = bot.id ? parsePeerEntityId(bot.id) : null;
  const originMachineId = firstNonEmpty(bot.originMachineId, parsedPeer?.machineId);
  const originDeviceId = firstNonEmpty(bot.originDeviceId);
  const matched = findMatchingCloudDevice(originMachineId, originDeviceId, cloudDevices);

  const rawName = firstNonEmpty(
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
  const sameNameDevices = cloudDevices.filter((dev) => {
    if (!dev) return false;
    const label = firstNonEmpty(dev.alias, dev.name, dev.hostname);
    return Boolean(label && label.toLowerCase() === targetNorm);
  });
  const hasSameNameWithMachineId = sameNameDevices.some((dev) => Boolean(firstNonEmpty(dev.machineId)));

  for (const dev of sameNameDevices) {
    const devMachineId = firstNonEmpty(dev.machineId);
    const devOnline = dev.online === true || String(dev.status || '').toLowerCase() === 'online';
    if (hasSameNameWithMachineId && !devMachineId && !devOnline) continue;
    const label = firstNonEmpty(dev.alias, dev.name, dev.hostname);
    const key = firstNonEmpty(devMachineId, dev.deviceId, dev.id) || label;
    distinctKeys.add(key);
  }
  for (const candidate of allBots) {
    if (!isDeviceSharedBot(candidate)) continue;
    const candParsed = candidate.id ? parsePeerEntityId(candidate.id) : null;
    const candMachine = firstNonEmpty(candidate.originMachineId, candParsed?.machineId);
    const candDevice = firstNonEmpty(candidate.originDeviceId);
    const candMatched = findMatchingCloudDevice(candMachine, candDevice, cloudDevices);
    const label = firstNonEmpty(
      candMatched?.alias,
      candMatched?.name,
      candMatched?.hostname,
      candidate.originHostName,
      candidate.hostName,
      candDevice,
      candMachine,
    );
    if (!label || label.toLowerCase() !== targetNorm) continue;
    const key = firstNonEmpty(candMachine, candMatched?.machineId, candDevice, candMatched?.deviceId, candMatched?.id) || label;
    distinctKeys.add(key);
  }
  if (disambigId) {
    distinctKeys.add(disambigId);
  }

  if (distinctKeys.size < 2) return rawName;
  const suffix = formatDeviceShortSuffix(disambigId);
  return suffix ? `${rawName} · ${suffix}` : rawName;
}

/**
 * Resolve restrained cloud/device source badge metadata (`null` for local bots).
 * - `cloud-sandbox`: `云端` / `Cloud` (tooltip: `云端沙箱` / `Cloud sandbox`)
 * - `device-shared`: `云端 · <设备名>` / `Cloud · <Device>` (with 4-char disambiguation)
 */
export function resolveBotSourceBadge(
  bot: BotHostLike | null | undefined,
  allBots: readonly BotHostLike[] = [],
  cloudDevices: readonly CloudDeviceSummary[] = [],
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): BotSourceBadgeInfo | null {
  if (!bot) return null;
  const zh = locale === 'zh-CN';
  const cloudWord = zh ? '云端' : 'Cloud';

  if (isDeviceSharedBot(bot)) {
    const parsedPeer = bot.id ? parsePeerEntityId(bot.id) : null;
    const originMachineId = firstNonEmpty(bot.originMachineId, parsedPeer?.machineId);
    const originDeviceId = firstNonEmpty(bot.originDeviceId);
    const matched = findMatchingCloudDevice(originMachineId, originDeviceId, cloudDevices);
    const deviceName = resolvePeerDeviceDisplayName(bot, allBots, cloudDevices);
    const platformLabel = formatPlatformLabel(firstNonEmpty(bot.originPlatform, matched?.platform, matched?.os));
    const label = deviceName ? `${cloudWord} · ${deviceName}` : cloudWord;
    const tooltip = [
      label,
      platformLabel,
      zh ? '在线共享中' : 'Online sharing',
    ].filter(Boolean).join(' · ');
    return {
      kind: 'device-shared',
      label,
      tooltip,
      deviceName: deviceName || undefined,
      platformLabel: platformLabel || undefined,
    };
  }

  if (bot.activeHostKind === 'cloud-sandbox') {
    return {
      kind: 'cloud-sandbox',
      label: cloudWord,
      tooltip: zh ? '云端运行' : 'Cloud',
    };
  }

  if (bot.activeHostKind === 'cloud-local-target') {
    const hostName = firstNonEmpty(bot.hostName, bot.originHostName);
    const label = hostName ? `${cloudWord} · ${hostName}` : cloudWord;
    return {
      kind: 'cloud-local-target',
      label,
      tooltip: label,
      deviceName: hostName || undefined,
    };
  }

  return null;
}

/**
 * Resolve source host prefix for displaying non-local bot `homePath` (`null` for local bots).
 */
export function resolveBotHostPathPrefix(
  bot: BotHostLike | null | undefined,
  allBots: readonly BotHostLike[] = [],
  cloudDevices: readonly CloudDeviceSummary[] = [],
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string | null {
  if (!bot || !isNonLocalBot(bot)) return null;
  const zh = locale === 'zh-CN';
  if (isDeviceSharedBot(bot)) {
    return resolvePeerDeviceDisplayName(bot, allBots, cloudDevices) || (zh ? '云端设备' : 'Cloud device');
  }
  return firstNonEmpty(bot.hostName, bot.originHostName) || (zh ? '云端运行' : 'Cloud');
}

/**
 * Format a bot's home path for display, prefixing with the source host name for non-local bots.
 */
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
