import { existsSync } from 'node:fs';
import path from 'node:path';

/** Mount the production session services and native tool registry shipped by the selected host. */
export function hostServicePackages(hostRoot) {
  // DSH 0.3 splits the session store and data service out of the session types
  // package and dispatches native tools through a registry.
  const split = existsSync(path.join(hostRoot, 'packages/core/session-data/package.json'));
  return [
    '@deepseek-ai/dsh-llm',
    ...(split ? ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-data-persisted'] : ['@deepseek-ai/dsh-session']),
    '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-fs-local', '@deepseek-ai/dsh-working-directory',
    '@deepseek-ai/dsh-tools', split ? '@deepseek-ai/dsh-tool-registry-native' : '@deepseek-ai/dsh-tool-executor-native',
    '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-user-approval', '@deepseek-ai/dsh-user-questions',
  ];
}
