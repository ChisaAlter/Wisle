// AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.
// Source: vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css
// Overrides: scripts/token-mirrors.config.json
// Regenerate with: npm run generate:tokens
/** standalone 页面使用的基础颜色和版面样式。 */
export const STANDALONE_THEME_CSS = `
:root {
  color-scheme: light;
  --dsh-font-family-text-default: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif;
  --dsw-font-family: var(--dsh-font-family-text-default);
  --dsh-font-family-code-default: 'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, 'Liberation Mono', Menlo, Courier, 'PingFang SC', 'Microsoft YaHei';
  --ds-font-family-code: var(--dsh-font-family-code-default);
  --dsw-radius-xs: 4px;
  --dsw-radius-sm: 8px;
  --dsw-radius-md: 12px;
  --dsw-radius-button-sm: 14px;
  --dsw-radius-button: 18px;
  --ds-transition-duration: 0.2s;
  --ds-transition-duration-fast: 0.1s;
  --ds-transition-duration-slow: 0.3s;
  --dsw-shadow-lv1: 0 2px 4px 0 rgba(0, 0, 0, 0.05);
  --dsw-shadow-lv2: 0 4px 12px 0 rgba(0, 0, 0, 0.02), 0 2px 8px 0 rgba(0, 0, 0, 0.04);
  --dsw-shadow-lv3: 0 0 1px 0 rgba(0, 0, 0, 0.2), 0 0 4px 0 rgba(0, 0, 0, 0.02), 0 12px 32px 0 rgba(0, 0, 0, 0.08);
  --dsw-static-neutral-bluish-00: rgb(255, 255, 255);
  --dsw-static-neutral-bluish-50: rgb(249, 250, 251);
  --dsw-static-neutral-bluish-300: rgb(207, 211, 214);
  --dsw-static-neutral-bluish-400: rgb(173, 178, 184);
  --dsw-static-neutral-bluish-600: rgb(129, 133, 140);
  --dsw-static-neutral-bluish-700: rgb(97, 102, 107);
  --dsw-static-neutral-bluish-800: rgb(53, 54, 56);
  --dsw-static-neutral-bluish-850: rgb(44, 44, 46);
  --dsw-static-neutral-bluish-875: rgb(35, 35, 36);
  --dsw-static-neutral-bluish-900: rgb(27, 27, 28);
  --dsw-static-neutral-bluish-950: rgb(21, 21, 23);
  --dsw-static-neutral-bluish-1000: rgb(15, 17, 21);
  --dsw-static-deepseek-100: rgb(228, 237, 253);
  --dsw-static-deepseek-300: rgb(183, 200, 254);
  --dsw-static-deepseek-400: rgb(122, 170, 255);
  --dsw-static-deepseek-450: rgb(86, 134, 254);
  --dsw-static-deepseek-500: rgb(65, 118, 230);
  --dsw-static-deepseek-800: rgb(52, 65, 91);
  --dsw-static-blue-450: rgb(77, 147, 248);
  --dsw-static-green-100: rgb(230, 250, 237);
  --dsw-static-green-400: rgb(78, 209, 126);
  --dsw-static-green-500: rgb(34, 197, 94);
  --dsw-static-green-900: rgb(35, 60, 44);
  --dsw-static-amber-100: rgb(254, 245, 231);
  --dsw-static-amber-400: rgb(247, 173, 49);
  --dsw-static-amber-500: rgb(245, 158, 11);
  --dsw-static-amber-600: rgb(221, 134, 41);
  --dsw-static-amber-900: rgb(39, 36, 31);
  --dsw-static-red-400: rgb(242, 90, 90);
  --dsw-static-red-600: rgb(236, 19, 19);
  --dsw-alias-bg-base: rgb(255, 255, 255);
  --dsw-alias-bg-layer-1: rgb(255, 255, 255);
  --dsw-alias-bg-layer-2: rgb(255, 255, 255);
  --dsw-alias-bg-layer-3: rgb(255, 255, 255);
  --dsw-alias-settings-card-fill: var(--dsw-alias-bg-layer-2);
  --dsh-panel-card-bg: rgb(255, 255, 255);
  --dsw-alias-border-l1: rgba(0, 0, 0, 0.04);
  --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
  --dsw-alias-border-l3: rgba(0, 0, 0, 0.12);
  --dsw-alias-interactive-bg-hover: rgba(38, 49, 72, 0.06);
  --dsw-alias-interactive-bg-active: rgba(38, 49, 72, 0.1);
  --dsw-alias-bg-module-platform: rgb(245, 246, 247);
  --dsw-alias-bg-mask-photo: rgba(0, 0, 0, 0.88);
  --dsw-alias-brand-primary: rgb(15, 17, 21);
  --dsw-alias-button-primary-fill: rgb(15, 17, 21);
  --dsw-alias-button-primary-hover: rgb(67, 69, 74);
  --dsw-alias-label-primary-foreground: rgb(255, 255, 255);
  --dsw-alias-label-on-color: rgb(255, 255, 255);
  --dsw-alias-switch-thumb: rgb(255, 255, 255);
  --dsw-specific-input-major: var(--dsw-alias-bg-layer-1);
  --dsw-specific-menu: var(--dsw-alias-bg-layer-2);
  --dsw-alias-label-primary: rgb(15, 17, 21);
  --dsw-alias-label-secondary: rgb(97, 102, 107);
  --dsw-alias-label-tertiary: rgb(129, 133, 140);
  --dsw-alias-label-caption: rgb(173, 178, 184);
  --dsw-alias-markdown-code-block: rgb(249, 250, 251);
  --dsh-codeblock-bg: rgb(249, 250, 251);
  --dsw-alias-link: rgb(65, 118, 230);
  --dsw-alias-state-business-primary: rgb(65, 118, 230);
  --dsw-alias-state-business-tertiary: rgb(228, 237, 253);
  --dsh-accent-soft: color-mix(in srgb, rgb(65, 118, 230) 10%, transparent);
  --dsh-accent-ring: color-mix(in srgb, rgb(65, 118, 230) 22%, transparent);
  --dsw-alias-state-success-primary: rgb(34, 197, 94);
  --dsw-alias-state-success-secondary: rgb(78, 209, 126);
  --dsw-alias-state-success-tertiary: rgb(230, 250, 237);
  --dsw-alias-state-warn-label: rgb(221, 134, 41);
  --dsw-alias-state-warn-primary: rgb(245, 158, 11);
  --dsw-alias-state-warn-secondary: rgb(247, 173, 49);
  --dsw-alias-state-warn-tertiary: rgb(254, 245, 231);
  --dsw-alias-state-error-primary: rgb(236, 19, 19);
  --dsw-alias-state-error-secondary: rgb(242, 90, 90);
  --dsh-panel-elevated-surface-bg: var(--dsw-static-neutral-bluish-00);
  --dsw-alias-fill-hover: var(--dsw-alias-interactive-bg-hover);
  --dsw-alias-markdown-hr: var(--dsw-alias-border-l2);
}

body[data-ds-dark-theme] {
  color-scheme: dark;
  --dsw-alias-bg-base: rgb(21, 21, 23);
  --dsw-alias-bg-layer-1: rgb(35, 35, 36);
  --dsw-alias-bg-layer-2: rgb(44, 44, 46);
  --dsw-alias-bg-layer-3: rgb(53, 54, 56);
  --dsw-alias-settings-card-fill: var(--dsw-alias-bg-layer-2);
  --dsh-panel-card-bg: rgb(44, 44, 46);
  --dsw-alias-border-l1: rgba(255, 255, 255, 0.06);
  --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
  --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
  --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
  --dsw-alias-interactive-bg-active: rgba(255, 255, 255, 0.14);
  --dsw-alias-bg-module-platform: rgb(53, 54, 56);
  --dsw-alias-brand-primary: rgb(249, 250, 251);
  --dsw-alias-button-primary-fill: rgb(249, 250, 251);
  --dsw-alias-button-primary-hover: rgb(235, 238, 242);
  --dsw-specific-input-major: var(--dsw-alias-bg-layer-2);
  --dsw-specific-menu: var(--dsw-alias-bg-layer-2);
  --dsw-alias-link: rgb(122, 170, 255);
  --dsw-alias-label-primary-foreground: rgb(15, 17, 21);
  --dsw-alias-label-on-color: rgb(255, 255, 255);
  --dsw-alias-switch-thumb: rgb(173, 178, 184);
  --dsw-alias-label-primary: rgb(249, 250, 251);
  --dsw-alias-label-secondary: rgb(207, 211, 214);
  --dsw-alias-label-tertiary: rgb(173, 178, 184);
  --dsw-alias-label-caption: rgb(129, 133, 140);
  --dsw-alias-markdown-code-block: rgb(27, 27, 28);
  --dsh-codeblock-bg: rgb(27, 27, 28);
  --dsw-alias-state-business-primary: rgb(122, 170, 255);
  --dsw-alias-state-business-tertiary: rgb(52, 65, 91);
  --dsh-accent-soft: color-mix(in srgb, rgb(122, 170, 255) 15%, transparent);
  --dsh-accent-ring: color-mix(in srgb, rgb(122, 170, 255) 30%, transparent);
  --dsw-alias-state-success-primary: rgb(34, 197, 94);
  --dsw-alias-state-success-secondary: rgb(78, 209, 126);
  --dsw-alias-state-success-tertiary: rgb(35, 60, 44);
  --dsw-alias-state-warn-label: rgb(221, 134, 41);
  --dsw-alias-state-warn-primary: rgb(245, 158, 11);
  --dsw-alias-state-warn-secondary: rgb(247, 173, 49);
  --dsw-alias-state-warn-tertiary: rgb(39, 36, 31);
  --dsw-alias-state-error-primary: rgb(242, 90, 90);
  --dsw-alias-state-error-secondary: rgb(242, 90, 90);
  --dsh-panel-elevated-surface-bg: var(--dsw-alias-bg-layer-2);
  --dsw-alias-fill-hover: var(--dsw-alias-interactive-bg-hover);
  --dsw-alias-markdown-hr: var(--dsw-alias-border-l2);
}

html { min-height: 100%; }
body { margin: 0; min-height: 100vh; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: 400 14px/22px var(--dsw-font-family); }
#genui-root { width: min(960px, calc(100% - 32px)); margin: 0 auto; padding: 24px 0; }
`
