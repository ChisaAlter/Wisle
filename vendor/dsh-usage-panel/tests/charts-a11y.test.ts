// Regression: BarChart and ModelDonut must expose keyboard focusability, ARIA
// attributes, range button semantics, and focus-visible styles.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BarChart } from '../src/client/components/BarChart.tsx'
import { ModelDonut } from '../src/client/components/ModelDonut.tsx'
import { createI18n } from '../src/client/locales.ts'
import { CSS } from '../src/client/styles.ts'
import type { DayRecord, ModelItem } from '../src/shared/contract.ts'

const emptyCost = {
  peak: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  offPeak: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const sampleModels: ModelItem[] = [
  {
    model: 'deepseek-chat',
    provider: 'deepseek',
    input: 1000,
    output: 500,
    cacheRead: 200,
    cacheWrite: 0,
    total: 1500,
    cost: emptyCost,
  },
  {
    model: 'deepseek-reasoner',
    provider: 'deepseek',
    input: 300,
    output: 200,
    cacheRead: 0,
    cacheWrite: 0,
    total: 500,
    cost: emptyCost,
  },
]

const sampleDays: DayRecord[] = [
  {
    date: '2026-12-08',
    total: 1200,
    models: {
      'deepseek-chat': { input: 800, output: 400, cacheRead: 100, cacheWrite: 0, total: 1200 },
    },
    modelCosts: { 'deepseek-chat': emptyCost },
  },
  {
    date: '2026-12-09',
    total: 800,
    models: {
      'deepseek-chat': { input: 200, output: 100, cacheRead: 100, cacheWrite: 0, total: 300 },
      'deepseek-reasoner': { input: 300, output: 200, cacheRead: 0, cacheWrite: 0, total: 500 },
    },
    modelCosts: { 'deepseek-chat': emptyCost, 'deepseek-reasoner': emptyCost },
  },
]

test('BarChart renders accessible range buttons and focusable bar groups', () => {
  const i18n = createI18n(undefined)
  const html = renderToStaticMarkup(
    React.createElement(BarChart, { days: sampleDays, byModel: sampleModels, i18n }),
  )

  // Range buttons have type="button" and aria-pressed (default 7d active).
  assert.match(html, /<button type="button" aria-pressed="true"[^>]*>7 天<\/button>/)
  assert.match(html, /<button type="button" aria-pressed="false"[^>]*>14 天<\/button>/)
  assert.match(html, /<button type="button" aria-pressed="false"[^>]*>30 天<\/button>/)

  // Each bar group is keyboard-focusable with role="img" and an aria-label.
  const barMatches = [...html.matchAll(/<g class="dsw-ust-bar-day"([^>]*)>/g)]
  assert.equal(barMatches.length, 2)
  for (const match of barMatches) {
    const attrs = match[1] ?? ''
    assert.match(attrs, /tabindex="0"/)
    assert.match(attrs, /role="img"/)
    assert.match(attrs, /aria-label="[^"]+"/)
  }
})

test('ModelDonut renders focusable slices with role="img" and aria-label', () => {
  const i18n = createI18n(undefined)
  const html = renderToStaticMarkup(
    React.createElement(ModelDonut, { byModel: sampleModels, total: 2000, i18n }),
  )

  const sliceMatches = [...html.matchAll(/<circle[^>]*class="dsw-ust-donut-seg"[^>]*>/g)]
  assert.equal(sliceMatches.length, 2)
  assert.match(sliceMatches[0]![0], /tabindex="0"/)
  assert.match(sliceMatches[0]![0], /role="img"/)
  assert.match(sliceMatches[0]![0], /aria-label="deepseek-chat:[^"]*75\.0%[^"]*"/)
  assert.match(sliceMatches[1]![0], /tabindex="0"/)
  assert.match(sliceMatches[1]![0], /role="img"/)
  assert.match(sliceMatches[1]![0], /aria-label="deepseek-reasoner:[^"]*25\.0%[^"]*"/)
})

test('styles define :focus-visible outlines for bar and donut elements without overriding donut transform', () => {
  assert.match(CSS, /\.dsw-ust-bar-day:focus-visible/)
  assert.match(CSS, /\.dsw-ust-donut-seg:focus-visible\{[^}]*outline:/)
  assert.doesNotMatch(CSS, /\.dsw-ust-donut-seg:focus-visible\{[^}]*transform:/)
})
