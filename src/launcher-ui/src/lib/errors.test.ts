import { describe, expect, it } from 'vitest';
import { formatError, importFailureLabel, importRefusalLabel } from './errors';

describe('English error localization', () => {
  it('keeps known codes and network failures readable in English', () => {
    expect(formatError('runtime-exited', 'en')).toMatch(/^Desktop exited/);
    expect(formatError('ETIMEDOUT while fetching', 'en')).toMatch(/^Connection timed out/);
  });

  it('replaces unrecognized Chinese prose instead of leaking it into English', () => {
    expect(formatError('无法连接远程主机，请重试。', 'en')).toBe('Operation failed. Try again.');
    expect(formatError({ code: 'new-error', message: '未知错误' }, 'en')).toBe('Operation failed. Try again.');
    expect(importFailureLabel('无法导入该插件', 'en')).toBe('Import failed. Try again.');
    expect(importRefusalLabel('未知拒绝原因', 'en')).toBe('Import did not finish. Try again.');
  });

  it('preserves Chinese copy for the Chinese locale', () => {
    expect(formatError('无法连接远程主机，请重试。', 'zh')).toBe('无法连接远程主机，请重试。');
    expect(importFailureLabel('未知失败', 'zh')).toBe('未知失败');
    expect(importRefusalLabel('未知原因', 'zh')).toBe('导入未完成，请重试。');
  });
});
