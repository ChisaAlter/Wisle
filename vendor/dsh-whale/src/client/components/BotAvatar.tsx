// Orca-faithful rounded-rectangle BotAvatar with dual-track SVG tinting,
// upload data URL loading, radial-gradient cutout status dot, and group collage avatar.

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { botFallback, parseBotAvatar } from '../../shared/bot-avatar.js';
import {
  DEFAULT_BOT_AVATAR_COLOR,
  isDarkBotAvatarColor,
  isTransparentBotAvatarColor,
  normalizeBotAvatarColor,
} from '../../shared/bot-avatar-color.js';
import {
  mascotAssetUrl,
  readUploadedAvatarDataUrl,
  type BotDotState,
  type BotRecord,
} from '../store/rpc';
import { botTargetUxState, useBotsLocale, useBotsState, type RemoteTargetHealth } from '../store/bots-store';
import { isDeviceSharedBot, normalizeTargetKind, resolveBotSourceBadge, resolveBotTargetRef, type CloudDeviceSummary } from './bot-host-display';
import { IconCloud, IconGauge, IconLaptop, IconPause } from './Icons';

const EMPTY_BOTS: readonly BotRecord[] = [];
const EMPTY_DEVICES: readonly CloudDeviceSummary[] = [];
const EMPTY_REMOTE_HEALTH: Record<string, RemoteTargetHealth> = {};

export type AvatarStatusKind =
  | 'attention'
  | 'permission'
  | 'unconfirmed'
  | 'working'
  | 'monitoring'
  | 'unread'
  | 'failed'
  | 'paused'
  | 'sleeping'
  | 'warming'
  | 'auth_expired'
  | 'reconnecting'
  | 'disconnected'
  | 'usage-limit'
  | null;

export interface BotAvatarProps {
  botId?: string | null;
  avatar?: string | null;
  avatarColor?: string | null;
  name?: string | null;
  host?: Pick<
    BotRecord,
    'target' | 'activeHostKind' | 'hostName' | 'hostState' | 'shareSource' | 'originMachineId' | 'originDeviceId' | 'originHostName' | 'originPlatform'
  > & { id?: string | null };
  size?: number;
  radius?: number;
  dataUrlOverride?: string | null;
  status?: AvatarStatusKind | BotDotState;
  statusLabel?: string;
  unread?: boolean;
  usageLimit?: boolean;
  paused?: boolean;
  className?: string;
  style?: CSSProperties;
}

function defaultRadiusForSize(size: number): number {
  if (size <= 28) {
    return 8;
  }
  if (size <= 44) {
    return 10;
  }
  if (size <= 64) {
    return 12;
  }
  return 16;
}

export function resolveAvatarStatus(options: {
  status?: AvatarStatusKind | BotDotState;
  statusLabel?: string;
  unread?: boolean;
  usageLimit?: boolean;
  paused?: boolean;
}): AvatarStatusKind {
  if (options.usageLimit) {
    return 'usage-limit';
  }
  const s = options.status;
  if (s === 'permission' || s === 'unconfirmed' || s === 'attention') {
    return 'attention';
  }
  if (s === 'failed') {
    return 'failed';
  }
  if (s === 'working' || s === 'monitoring') {
    return 'working';
  }
  if (options.unread || s === 'unread') {
    return 'unread';
  }
  if (options.paused || s === 'paused') {
    return 'paused';
  }
  if (s === 'auth_expired' || s === 'reconnecting' || s === 'warming' || s === 'sleeping') {
    return s;
  }
  if (s === 'disconnected') {
    return 'disconnected';
  }
  return null;
}

export function getAvatarMaskStyle(size: number, hasDot: boolean, dotOnLeft = false): CSSProperties | undefined {
  if (!hasDot) {
    return undefined;
  }
  const cutout = size <= 24 ? 5 : size <= 44 ? 6.5 : 8.5;
  const inset = size <= 24 ? 2 : size <= 44 ? 3 : 4;
  const cx = dotOnLeft ? inset : size - inset;
  const cy = size - inset;
  const mask = `radial-gradient(circle ${cutout}px at ${cx}px ${cy}px, transparent 98%, #000 100%)`;
  return {
    WebkitMaskImage: mask,
    maskImage: mask,
  };
}

function defaultStatusLabel(
  status: AvatarStatusKind,
  tr: (key: string, fallback: string) => string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string | undefined {
  const zh = locale === 'zh-CN';
  switch (status) {
    case 'attention':
    case 'permission':
    case 'unconfirmed':
      return tr('bots.avatar.status.attention', 'Needs your attention');
    case 'failed':
      return tr('bots.avatar.status.failed', 'Action failed');
    case 'working':
    case 'monitoring':
      return tr('bots.avatar.status.working', 'Working');
    case 'unread':
      return tr('bots.avatar.status.unread', 'Unread updates');
    case 'paused':
      return tr('bots.avatar.status.paused', 'Paused');
    case 'sleeping':
      return zh ? '休眠中' : 'Sleeping';
    case 'warming':
      return zh ? '启动中' : 'Starting';
    case 'auth_expired':
      return zh ? '需重新登录' : 'Sign in again';
    case 'reconnecting':
      return zh ? '网络重连中' : 'Reconnecting';
    case 'disconnected':
      return tr('bots.avatar.status.disconnected', 'Disconnected');
    case 'usage-limit':
      return tr('bots.avatar.status.usageLimit', 'Usage limit reached');
    default:
      return undefined;
  }
}

export function AvatarCutoutDot({
  size,
  status,
  label,
}: {
  size: number;
  status: AvatarStatusKind;
  label?: string;
}) {
  if (!status) {
    return null;
  }
  const dotSize = size <= 24 ? 6 : size <= 44 ? 8 : 10;
  const a11yProps = label
    ? { role: 'img' as const, 'aria-label': label, title: label }
    : { 'aria-hidden': true as const };
  if (status === 'usage-limit') {
    return (
      <span
        className="dsh-bots-avatar-dot"
        data-state="usage-limit"
        {...a11yProps}
        style={{
          width: dotSize + 4,
          height: dotSize + 4,
        }}
      >
        <IconGauge size={Math.max(8, dotSize)} strokeWidth={2.2} />
      </span>
    );
  }
  if (status === 'paused') {
    return (
      <span
        className="dsh-bots-avatar-dot"
        data-state="paused"
        {...a11yProps}
        style={{
          width: dotSize + 3,
          height: dotSize + 3,
        }}
      >
        <IconPause size={Math.max(7, dotSize - 1)} strokeWidth={2.4} />
      </span>
    );
  }
  const isPulse = status === 'working' || status === 'warming' || status === 'reconnecting';
  const dotBg = status === 'auth_expired'
    ? 'var(--dsw-alias-state-warn-primary)'
    : (status === 'sleeping' || status === 'warming' || status === 'reconnecting')
      ? 'var(--dsw-alias-state-idle-primary)'
      : undefined;
  return (
    <span
      className={`dsh-bots-avatar-dot ${isPulse ? 'dsh-bots-pulse' : ''}`.trim()}
      data-state={status}
      {...a11yProps}
      style={{
        width: dotSize,
        height: dotSize,
        ...(dotBg ? { background: dotBg } : undefined),
      }}
    />
  );
}

function useResolvedAvatarSrc(
  botId: string | null | undefined,
  avatar: string | null | undefined,
  dataUrlOverride: string | null | undefined,
  skipRemoteRead = false,
): { src: string | null; mascotId: string | null; emoji: string | null } {
  const parsed = parseBotAvatar(avatar ?? null);
  const parsedKind = parsed?.kind ?? null;
  const parsedMascotId = parsed?.kind === 'mascot' && parsed.id ? parsed.id : null;
  const parsedVersion = parsed?.kind === 'upload' && parsed.version ? parsed.version : null;
  const parsedEmoji = parsed?.kind === 'emoji' && parsed.emoji ? parsed.emoji : null;

  // Render mascots directly as .webp (+ -rim.webp on dark tiles) because W1-W8 .svg
  // wrappers embed data:image/webp inside <image>, which Chromium <img> fails to paint.
  const directMascotUrl = parsedMascotId ? mascotAssetUrl(parsedMascotId, 'webp') : null;

  const [asyncSrc, setAsyncSrc] = useState<string | null>(null);

  useEffect(() => {
    if (dataUrlOverride || directMascotUrl) {
      return undefined;
    }
    if (skipRemoteRead) {
      return undefined;
    }
    let cancelled = false;
    if (parsedVersion && botId) {
      void readUploadedAvatarDataUrl(botId, parsedVersion).then((url) => {
        if (!cancelled) {
          setAsyncSrc(url);
        }
      });
    } else {
      setAsyncSrc(null);
    }
    return () => {
      cancelled = true;
    };
  }, [botId, dataUrlOverride, directMascotUrl, parsedKind, parsedVersion, skipRemoteRead]);

  if (dataUrlOverride) {
    return { src: dataUrlOverride, mascotId: null, emoji: null };
  }
  if (directMascotUrl) {
    return { src: directMascotUrl, mascotId: parsedMascotId, emoji: null };
  }
  if (parsedEmoji) {
    return { src: null, mascotId: null, emoji: parsedEmoji };
  }
  return { src: asyncSrc, mascotId: null, emoji: null };
}

export function BotAvatar({
  botId,
  avatar,
  avatarColor,
  name,
  host,
  size = 36,
  radius,
  dataUrlOverride,
  status,
  statusLabel,
  unread,
  usageLimit,
  paused,
  className,
  style,
}: BotAvatarProps) {
  const { locale, tr } = useBotsLocale();
  const hostWithId = host ? { ...host, id: host.id ?? botId ?? undefined } : null;
  const hostTargetKind = hostWithId ? normalizeTargetKind(hostWithId) : 'local';
  const isDeviceShared = isDeviceSharedBot(hostWithId);
  const allBots = useBotsState((state) => (isDeviceShared ? state.bots : EMPTY_BOTS));
  const cloudDevices = useBotsState((state) => (isDeviceShared ? state.cloudDevices : EMPTY_DEVICES));
  const remoteTargetHealth = useBotsState((state) => (hostTargetKind !== 'local' ? state.remoteTargetHealth : EMPTY_REMOTE_HEALTH));
  const effectiveStatus = resolveAvatarStatus({ status, unread, usageLimit, paused });
  const resolvedStatusLabel = statusLabel ?? defaultStatusLabel(effectiveStatus, tr, locale);
  const borderRadius = radius ?? defaultRadiusForSize(size);
  const hostTargetRef = hostWithId && hostTargetKind !== 'local' ? resolveBotTargetRef(hostWithId) : null;
  const hostUxKind = hostWithId && hostTargetKind !== 'local'
    ? botTargetUxState(hostWithId as BotRecord, remoteTargetHealth)?.kind ?? null
    : null;
  const skipRemoteAvatarRead = effectiveStatus === 'sleeping'
    || effectiveStatus === 'warming'
    || effectiveStatus === 'auth_expired'
    || effectiveStatus === 'reconnecting'
    || Boolean(hostTargetRef && !hostTargetRef.targetKey)
    || hostUxKind === 'sleeping'
    || hostUxKind === 'warming'
    || hostUxKind === 'auth_expired'
    || hostUxKind === 'reconnecting';
  const { src, mascotId, emoji } = useResolvedAvatarSrc(botId, avatar, dataUrlOverride, skipRemoteAvatarRead);
  const fallbackChar = botFallback({ avatar: avatar ?? null, name: name ?? '' });
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [imgState, setImgState] = useState<'loading' | 'loaded' | 'error'>('loading');

  useEffect(() => {
    if (!src) {
      setImgState('loading');
      return;
    }
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setImgState('loaded');
    } else {
      setImgState('loading');
    }
  }, [src]);

  const resolvedBg = normalizeBotAvatarColor(avatarColor) ?? DEFAULT_BOT_AVATAR_COLOR;
  const isTransparent = isTransparentBotAvatarColor(resolvedBg);
  const isDarkBg = !isTransparent && isDarkBotAvatarColor(resolvedBg);
  const showWarningRing = effectiveStatus === 'usage-limit';
  const hasCutoutDot = Boolean(effectiveStatus);
  const maskStyle = getAvatarMaskStyle(size, hasCutoutDot, Boolean(host));
  const targetKind = host ? normalizeTargetKind({ ...host, id: host.id ?? botId ?? undefined }) : 'local';
  const cloud = targetKind === 'primary-cloud' || targetKind === 'other-cloud' || targetKind === 'peer-device';
  const takenOver = host?.hostState === 'taken_over' || host?.hostState === 'confirming' || host?.hostState === 'committed_unhealthy';
  const HostIcon = cloud ? IconCloud : IconLaptop;
  const compact = size <= 24;
  let hostLabel: string | undefined;
  if (host) {
    if (takenOver) {
      hostLabel = tr('bots.avatar.host.takenOver');
    } else if (cloud) {
      const badge = resolveBotSourceBadge(
        { ...host, id: host.id ?? botId ?? undefined },
        allBots,
        cloudDevices,
        locale,
      );
      hostLabel = badge?.tooltip ?? tr('bots.avatar.host.cloud');
    } else {
      hostLabel = tr('bots.avatar.host.local');
      const shell = (globalThis.window as Window & { shell?: { hostname?: string } })?.shell;
      const hostName = host.hostName?.trim() || shell?.hostname?.trim();
      if (hostName) hostLabel += ` · ${hostName}`;
    }
  }
  const showImage = Boolean(src && imgState !== 'error');
  const showFallback = !src || imgState !== 'loaded';
  // Render silent fallback placeholder while image is loading (no '?' flash); show glyph only when no src or image failed.
  const showFallbackGlyph = !src || imgState === 'error';

  return (
    <span
      className={`dsh-bots-avatar-wrap ${className ?? ''}`.trim()}
      data-ring={showWarningRing ? 'warning' : undefined}
      title={hostLabel ? [hostLabel, resolvedStatusLabel].filter(Boolean).join(' · ') : resolvedStatusLabel}
      data-host-mark={host ? (compact ? 'compact' : 'regular') : undefined}
      style={{ width: size, height: size, borderRadius, ...style }}
    >
      <span
        className={isTransparent ? 'dsh-bots-avatar-tile dsh-bots-avatar-tile-transparent' : 'dsh-bots-avatar-tile'}
        data-transparent={isTransparent ? 'true' : 'false'}
        data-dark-bg={!isTransparent && isDarkBg ? 'true' : undefined}
        style={{
          position: 'relative',
          width: size,
          height: size,
          borderRadius,
          overflow: 'hidden',
          backgroundColor: isTransparent ? 'transparent' : resolvedBg,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          ...maskStyle,
        }}
      >
        {showFallback && (
          <span
            className="dsh-bots-avatar-fallback"
            aria-hidden={showImage ? 'true' : undefined}
            style={{ fontSize: Math.max(10, Math.round(size * (emoji ? 0.56 : 0.44))) }}
          >
            {showFallbackGlyph ? (emoji ?? fallbackChar) : null}
          </span>
        )}
        {showImage && src && (
          <>
            {mascotId && isDarkBg && (
              <img
                src={mascotAssetUrl(mascotId, 'rim')}
                alt=""
                aria-hidden="true"
                className="dsh-bots-avatar-rim"
                decoding="async"
                draggable={false}
                style={imgState === 'loaded' ? undefined : { opacity: 0 }}
              />
            )}
            <img
              ref={imgRef}
              src={src}
              alt={host ? '' : name ?? 'bot'}
              className="dsh-bots-avatar-img"
              decoding="async"
              draggable={false}
              onLoad={() => setImgState('loaded')}
              onError={() => setImgState('error')}
              style={imgState === 'loaded' ? undefined : { opacity: 0, position: 'absolute', inset: 0 }}
            />
          </>
        )}
      </span>
      <AvatarCutoutDot size={size} status={effectiveStatus} label={resolvedStatusLabel} />
      {host && (
        <span
          className="dsh-bots-avatar-host"
          data-host-badge={targetKind}
          data-host-state={takenOver ? 'taken_over' : undefined}
          role="img"
          aria-label={hostLabel}
          title={hostLabel}
        >
          <HostIcon size={compact ? 10 : 13} strokeWidth={compact ? 2.4 : 2.1} />
        </span>
      )}
    </span>
  );
}

export interface BotGroupAvatarProps {
  members: BotRecord[];
  size?: number;
  unread?: boolean;
  className?: string;
}

export function BotGroupAvatar({
  members,
  size = 36,
  unread,
  className,
}: BotGroupAvatarProps) {
  const visibleCount = members.length > 4 ? 3 : Math.min(4, members.length);
  const visible = members.slice(0, visibleCount);
  const overflow = members.length > 4 ? members.length - 3 : 0;
  const isTwoMembers = members.length === 2;
  const cellSize = isTwoMembers ? Math.floor((size - 3) / 2) : Math.floor((size - 5) / 2);
  const maskStyle = getAvatarMaskStyle(size, Boolean(unread));

  return (
    <span
      className={`dsh-bots-avatar-wrap ${className ?? ''}`.trim()}
      style={{ width: size, height: size }}
    >
      <span
        className="dsh-bots-group-collage"
        style={{
          width: size,
          height: size,
          ...(isTwoMembers ? { alignContent: 'center', gridTemplateRows: 'auto' } : undefined),
          ...maskStyle,
        }}
      >
        {visible.map((bot) => (
          <BotAvatar
            key={bot.id}
            botId={bot.id}
            avatar={bot.avatar}
            avatarColor={bot.avatarColor}
            name={bot.name}
            size={cellSize}
            radius={3}
          />
        ))}
        {overflow > 0 && (
          <span className="dsh-bots-group-collage-more">+{overflow}</span>
        )}
      </span>
      <AvatarCutoutDot size={size} status={unread ? 'unread' : null} />
    </span>
  );
}
