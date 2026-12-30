import React from 'react';
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { cloudPath, laptopPath, smallLaptopPath } from '../../../dsh-shared/lib/execution-icons.mjs';

export {
  IconEllipsisOutlineRegular as IconMore,
  IconRefreshOutlineRegular as IconRefresh,
  IconShareOutlineRegular as IconShare,
  IconBranchOutlineRegular as IconFork,
  IconCheckOutlineRegular as IconCheck,
  IconChevronRightOutlineRegular as IconChevronRight,
  IconCloseOutlineRegular as IconClose,
  IconGlobeOutlineRegular as IconOtherCloud,
  IconShieldOutlineRegular as IconShield,
  IconWarningTriangleOutlineRegular as IconWarn,
} from '@deepseek-ai/dsh-client-ui-primitives';

// The four execution targets share the same physical stroke as the host sprite.
// Apply vectorEffect to each painted shape, as SVG does not inherit it.
function DeviceOutline({ size = 16, children }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="var(--dsw-icon-stroke-regular, 1px)" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export function IconLocal({ size = 16 }) {
  return (
    <DeviceOutline size={size}>
      <path d={size < 14 ? smallLaptopPath : laptopPath} vectorEffect="non-scaling-stroke" />
    </DeviceOutline>
  );
}

export function IconDesktop({ size }) {
  return (
    <DeviceOutline size={size}>
      <rect x="3" y="4" width="18" height="12" rx="2" vectorEffect="non-scaling-stroke" />
      <path d="M8 20h8M12 16v4" vectorEffect="non-scaling-stroke" />
    </DeviceOutline>
  );
}

export function IconCloud({ size }) {
  return (
    <DeviceOutline size={size}>
      <path d={cloudPath} vectorEffect="non-scaling-stroke" />
    </DeviceOutline>
  );
}

export function IconPeer({ size }) {
  return (
    <DeviceOutline size={size}>
      <rect x="2" y="4" width="13" height="10" rx="2" vectorEffect="non-scaling-stroke" />
      <rect x="13" y="10" width="9" height="10" rx="2" vectorEffect="non-scaling-stroke" />
      <path d="M2 17h8" vectorEffect="non-scaling-stroke" />
    </DeviceOutline>
  );
}

export function WisleBrandGlyph({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3.2 14.3c0-4.4 3.6-7.6 8.3-7.6 3.7 0 6.5 2 7.5 5.1.8-.3 1.8-1 2.2-2.1.2-.5.8-.6 1.2-.3.5.4.7 1.3.4 2.4-.4 1.3-1.4 2.4-2.7 2.9-.7 1.7-2.4 2.8-4.7 2.8H7.1c-2.3 0-3.9-1.2-3.9-3.2Zm4.6-2.1a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 0 0-2.2 0Z" />
      <path d="M5.5 19.3c2-.9 3.6-.9 5.5 0 1.5.7 2.8.7 4.4 0 .6-.3 1.3 0 1.5.6.2.6 0 1.2-.6 1.5-2.1.9-4 .9-6 0-1.4-.6-2.6-.6-4.1 0-.6.3-1.2 0-1.5-.6-.2-.6 0-1.2.8-1.5Z" opacity="0.72" />
    </svg>
  );
}

export function TargetKindIcon({ kind, size = 16 }) {
  if (kind === 'primary-cloud') return <IconCloud size={size} />;
  if (kind === 'other-cloud') return <IconGlobeOutlineRegular size={size} />;
  if (kind === 'peer-device') return <IconPeer size={size} />;
  return <IconLocal size={size} />;
}
