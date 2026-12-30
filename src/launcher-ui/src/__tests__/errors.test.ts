import { describe, expect, it } from 'vitest';
import { formatError } from '@/lib/errors';

describe('launcher diagnostic messages', () => {
  it.each([
    { status: 'error', message: 'fetch failed' },
    new TypeError('Failed to fetch'),
    "Error invoking remote method 'shell:check-update': TypeError: fetch failed",
  ])('explains an unreachable server for %j', (error) => {
    expect(formatError(error, 'zh')).toBe('无法连接下载服务器，请检查网络后重试。');
    expect(formatError(error, 'en')).toBe('Cannot reach download server. Check your network and retry.');
  });

  it('retains a specific cause and does not rewrite other operations', () => {
    expect(formatError('fetch failed: ECONNREFUSED', 'zh')).toBe('连接超时或被中断，请检查网络后重试。');
    expect(formatError('fetch failed: checksum mismatch', 'en')).toContain('checksum mismatch');
    expect(formatError('Git fetch failed for repo', 'en')).toBe('Git fetch failed for repo');
  });
});
