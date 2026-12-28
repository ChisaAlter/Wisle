import React from 'react';
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { cloudPath, laptopPath, smallLaptopPath } from '../../../dsh-shared/lib/execution-icons.mjs';

export {
  IconBranchOutlineRegular as IconFork,
  IconCheckOutlineRegular as IconCheck,
  IconChevronRightOutlineRegular as IconChevronRight,
  IconChevronUpOutlineRegular as IconChevronUp,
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

export function TargetKindIcon({ kind, size = 16 }) {
  if (kind === 'primary-cloud') return <IconCloud size={size} />;
  if (kind === 'other-cloud') return <IconGlobeOutlineRegular size={size} />;
  if (kind === 'peer-device') return <IconPeer size={size} />;
  return <IconLocal size={size} />;
}
