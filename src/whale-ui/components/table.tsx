import React, { useMemo } from "react";
import { z } from "zod";
import { useComponentState } from "@whale-ui/react";
import { isElementNode } from "../language/parser/types";
import { define, Glyph, textValue } from "./common";

const isZh = () => typeof document !== "undefined" && /^zh\b/i.test(document.documentElement.lang);
const tr = (en: string, zh: string) => (isZh() ? zh : en);

export type TableSortState = { col: number; dir: "asc" | "desc" } | null;

const shortCell = (value: unknown) =>
  typeof value === "number" || (typeof value === "string" && !/[\r\n]/.test(value) && Array.from(value).length <= 16);

const cellAt = (row: unknown, col: number): unknown => (Array.isArray(row) ? row[col] : undefined);

/** Extract searchable/sortable plain text from primitives, arrays, objects, or Whale UI ElementNodes. */
export function extractCellText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(extractCellText).filter(Boolean).join(" ");
  if (isElementNode(value)) {
    const props = value.props ?? {};
    for (const key of ["text", "label", "title", "content", "front", "value"]) {
      const candidate = props[key];
      if (candidate !== undefined && candidate !== null) {
        const extracted = extractCellText(candidate);
        if (extracted) return extracted;
      }
    }
    if (Array.isArray(props.children)) return extractCellText(props.children);
    if (Array.isArray(props.items)) return extractCellText(props.items);
    return "";
  }
  return textValue(value);
}

const CURRENCY_PREFIX_RE = /^(?:[+-]\s*)?(?:[$€£¥₹₩₽]|(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|CHF)\s*)/i;
const CURRENCY_SUFFIX_RE = /(?:\s*(?:%|[$€£¥₹₩₽]|USD|CNY|RMB|EUR|GBP|JPY|HKD|CHF))$/i;
const STRICT_NUMBER_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$|^[+-]?\.\d+$/;

/** Parse numbers, currency strings (e.g. "$1,250.50", "($42)", "¥3,200"), and percentages ("45.5%") into finite numbers. */
export function parseSortableNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  let text = extractCellText(value).trim();
  if (!text) return null;
  let accountingNegative = false;
  if (text.startsWith("(") && text.endsWith(")")) {
    accountingNegative = true;
    text = text.slice(1, -1).trim();
  }
  let explicitSign = 1;
  if (text.startsWith("-")) {
    explicitSign = -1;
    text = text.slice(1).trim();
  } else if (text.startsWith("+")) {
    text = text.slice(1).trim();
  }
  text = text.replace(CURRENCY_PREFIX_RE, "").replace(CURRENCY_SUFFIX_RE, "").trim();
  if (text.startsWith("-")) {
    explicitSign *= -1;
    text = text.slice(1).trim();
  } else if (text.startsWith("+")) {
    text = text.slice(1).trim();
  }
  if (!STRICT_NUMBER_RE.test(text)) return null;
  const parsed = Number(text.replace(/,/g, ""));
  if (!Number.isFinite(parsed)) return null;
  const signed = (accountingNegative ? -Math.abs(parsed) : parsed) * explicitSign;
  return Object.is(signed, -0) ? 0 : signed;
}

/** Compare two cell values numerically when both parse as numbers, otherwise with locale-aware natural text comparison. */
export function compareTableCells(a: unknown, b: unknown, dir: "asc" | "desc"): number {
  const textA = extractCellText(a).trim();
  const textB = extractCellText(b).trim();
  const emptyA = textA.length === 0;
  const emptyB = textB.length === 0;
  if (emptyA && emptyB) return 0;
  if (emptyA) return 1;
  if (emptyB) return -1;
  const factor = dir === "asc" ? 1 : -1;
  const numA = parseSortableNumber(a);
  const numB = parseSortableNumber(b);
  if (numA !== null && numB !== null) {
    if (numA === numB) return 0;
    return (numA - numB) * factor;
  }
  return textA.localeCompare(textB, undefined, { numeric: true, sensitivity: "base" }) * factor;
}

function nextSortState(current: TableSortState, col: number): TableSortState {
  if (!current || current.col !== col) return { col, dir: "asc" };
  if (current.dir === "asc") return { col, dir: "desc" };
  return null;
}

function TableView(p: {
  columns: string[];
  rows: unknown[][];
  sortable?: boolean;
  searchable?: boolean;
  pageSize?: number;
  render: (value: unknown) => React.ReactNode;
}) {
  const [sort, setSort] = useComponentState<TableSortState>("sort", null);
  const [query, setQuery] = useComponentState<string>("query", "");
  const [page, setPage] = useComponentState<number>("page", 0);

  const columns = Array.isArray(p.columns) ? p.columns : [];
  const rows = Array.isArray(p.rows) ? p.rows : [];
  const sortable = Boolean(p.sortable);
  const searchable = Boolean(p.searchable);
  const pageSize = typeof p.pageSize === "number" && Number.isFinite(p.pageSize) && p.pageSize >= 1
    ? Math.floor(p.pageSize)
    : 0;

  const activeSort = sortable && sort && sort.col >= 0 && sort.col < columns.length ? sort : null;

  const numeric = useMemo(
    () =>
      columns.map((_: string, i: number) => {
        const values = rows.map((row: unknown) => cellAt(row, i)).filter((value: unknown) => value != null);
        return (
          values.length > 0
          && values.every((value: unknown) =>
            typeof value === "number"
            || (typeof value === "string" && parseSortableNumber(value) !== null))
        );
      }),
    [columns, rows],
  );

  const processedRows = useMemo(() => {
    const indexed = rows.map((row, index) => ({ row, index }));
    const needle = searchable ? query.trim().toLowerCase() : "";
    const filtered = needle
      ? indexed.filter(({ row }) =>
          columns.some((_, colIndex) => extractCellText(cellAt(row, colIndex)).toLowerCase().includes(needle)))
      : indexed;
    if (!activeSort) return filtered;
    const { col, dir } = activeSort;
    return [...filtered].sort((left, right) => {
      const cmp = compareTableCells(cellAt(left.row, col), cellAt(right.row, col), dir);
      return cmp !== 0 ? cmp : left.index - right.index;
    });
  }, [rows, columns, searchable, query, activeSort]);

  const totalRows = processedRows.length;
  const totalPages = pageSize > 0 ? Math.max(1, Math.ceil(totalRows / pageSize)) : 1;
  const currentPage = pageSize > 0 ? Math.min(Math.max(0, page), totalPages - 1) : 0;
  const visibleRows = pageSize > 0
    ? processedRows.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
    : processedRows;
  const showPager = pageSize > 0 && totalRows > pageSize;

  const handleSort = (col: number) => {
    setSort(nextSortState(activeSort, col));
    if (page !== 0) setPage(0);
  };

  const handleSearchChange = (nextQuery: string) => {
    setQuery(nextQuery);
    if (page !== 0) setPage(0);
  };

  const rangeStart = totalRows === 0 ? 0 : currentPage * pageSize + 1;
  const rangeEnd = Math.min(totalRows, (currentPage + 1) * pageSize);

  return (
    <div className="whale-table-wrap">
      {searchable && (
        <div className="whale-table-toolbar">
          <div className="whale-table-search">
            <span className="whale-table-search-icon" aria-hidden="true">
              <Glyph name="search" size={14} />
            </span>
            <input
              type="search"
              className="whale-table-search-input"
              value={query}
              placeholder={tr("Filter rows…", "搜索表格…")}
              aria-label={tr("Filter table rows", "筛选表格行")}
              onChange={event => handleSearchChange(event.target.value)}
            />
            {query.length > 0 && (
              <button
                type="button"
                className="whale-table-search-clear"
                aria-label={tr("Clear search", "清空搜索")}
                onClick={() => handleSearchChange("")}
              >
                <Glyph name="x" size={14} />
              </button>
            )}
          </div>
          <span className="whale-table-count" aria-live="polite">
            {query.trim().length > 0
              ? tr(`${totalRows} / ${rows.length} rows`, `${totalRows} / ${rows.length} 条`)
              : tr(`${rows.length} rows`, `共 ${rows.length} 条`)}
          </span>
        </div>
      )}
      <div className="whale-table-scroll" tabIndex={0} role="region" aria-label={tr("Data table", "数据表")}>
        <table className="whale-table">
          <thead>
            <tr>
              {columns.map((heading: string, i: number) => {
                const isSorted = activeSort?.col === i;
                const ariaSort = sortable
                  ? isSorted
                    ? activeSort.dir === "asc"
                      ? "ascending"
                      : "descending"
                    : "none"
                  : undefined;
                const sortIcon = isSorted
                  ? activeSort.dir === "asc"
                    ? "arrow-up"
                    : "arrow-down"
                  : "arrow-up-down";
                return (
                  <th
                    key={i}
                    scope="col"
                    aria-sort={ariaSort}
                    style={{ textAlign: numeric[i] ? "right" : undefined }}
                  >
                    {sortable ? (
                      <button
                        type="button"
                        className="whale-table-sort"
                        data-active={isSorted || undefined}
                        data-numeric={numeric[i] || undefined}
                        onClick={() => handleSort(i)}
                      >
                        <span className="whale-table-cell" data-short={shortCell(heading) || undefined}>
                          {heading}
                        </span>
                        <span className="whale-table-sort-icon" aria-hidden="true">
                          <Glyph name={sortIcon} size={14} />
                        </span>
                      </button>
                    ) : (
                      <div className="whale-table-cell" data-short={shortCell(heading) || undefined}>
                        {heading}
                      </div>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 && searchable && query.trim().length > 0 ? (
              <tr>
                <td colSpan={Math.max(1, columns.length)} className="whale-table-empty">
                  {tr("No matching rows", "没有匹配的数据")}
                </td>
              </tr>
            ) : (
              visibleRows.map(({ row, index: originalIndex }) => (
                <tr key={originalIndex}>
                  {columns.map((_: string, i: number) => {
                    const cell = cellAt(row, i);
                    return (
                      <td
                        key={i}
                        style={{
                          textAlign: numeric[i] ? "right" : undefined,
                          fontVariantNumeric: numeric[i] ? "tabular-nums" : undefined,
                        }}
                      >
                        <div className="whale-table-cell" data-short={shortCell(cell) || undefined}>
                          {typeof cell === "object" && cell != null && !Array.isArray(cell) && !isElementNode(cell)
                            ? textValue(cell)
                            : p.render(cell)}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {showPager && (
        <div className="whale-table-pager">
          <span>
            {tr(`${rangeStart}–${rangeEnd} of ${totalRows}`, `第 ${rangeStart}–${rangeEnd} 条，共 ${totalRows} 条`)}
          </span>
          <div className="whale-table-pager-actions">
            <button
              type="button"
              className="whale-table-page-btn"
              disabled={currentPage <= 0}
              aria-label={tr("Previous page", "上一页")}
              onClick={() => setPage(Math.max(0, currentPage - 1))}
            >
              <Glyph name="chevron-left" size={14} />
            </button>
            <span className="whale-table-page-status">
              {currentPage + 1} / {totalPages}
            </span>
            <button
              type="button"
              className="whale-table-page-btn"
              disabled={currentPage >= totalPages - 1}
              aria-label={tr("Next page", "下一页")}
              onClick={() => setPage(Math.min(totalPages - 1, currentPage + 1))}
            >
              <Glyph name="chevron-right" size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export const Table = define(
  "Table",
  {
    columns: z.array(z.string()),
    rows: z.array(z.array(z.any())),
    sortable: z.boolean().optional(),
    searchable: z.boolean().optional(),
    pageSize: z.number().optional(),
  },
  "Scrollable data table with numeric alignment, cell components, and optional built-in sorting (sortable), search filtering (searchable), and pagination (pageSize).",
  (p, render) => <TableView {...p} render={render} />,
);
