/**
 * Compact SVG icons and primitive icon wrappers shared by the hybrid
 * execution target selector, session header actions, and context menus.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';

const h = React.createElement;
const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

export function CloudOutlineIcon({ size = 16 } = {}) {
  return h(
    'svg',
    { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M4.75 12.25h6.5a2.75 2.75 0 0 0 .44-5.46A4 4 0 0 0 4.08 5.6 2.75 2.75 0 0 0 4.75 12.25Z',
      stroke: 'currentColor',
      strokeWidth: 1.25,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  );
}

export function LaptopIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('rect', { x: 2.25, y: 3, width: 11.5, height: 7.75, rx: 1.4 }),
    h('path', { d: 'M1 12.75h14' }),
  );
}

export function ServerIcon({ size = 16 }) {
  const Icon = Primitives.IconServerOutline16;
  if (isComponentType(Icon)) return h(Icon, { size });
  return h(
    'svg',
    { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('rect', { x: 2.25, y: 2.5, width: 11.5, height: 4.5, rx: 1.25, stroke: 'currentColor', strokeWidth: 1.25 }),
    h('rect', { x: 2.25, y: 9, width: 11.5, height: 4.5, rx: 1.25, stroke: 'currentColor', strokeWidth: 1.25 }),
    h('circle', { cx: 4.5, cy: 4.75, r: 0.75, fill: 'currentColor' }),
    h('circle', { cx: 4.5, cy: 11.25, r: 0.75, fill: 'currentColor' }),
  );
}

export function UploadIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M8 10.25V2.5' }),
    h('path', { d: 'M5 5.25 8 2.25l3 3' }),
    h('path', { d: 'M2.75 10.5v2a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-2' }),
  );
}

export function DownloadIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M8 2.25V10' }),
    h('path', { d: 'M5 7.25 8 10.25l3-3' }),
    h('path', { d: 'M2.75 10.5v2a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-2' }),
  );
}

export function TransferIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M3 5.25h10' }),
    h('path', { d: 'M10.5 2.75 13 5.25l-2.5 2.5' }),
    h('path', { d: 'M13 10.75H3' }),
    h('path', { d: 'M5.5 8.25 3 10.75l2.5 2.5' }),
  );
}

export function ChevronDownIcon() {
  const Icon = Primitives.IconChevronDownOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 12, className: 'dshc-machineChevron' });
  return h(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', className: 'dshc-machineChevron', 'aria-hidden': 'true' },
    h('path', { d: 'M3 4.5 6 7.5 9 4.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}

export function ChevronUpIcon() {
  const Icon = Primitives.IconChevronUpOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 12, className: 'dshc-machineChevron' });
  return h(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', className: 'dshc-machineChevron', 'aria-hidden': 'true' },
    h('path', { d: 'M3 7.5 6 4.5 9 7.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}

export function CheckIcon() {
  const Icon = Primitives.IconCheckOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 14 });
  return h(
    'svg',
    { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M3.5 8.5 6.5 11.5 12.5 5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  );
}
