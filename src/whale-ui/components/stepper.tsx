import React, { useId } from "react";
import { z } from "zod";
import { reactive, useStateField } from "@whale-ui/react";
import { define, Glyph } from "./common";
import { dataFunctions } from "../functions/data";

const isZh = () => typeof document !== "undefined" && /^zh\b/i.test(document.documentElement.lang);
const tr = (en: string, zh: string) => (isZh() ? zh : en);

function decimalPlaces(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const text = String(value).toLowerCase();
  const expIdx = text.indexOf("e-");
  if (expIdx !== -1) {
    const base = text.slice(0, expIdx);
    const dot = base.indexOf(".");
    const frac = dot === -1 ? 0 : base.length - dot - 1;
    return frac + Number(text.slice(expIdx + 2));
  }
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : text.length - dot - 1;
}

function snapValue(value: number, step: number, reference: number): number {
  const decimals = Math.min(10, Math.max(decimalPlaces(step), decimalPlaces(reference)));
  if (decimals === 0) return Math.round(value);
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function formatStepperValue(value: number, unit?: string): string {
  const places = decimalPlaces(value);
  if (unit === "$") return dataFunctions.Format({ value, kind: "currency", currency: "USD" });
  if (unit === "%") {
    return dataFunctions.Format({ value, kind: "percent", ...(places > 0 ? { decimals: places } : {}) });
  }
  const formatted = dataFunctions.Format({ value, ...(places > 3 ? { decimals: places } : {}) });
  if (!unit) return formatted;
  return /^[A-Za-z]/.test(unit) ? `${formatted} ${unit}` : `${formatted}${unit}`;
}

function StepperView(p: {
  value: unknown;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  unit?: string;
}) {
  const field = useStateField(p.label ?? "value", p.value);
  const labelId = useId();
  const step = typeof p.step === "number" && Number.isFinite(p.step) && p.step > 0 ? p.step : 1;
  const rawMin = typeof p.min === "number" && Number.isFinite(p.min) ? p.min : undefined;
  const rawMax = typeof p.max === "number" && Number.isFinite(p.max) ? p.max : undefined;
  const min = rawMin !== undefined && rawMax !== undefined ? Math.min(rawMin, rawMax) : rawMin;
  const max = rawMin !== undefined && rawMax !== undefined ? Math.max(rawMin, rawMax) : rawMax;

  const current = typeof field.value === "number" && Number.isFinite(field.value) ? field.value : (min ?? 0);
  const atMin = min !== undefined && current <= min;
  const atMax = max !== undefined && current >= max;
  const formatted = formatStepperValue(current, p.unit);

  const commit = (candidate: number) => {
    let next = snapValue(candidate, step, current);
    if (min !== undefined && next < min) next = min;
    if (max !== undefined && next > max) next = max;
    if (Object.is(next, -0)) next = 0;
    if (next !== current || field.value !== next) field.setValue(next);
  };

  const decrement = () => {
    if (!atMin) commit(current - step);
  };
  const increment = () => {
    if (!atMax) commit(current + step);
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowUp" || event.key === "ArrowRight") {
      event.preventDefault();
      increment();
    } else if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
      event.preventDefault();
      decrement();
    } else if (event.key === "PageUp") {
      event.preventDefault();
      if (!atMax) commit(current + step * 10);
    } else if (event.key === "PageDown") {
      event.preventDefault();
      if (!atMin) commit(current - step * 10);
    } else if (event.key === "Home" && min !== undefined) {
      event.preventDefault();
      commit(min);
    } else if (event.key === "End" && max !== undefined) {
      event.preventDefault();
      commit(max);
    }
  };

  const decLabel = p.label ? tr(`Decrease ${p.label}`, `减少${p.label}`) : tr("Decrease", "减少");
  const incLabel = p.label ? tr(`Increase ${p.label}`, `增加${p.label}`) : tr("Increase", "增加");

  const control = (
    <div
      className="whale-stepper"
      role="group"
      aria-labelledby={p.label ? labelId : undefined}
      aria-label={p.label ? undefined : tr("Stepper", "步进器")}
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        className="whale-stepper-btn"
        disabled={atMin}
        aria-label={decLabel}
        onClick={decrement}
      >
        <Glyph name="minus" size={14} />
      </button>
      <output
        className="whale-stepper-value"
        role="spinbutton"
        tabIndex={0}
        aria-labelledby={p.label ? labelId : undefined}
        aria-label={p.label ? undefined : tr("Value", "数值")}
        aria-valuenow={current}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={formatted}
      >
        {formatted}
      </output>
      <button
        type="button"
        className="whale-stepper-btn"
        disabled={atMax}
        aria-label={incLabel}
        onClick={increment}
      >
        <Glyph name="plus" size={14} />
      </button>
    </div>
  );

  if (!p.label) return control;
  return (
    <div className="whale-field">
      <span className="whale-label" id={labelId}>{p.label}</span>
      {control}
    </div>
  );
}

export const Stepper = define(
  "Stepper",
  {
    value: reactive(z.number()),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    label: z.string().optional(),
    unit: z.string().optional(),
  },
  "Bound numeric stepper with minus/plus buttons and keyboard arrows; ideal for bounded counts such as guests, days, servings or quantities.",
  p => <StepperView {...p} />,
);
