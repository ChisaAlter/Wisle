import { GENUI_COMPUTED_CELL } from './spec.ts'
import type { GenuiComputedCell, GenuiTable } from './spec.ts'

type TableCell = GenuiTable['rows'][number][number]

/** Display the same computed value in the table and in its exports. */
export function tableCellText(value: unknown): string {
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, GENUI_COMPUTED_CELL)) {
    return (value as GenuiComputedCell).formatted
  }
  return String(value ?? '')
}

/** Markdown table text for the copy action (pipes escaped). */
export function tableToMarkdown(columns: string[], rows: Array<Array<TableCell>>): string {
  const escape = (v: unknown): string => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const head = `| ${columns.map(escape).join(' | ')} |`
  const rule = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.map(row => `| ${columns.map((_c, i) => escape(tableCellText(row[i]))).join(' | ')} |`)
  return [head, rule, ...body].join('\n')
}

/** CSV text for the copy action, with RFC 4180 escaping and header row. */
export function tableToCsv(columns: string[], rows: Array<Array<TableCell>>): string {
  const cell = (v: unknown): string => {
    const s = tableCellText(v)
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  if (columns.length === 0) return rows.map(row => row.map(cell).join(',')).join('\n')
  const head = columns.map(cell).join(',')
  const body = rows.map(row => columns.map((_c, i) => cell(row[i])).join(','))
  return [head, ...body].join('\n')
}
