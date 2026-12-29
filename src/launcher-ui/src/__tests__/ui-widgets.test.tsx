import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ToastStack, type NoticeItem } from '@/components/ui/toast';
import { ProgressBar } from '@/components/ui/progress';

function renderWithI18n(node: React.ReactElement) {
  return render(<I18nProvider>{node}</I18nProvider>);
}

describe('ToastStack behavior', () => {
  beforeEach(() => {
    document.documentElement.lang = 'zh-CN';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('expands and collapses details while pausing auto-dismiss until collapsed', () => {
    const onDismiss = vi.fn();
    const notice: NoticeItem = {
      id: 'n1',
      title: '启动提示',
      body: '插件异常',
      detail: 'SyntaxError: Unexpected token at index.js:12',
      tone: 'error',
      holdMs: 2000,
    };

    renderWithI18n(<ToastStack notices={[notice]} onDismiss={onDismiss} />);

    const toast = screen.getByRole('alert');
    expect(toast).toHaveAttribute('data-tone', 'error');
    expect(screen.queryByText(notice.detail!)).not.toBeInTheDocument();

    // Expand details before auto-dismiss fires.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    expect(screen.getByText(notice.detail!)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收起详情' })).toBeInTheDocument();

    // Auto-dismiss must stay paused while details are expanded.
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // Collapsing details resumes auto-dismiss timer.
    fireEvent.click(screen.getByRole('button', { name: '收起详情' }));
    expect(screen.queryByText(notice.detail!)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看详情' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith('n1');
  });

  it('pauses auto-dismiss on hover and resumes on mouseLeave', () => {
    const onDismiss = vi.fn();
    const notice: NoticeItem = {
      id: 'n2',
      body: '悬停暂停测试',
      tone: 'info',
      holdMs: 3000,
    };

    renderWithI18n(<ToastStack notices={[notice]} onDismiss={onDismiss} />);
    const toast = screen.getByRole('status');

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    fireEvent.mouseEnter(toast);

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledWith('n2');
  });

  it('pauses auto-dismiss on focus and resumes on blur', () => {
    const onDismiss = vi.fn();
    const notice: NoticeItem = {
      id: 'n3',
      body: '焦点暂停测试',
      detail: 'focus detail',
      tone: 'warning',
      holdMs: 2500,
    };

    renderWithI18n(<ToastStack notices={[notice]} onDismiss={onDismiss} />);
    const detailsBtn = screen.getByRole('button', { name: '查看详情' });

    fireEvent.focus(detailsBtn);
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.blur(detailsBtn);
    act(() => {
      vi.advanceTimersByTime(2499);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledWith('n3');
  });

  it('dismisses the latest notice on Escape and honors holdMs=0', () => {
    const onDismiss = vi.fn();
    const notices: NoticeItem[] = [
      { id: 'first', body: '第一条', tone: 'info', holdMs: 0 },
      { id: 'second', body: '第二条', tone: 'success', holdMs: 0 },
    ];

    renderWithI18n(<ToastStack notices={notices} onDismiss={onDismiss} />);

    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith('second');
  });
});

describe('ProgressBar accessibility', () => {
  it('omits aria-valuenow when indeterminate (value=null)', () => {
    render(<ProgressBar value={null} aria-label="正在安装桌面端" />);
    const bar = screen.getByRole('progressbar', { name: '正在安装桌面端' });
    expect(bar).not.toHaveAttribute('aria-valuenow');
  });

  it('sets rounded and clamped aria-valuenow when determinate', () => {
    const { rerender } = render(<ProgressBar value={42.6} aria-label="下载进度" />);
    let bar = screen.getByRole('progressbar', { name: '下载进度' });
    expect(bar).toHaveAttribute('aria-valuenow', '43');

    rerender(<ProgressBar value={-15} aria-label="下载进度" />);
    bar = screen.getByRole('progressbar', { name: '下载进度' });
    expect(bar).toHaveAttribute('aria-valuenow', '0');

    rerender(<ProgressBar value={140} aria-label="下载进度" />);
    bar = screen.getByRole('progressbar', { name: '下载进度' });
    expect(bar).toHaveAttribute('aria-valuenow', '100');
  });
});
