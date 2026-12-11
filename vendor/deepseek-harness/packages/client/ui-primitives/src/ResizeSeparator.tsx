import type { HTMLAttributes, KeyboardEvent, ReactNode } from 'react'
import clsx from 'clsx'
import css from './ResizeSeparator.module.css'

/** Default keyboard resize increment in pixels. */
export const DEFAULT_RESIZE_STEP = 24

/** Default keyboard page-resize increment in pixels. */
export const DEFAULT_RESIZE_PAGE_STEP = 96

/** Props for the keyboard-operable `ResizeSeparator` primitive. */
export interface ResizeSeparatorProps extends Omit<HTMLAttributes<HTMLDivElement>, 'role' | 'tabIndex' | 'onChange'> {
  /** Axis of the separator line (`horizontal` resizes height; `vertical` resizes width). */
  orientation: 'horizontal' | 'vertical'
  /** Accessible name describing what pane edge this separator resizes. */
  label: string
  /** Current size value announced via `aria-valuenow`. */
  value: number
  /** Minimum allowed size value announced via `aria-valuemin`. */
  min: number
  /** Maximum allowed size value announced via `aria-valuemax`. */
  max: number
  /** Increment for arrow key presses (defaults to `DEFAULT_RESIZE_STEP`). */
  step?: number | undefined
  /** Increment for PageUp/PageDown key presses (defaults to `DEFAULT_RESIZE_PAGE_STEP`). */
  pageStep?: number | undefined
  /** Invert arrow and page direction when moving up/right shrinks the controlled pane. */
  invert?: boolean | undefined
  /** Called with the clamped next value when the user resizes via keyboard. */
  onChange: (next: number) => void
}

function clampValue(next: number, min: number, max: number): number {
  const upper = Math.max(min, max)
  return Math.min(Math.max(next, min), upper)
}

/**
 * Keyboard-operable window-splitter separator exposing ARIA range attributes
 * and `:focus-visible` styling while forwarding pointer drag handlers.
 * @param props - separator orientation, bounds, current value, and change callback.
 * @returns a focusable separator element.
 */
export function ResizeSeparator({
  orientation,
  label,
  value,
  min,
  max,
  step = DEFAULT_RESIZE_STEP,
  pageStep = DEFAULT_RESIZE_PAGE_STEP,
  invert = false,
  onChange,
  onKeyDown,
  className,
  ...rest
}: ResizeSeparatorProps): ReactNode {
  const clampedValue = clampValue(value, min, max)
  const sign = invert ? -1 : 1

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    onKeyDown?.(event)
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    let next: number | undefined
    switch (event.key) {
      case 'ArrowUp':
      case 'ArrowRight':
        next = clampedValue + sign * step
        break
      case 'ArrowDown':
      case 'ArrowLeft':
        next = clampedValue - sign * step
        break
      case 'PageUp':
        next = clampedValue + sign * pageStep
        break
      case 'PageDown':
        next = clampedValue - sign * pageStep
        break
      case 'Home':
        next = min
        break
      case 'End':
        next = Math.max(min, max)
        break
      default:
        return
    }
    event.preventDefault()
    onChange(clampValue(next, min, max))
  }

  return (
    <div
      {...rest}
      className={clsx(css.separator, className)}
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={Math.max(min, max)}
      aria-valuenow={clampedValue}
      onKeyDown={handleKeyDown}
    />
  )
}
