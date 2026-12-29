import React, { useId, useLayoutEffect, useRef, useState } from 'react';

// A held key must not close the surrounding Settings dialog as well.
export function dismissOnEscape(event, dismiss) {
  if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) dismiss();
}

// Lock synchronously so two submit events in the same render cannot both dispatch.
export function usePendingAction(onBusyChange) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  async function run(action) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusyChange?.(true);
    try {
      return await action();
    } finally {
      pending.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  }
  return { busy, run };
}

// Feedback belongs to the form that submitted it. Never copy the field value
// into React state or an error message.
export function useFieldError() {
  const id = useId();
  const [problem, setProblem] = useState(null);
  const formRef = useRef(null);
  useLayoutEffect(() => {
    const form = formRef.current;
    if (!form || !problem?.field) return;
    // A slow server response must not pull focus out of a different section.
    if (document.activeElement === document.body || form.contains(document.activeElement)) {
      form.elements.namedItem(problem.field)?.focus();
    }
  }, [problem]);
  function clear() { setProblem(null); }
  function field(name) {
    const invalid = problem?.field === name;
    return {
      name,
      'aria-invalid': invalid || undefined,
      'aria-describedby': invalid ? id : undefined,
      onChange: () => { if (invalid || !problem?.field) clear(); },
    };
  }
  function feedback(name = null) {
    return problem && problem.field === name
      ? <span className="dshc-form-error" id={id} role="alert">{problem.message}</span>
      : null;
  }
  return { formRef, field, clear, report: (field, message) => setProblem({ field, message }), feedback };
}

/** Keep a field identifiable after autofill and keep its error beside the input. */
export function AccountField({ caption, feedback, inputRef, className = '', ...input }) {
  return (
    <div className="dshc-field">
      <label>
        <span>{caption}</span>
        <input ref={inputRef} className={'dshc-text-input ' + className} {...input} />
      </label>
      {feedback(input.name)}
    </div>
  );
}

/** Keep the original button in place as Cancel. Removing an item requires
 * activating the new, explicit confirmation button. */
export function ConfirmAction({ label, target, confirm, busy, onConfirm, onCancel, variant = 'ghost', ...attributes }) {
  const [asking, setAsking] = useState(false);
  const trigger = useRef(null);
  const confirmButton = useRef(null);
  function cancel() {
    if (busy) return;
    setAsking(false);
    onCancel?.();
    trigger.current?.focus({ preventScroll: true });
  }
  async function accept() {
    if (busy) return;
    const ok = await onConfirm();
    if (ok) setAsking(false);
    else requestAnimationFrame(() => {
      if (document.activeElement === document.body) confirmButton.current?.focus({ preventScroll: true });
    });
  }
  return (
    <div className="dshc-actions dshc-confirm" role="group" aria-label={label + ' · ' + target}
      aria-busy={busy} onKeyDown={asking ? (event) => dismissOnEscape(event, cancel) : undefined}>
      <button ref={trigger} type="button" className={'dshc-btn-sm ' + variant} {...attributes}
        aria-expanded={asking} disabled={busy} onClick={() => asking ? cancel() : setAsking(true)}>
        {asking ? '取消' : label}
      </button>
      {asking && (
        <button ref={confirmButton} type="button" className="dshc-btn-sm danger-subtle" disabled={busy}
          data-dshc-confirm="" onClick={() => void accept()}>{confirm}</button>
      )}
    </div>
  );
}
