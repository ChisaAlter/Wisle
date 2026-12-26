import { useEffect, useRef } from 'react';
import { AlertDialog as BaseAlertDialog } from '@base-ui/react/alert-dialog';
import { LoaderCircle } from 'kubai-icons-react/line';
import { Button } from './button';

export interface ConfirmState {
  title: string;
  body: string;
  confirmText: string;
  cancelText: string | null;
  danger?: boolean;
  loading?: boolean;
}

export function ConfirmDialog({
  state,
  onSettle,
}: {
  state: ConfirmState | null;
  onSettle: (ok: boolean) => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const open = Boolean(state);

  useEffect(() => {
    if (!open || !state) return;
    const timer = requestAnimationFrame(() => {
      if (state.loading) return;
      if (state.cancelText !== null) cancelRef.current?.focus();
      else okRef.current?.focus();
    });
    return () => cancelAnimationFrame(timer);
  }, [open, state]);

  return (
    <BaseAlertDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !state?.loading) onSettle(false);
      }}
    >
      <BaseAlertDialog.Portal>
        <BaseAlertDialog.Backdrop className="launcher-dialog-backdrop fixed inset-0 z-[100]" />
        <div
          id="app-confirm"
          className="fixed inset-0 z-[101] flex items-center justify-center p-6 pointer-events-none"
        >
          <BaseAlertDialog.Popup
            data-slot="dialog"
            className="launcher-dialog-popup pointer-events-auto flex max-h-[calc(100dvh-48px)] w-full max-w-[400px] flex-col gap-3 p-5 outline-none"
          >
            <BaseAlertDialog.Title
              id="app-confirm-title"
              className="m-0 flex items-center gap-2 text-[15px] font-semibold leading-6 text-[var(--ink-primary)]"
            >
              {state?.loading ? (
                <LoaderCircle size={16} strokeWidth={2} trigger="none" className="launcher-spinner text-[var(--accent)]" aria-hidden="true" />
              ) : null}
              {state?.title}
            </BaseAlertDialog.Title>
            <BaseAlertDialog.Description
              id="app-confirm-body"
              className="selectable m-0 max-h-[55vh] overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-5 text-[var(--ink-secondary)]"
            >
              {state?.body}
            </BaseAlertDialog.Description>
            {!state?.loading ? (
              <div className="mt-1 flex items-center justify-end gap-2">
                {state?.cancelText !== null ? (
                  <Button
                    ref={cancelRef}
                    id="app-confirm-cancel"
                    variant="secondary"
                    size="md"
                    onClick={() => onSettle(false)}
                  >
                    {state?.cancelText}
                  </Button>
                ) : null}
                <Button
                  ref={okRef}
                  id="app-confirm-ok"
                  variant={state?.danger ? 'danger' : 'primary'}
                  size="md"
                  onClick={() => onSettle(true)}
                >
                  {state?.confirmText}
                </Button>
              </div>
            ) : null}
          </BaseAlertDialog.Popup>
        </div>
      </BaseAlertDialog.Portal>
    </BaseAlertDialog.Root>
  );
}
