/**
 * Editorial diagram renderer: `diagram` node → inline SVG. The browser-side
 * port of the diagram-design editorial design system — semantic tokens,
 * dotted-paper ground, orthogonal connectors, 4px grid, complexity budget,
 * zone grouping, legend strip — as a white-listed Whale UI component.
 *
 * Layout is resolved by `resolveLayout`, routing by `attachPoint`/`fanPoint`/`orthogonalPath`,
 * and every value is sanitized by the guard before this component ever sees it.
 * @module whale-ui/genui/client/blocks/diagram
 */
import { renderInline } from '../../inline.ts'
import { useEffect, useId, useMemo, useState } from 'react'
import { useT, type GenuiTextKey } from '../../i18n/index.ts'
import type { GenuiDiagram } from '../../spec.ts'
import { GENUI_LIMITS } from '../../genui-runtime/index.ts'
import { resolveLayout } from './layout.ts'
import { attachPoint, center, fanPoint, labelGeometry, orthogonalPath, type Attach, type Box } from './geometry.ts'
import { isDarkHost, resolvePalette, nodeTreatment, edgeStroke, inkAt } from './theme.ts'

const FONT_SANS = 'var(--dsw-font-family)'
const FONT_MONO = 'var(--ds-font-family-code)'

/** Editorial constants (diagram-design §5–7). */
const NODE_H = 64 // node box height (48→64 for the editorial ramp)
const LEGEND_COL_W = 150
const LEGEND_ROW_H = 22
const LEGEND_ITEMS: Array<{ key: GenuiTextKey; type: string | undefined }> = [
  { key: 'diagram.legend.focal', type: 'focal' },
  { key: 'diagram.legend.backend', type: 'backend' },
  { key: 'diagram.legend.store', type: 'store' },
  { key: 'diagram.legend.external', type: 'external' },
  { key: 'diagram.legend.optional', type: 'optional' },
  { key: 'diagram.legend.security', type: 'security' },
]

/**
 * Compute a deterministic parent map for tree-like kinds: the first edge
 * into each node is its parent (a stable convention the model can rely on).
 */
function buildParentMap(edges: Array<{ from: string; to: string }>): (id: string) => string | undefined {
  const parents = new Map<string, string>()
  for (const e of edges) {
    if (!parents.has(e.to)) parents.set(e.to, e.from)
  }
  return id => parents.get(id)
}

/** Render one node box + its text content (tag / name / sublabel). */
function renderNodeBox(
  box: Box,
  label: string,
  sub: string | undefined,
  type: string | undefined,
  tag: string | undefined,
  palette: ReturnType<typeof resolvePalette>,
): React.ReactNode {
  const treatment = nodeTreatment(type, palette)
  const cx = box.x + box.w / 2
  // Editorial 64px ramp: name centered, sublabel below, tag top-left.
  const nameY = box.y + (box.h - NODE_H) / 2 + 28
  const subY = box.y + (box.h - NODE_H) / 2 + 44
  const tagW = Math.min(44, Math.max(24, (tag ?? '').length * 7 + 8))
  return (
    <g>
      {/* opaque paper mask: arrows must not bleed through transparent fills */}
      <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={6} fill={palette.paper} />
      <rect
        x={box.x}
        y={box.y}
        width={box.w}
        height={box.h}
        rx={6}
        fill={treatment.fill}
        stroke={treatment.stroke}
        strokeWidth={1}
        strokeDasharray={treatment.dashed === true ? '5,4' : undefined}
      />
      {tag !== undefined && (
        <>
          <rect x={box.x + 8} y={box.y + 6} width={tagW} height={12} rx={2} fill="transparent" stroke={inkAt(treatment.stroke, 0.4)} strokeWidth={0.8} />
          <text x={box.x + 8 + tagW / 2} y={box.y + 15} fill={inkAt(treatment.stroke, 0.8)} fontSize={7} fontFamily={FONT_MONO} textAnchor="middle" letterSpacing={0.8}>{tag}</text>
        </>
      )}
      <text x={cx} y={nameY} fill={palette.ink} fontSize={12} fontWeight={600} fontFamily={FONT_SANS} textAnchor="middle">{label}</text>
      {sub !== undefined && (
        <text x={cx} y={subY} fill={palette.soft} fontSize={9} fontFamily={FONT_MONO} textAnchor="middle">{sub}</text>
      )}
    </g>
  )
}

/** Render one routed edge: path, optional label mask + text. */
function renderEdge(
  edge: { a: Attach; b: Attach; d: string; label?: string | undefined; kind?: string | undefined },
  key: number,
  palette: ReturnType<typeof resolvePalette>,
  markerId: string,
): React.ReactNode {
  const stroke = edgeStroke(edge.kind, palette)
  const dashed = edge.kind === 'dashed'
  // Accent arrows are the focal signal: slightly heavier stroke (1.4).
  const width = edge.kind === 'accent' ? 1.4 : 1.2
  const lg = labelGeometry(edge.a, edge.b)
  return (
    <g key={key}>
      <path
        d={edge.d}
        fill="none"
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={dashed ? '5,4' : undefined}
        markerEnd={`url(#${markerId})`}
      />
      {edge.label !== undefined && (
        <g>
          <rect
            x={lg.cx - (edge.label.length * 5 + 8) / 2}
            y={lg.maskY}
            width={edge.label.length * 5 + 8}
            height={12}
            rx={2}
            fill={palette.paper}
          />
          <text x={lg.cx} y={lg.maskY + 9} fill={palette.soft} fontSize={8} fontFamily={FONT_MONO} textAnchor="middle" letterSpacing={0.5}>{edge.label}</text>
        </g>
      )}
    </g>
  )
}

/** Arrow marker defs (default / accent / link), per-diagram unique ids. */
function renderMarkers(uid: string, palette: ReturnType<typeof resolvePalette>): React.ReactNode {
  return (
    <defs>
      <marker id={`${uid}-arrow`} markerWidth={8} markerHeight={6} refX={7} refY={3} orient="auto">
        <polygon points="0 0, 8 3, 0 6" fill={palette.muted} />
      </marker>
      <marker id={`${uid}-arrow-accent`} markerWidth={8} markerHeight={6} refX={7} refY={3} orient="auto">
        <polygon points="0 0, 8 3, 0 6" fill={palette.accent} />
      </marker>
      <marker id={`${uid}-arrow-link`} markerWidth={8} markerHeight={6} refX={7} refY={3} orient="auto">
        <polygon points="0 0, 8 3, 0 6" fill={palette.link} />
      </marker>
    </defs>
  )
}

/** Dotted-paper ground: the editorial backdrop behind every diagram. */
function renderGround(uid: string, palette: ReturnType<typeof resolvePalette>): React.ReactNode {
  return (
    <>
      <defs>
        <pattern id={`${uid}-dots`} width={22} height={22} patternUnits="userSpaceOnUse">
          <circle cx={1} cy={1} r={0.9} fill={inkAt(palette.ink, 0.10)} />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={palette.paper} />
      <rect width="100%" height="100%" fill={`url(#${uid}-dots)`} opacity={0.55} />
    </>
  )
}

/** Zone container: hairline dashed rect + mono uppercase eyebrow label. */
function renderZone(z: { label: string; x: number; y: number; w: number; h: number }, palette: ReturnType<typeof resolvePalette>): React.ReactNode {
  const labelW = z.label.length * 7 + 12
  const cx = z.x + z.w / 2
  return (
    <g>
      <rect x={z.x} y={z.y} width={z.w} height={z.h} rx={8} fill={inkAt(palette.ink, 0.02)} stroke={inkAt(palette.ink, 0.10)} strokeWidth={0.8} />
      <rect x={cx - labelW / 2} y={z.y + 4} width={labelW} height={12} rx={2} fill={palette.paper} />
      <text x={cx} y={z.y + 13} fill={inkAt(palette.ink, 0.40)} fontSize={7} fontFamily={FONT_MONO} textAnchor="middle" letterSpacing={1.2}>{z.label}</text>
    </g>
  )
}

/** Legend strip at the bottom: hairline separator + treatment swatches. */
function renderLegend(
  palette: ReturnType<typeof resolvePalette>,
  items: typeof LEGEND_ITEMS,
  width: number,
  cols: number,
  t: (key: GenuiTextKey, params?: Record<string, unknown>) => string,
): React.ReactNode {
  return (
    <g>
      <line x1={40} y1={0} x2={Math.max(120, width - 40)} y2={0} stroke={inkAt(palette.ink, 0.10)} strokeWidth={0.8} />
      <text x={40} y={16} fill={palette.soft} fontSize={8} fontFamily={FONT_MONO} letterSpacing={1.6}>{t('diagram.legend.title')}</text>
      {items.map((item, i) => {
        const tr = nodeTreatment(item.type, palette)
        const x = 40 + (i % cols) * LEGEND_COL_W
        const y = 32 + Math.floor(i / cols) * LEGEND_ROW_H
        return (
          <g key={item.key}>
            <rect x={x} y={y} width={14} height={10} rx={2} fill={tr.fill} stroke={tr.stroke} strokeWidth={1} strokeDasharray={tr.dashed === true ? '3,2' : undefined} />
            <text x={x + 20} y={y + 9} fill={palette.soft} fontSize={8.5} fontFamily={FONT_SANS}>{t(item.key)}</text>
          </g>
        )
      })}
    </g>
  )
}

function markerFor(kind: string | undefined, uid: string): string {
  if (kind === 'accent') return `${uid}-arrow-accent`
  if (kind === 'link') return `${uid}-arrow-link`
  return `${uid}-arrow`
}

function useDarkHost(): boolean {
  const [dark, setDark] = useState(isDarkHost)
  useEffect(() => {
    setDark(isDarkHost())
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setDark(isDarkHost()))
    const opts = { attributes: true, attributeFilter: ['data-theme', 'data-ds-dark-theme'] }
    observer.observe(document.documentElement, opts)
    if (document.body) observer.observe(document.body, opts)
    return () => observer.disconnect()
  }, [])
  return dark
}

/** The `diagram` node renderer. */
export function DiagramNode({ node }: { node: GenuiDiagram }) {
  const t = useT()
  const uid = `genui-diagram-${useId().replace(/:/g, '-')}`
  const darkHost = useDarkHost()
  // CSS token references follow the surrounding theme without remounting SVG nodes.
  const palette = useMemo(() => resolvePalette(node.variant, node.theme, darkHost), [node.variant, node.theme, darkHost])
  const layout = useMemo(() => resolveLayout(node, buildParentMap(node.edges ?? [])), [node])

  const byId = useMemo(() => new Map(layout.nodes.map(l => [l.node.id, l.box])), [layout])
  // figcaption gets its own id so aria-labelledby can point at the SVG <title>
  // alone — sharing one id between the two renders duplicates ids in the DOM.
  const titleId = `${uid}-title`
  const captionId = `${uid}-caption`
  const descId = `${uid}-desc`

  // Complexity budget is enforced by the guard; belt-and-suspenders here.
  const nodes = layout.nodes.slice(0, GENUI_LIMITS.maxDiagramNodes)
  const edges = layout.edges.slice(0, GENUI_LIMITS.maxDiagramEdges)
  const zones = (node.zones ?? []).slice(0, GENUI_LIMITS.maxDiagramZones)

  // Pre-group shared (nodeId, port) attachments and fan multiple connectors
  // evenly along each box edge so arrows never stack on top of one another.
  const routedEdges = useMemo(() => {
    interface PendingEdge {
      index: number
      fromId: string
      toId: string
      from: Box
      to: Box
      a: Attach
      b: Attach
      label?: string | undefined
      kind?: string | undefined
    }
    const pending: PendingEdge[] = []
    const portGroups = new Map<string, Array<{ edgeIndex: number; end: 'a' | 'b'; sortCoord: number }>>()
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i]!
      const from = byId.get(e.fromId)
      const to = byId.get(e.toId)
      if (from === undefined || to === undefined) continue
      const a = attachPoint(from, to, undefined)
      const b = attachPoint(to, from, undefined)
      const edgeIndex = pending.length
      pending.push({ index: i, fromId: e.fromId, toId: e.toId, from, to, a, b, label: e.edge.label, kind: e.edge.kind })
      const toCenter = center(to)
      const fromCenter = center(from)
      const keyA = `${e.fromId}:${a.port}`
      const listA = portGroups.get(keyA) ?? []
      listA.push({ edgeIndex, end: 'a', sortCoord: a.port === 'top' || a.port === 'bottom' ? toCenter.x : toCenter.y })
      portGroups.set(keyA, listA)
      const keyB = `${e.toId}:${b.port}`
      const listB = portGroups.get(keyB) ?? []
      listB.push({ edgeIndex, end: 'b', sortCoord: b.port === 'top' || b.port === 'bottom' ? fromCenter.x : fromCenter.y })
      portGroups.set(keyB, listB)
    }
    for (const group of portGroups.values()) {
      if (group.length <= 1) continue
      group.sort((lhs, rhs) => lhs.sortCoord - rhs.sortCoord || lhs.edgeIndex - rhs.edgeIndex)
      for (let slot = 0; slot < group.length; slot++) {
        const entry = group[slot]!
        const item = pending[entry.edgeIndex]!
        if (entry.end === 'a') item.a = fanPoint(item.from, item.a.port, slot, group.length)
        else item.b = fanPoint(item.to, item.b.port, slot, group.length)
      }
    }
    return pending.map(item => ({
      a: item.a,
      b: item.b,
      d: orthogonalPath(item.a, item.b),
      label: item.label,
      kind: item.kind,
    }))
  }, [edges, byId])

  // Focal budget: accent on 1–2 nodes max; extra focal nodes downgrade to backend.
  let focalSeen = 0
  const focalBudget = GENUI_LIMITS.maxDiagramFocal

  // Canvas: content bounds + editorial chrome (bottom legend strip).
  const contentH = layout.height
  // Legend: only the types this diagram actually uses, wrapped to the canvas
  // width (the old fixed 170px pitch + hardcoded 1000px rule overflowed any
  // narrow canvas and printed "Extern…").
  const legendItems = LEGEND_ITEMS.filter(item => item.type !== undefined
    && nodes.some(n => (n.node.type ?? 'backend') === item.type))
  const legendCols = Math.max(1, Math.floor((layout.width - 40) / LEGEND_COL_W))
  const legendRows = Math.max(1, Math.ceil(legendItems.length / legendCols))
  const legendH = 24 + legendRows * LEGEND_ROW_H
  const canvasH = contentH + legendH + 12

  return (
    <figure className="genui-diagram" data-genui-diagram>
      {node.title !== undefined && (
        <figcaption id={captionId} style={{ fontFamily: FONT_SANS, fontSize: 14, lineHeight: '22px', fontWeight: 600, marginBottom: 8, color: palette.ink }}>
          {renderInline(node.title)}
        </figcaption>
      )}
      <svg
        role="img"
        aria-labelledby={titleId}
        aria-describedby={descId}
        viewBox={`0 0 ${layout.width} ${canvasH}`}
        style={{ maxWidth: '100%', height: 'auto', background: palette.paper }}
      >
        <title id={titleId}>{node.title ?? node.kind}</title>
        <desc id={descId}>{t('diagram.desc', { kind: node.kind, nodes: nodes.length, edges: edges.length })}</desc>
        {renderMarkers(uid, palette)}
        {renderGround(uid, palette)}
        {/* zones drawn before arrows and nodes */}
        <g>
          {zones.map((z, i) => (
            <g key={`zone-${i}`}>
              {renderZone({ label: z.label, x: z.x ?? 0, y: z.y ?? 0, w: z.w ?? 100, h: z.h ?? 100 }, palette)}
            </g>
          ))}
        </g>
        <g>
          {routedEdges.map((e, i) => renderEdge(e, i, palette, markerFor(e.kind, uid)))}
        </g>
        {/* nodes after edges */}
        <g>
          {nodes.map(l => {
            const effectiveType = l.node.type === 'focal' && focalSeen >= focalBudget ? undefined : l.node.type
            if (l.node.type === 'focal') focalSeen += 1
            return (
              <g key={l.node.id}>
                {renderNodeBox(l.box, l.node.label, l.node.sub, effectiveType, l.node.tag, palette)}
              </g>
            )
          })}
        </g>
        {/* legend strip */}
        <g transform={`translate(0, ${contentH + 8})`}>
          {renderLegend(palette, legendItems, layout.width, legendCols, t)}
        </g>
      </svg>
    </figure>
  )
}
