'use client';
// Node components (JB-401, JB-501, JB-601 to JB-603, JB-305). Each reads ITS record and ITS transient
// state through per-node selectors (D-14), so an edit or drag elsewhere does not re-render it.
import { Handle, Position, useStoreApi, type NodeProps, type ReactFlowState } from '@xyflow/react';
import { createContext, memo, useContext, useLayoutEffect, type ReactNode } from 'react';
import { designCollapsed, readDesignCard, readProductCard, readSection, readStats, readText } from '../../kinds';
import { computeStats, freshness, insideSection, readThresholds, STATUS_FIELD_ID } from '../../derive';
import { useBoard, useNodeRec, useNodeSelect, useStoreSelect, useUi } from '../context';
import { childrenOf, descendants } from '../actions';
import { handleId, type FlowNode } from '../flow';
import { DemandOnCard } from './DemandCard';

export const COLOUR: Record<string, string> = {
  gray: '#6b7280', blue: '#2563eb', violet: '#7c3aed', green: '#15803d', amber: '#b45309', rose: '#be123c',
  cyan: '#0e7490', lime: '#4d7c0f', orange: '#c2410c', teal: '#0f766e',
};
export const colourOf = (c: string) => COLOUR[c] ?? COLOUR.gray;

/** Renders counters per node render; tests and the PT-12 profiler hook read it. */
export const renderCounts = new Map<string, number>();
function useRenderCount(id: string) { renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1); }

const SIDES = [['top', Position.Top], ['right', Position.Right], ['bottom', Position.Bottom], ['left', Position.Left]] as const;

/**
 * Far zoom (level of detail, PT-10, PT-11): below FAR_ZOOM the canvas shows the whole of a large board at once, so
 * every card is mounted. A React Flow <Handle> subscribes to the canvas store, is measured with its own layout read,
 * and as a transformed element is its own paint chunk; with 2,000 cards that cost more than a frame on every drag
 * move and hundreds of milliseconds on open. Far out, cards have no handles: connectors are drawn by FarEdges from
 * the card rectangles, and starting a new connector needs zooming in past FAR_ZOOM (cards are then about 70 px
 * wide). When live handles mount on a card React Flow measured without them, it is measured again (batched), so
 * React Flow's connectors attach to them. The flag is one context value, so crossing the threshold re-renders cards once.
 */
export const FAR_ZOOM = 0.3;
export const FarZoomContext = createContext(false);

/** Cards measured without handles, re-measured together in the next frame once their live handles exist. */
const remeasure = new Set<string>();
const HANDLE_KINDS = new Set(['design-card', 'product-card']);

/**
 * Cards that stay unmounted when zooming in (off screen) keep the handle-less measurement from far zoom, and React
 * Flow would not draw their connectors to cards on screen. They get handle bounds derived from their size, where
 * React Flow's handle styles put them (side mid-points); a card is measured exactly once it mounts again.
 */
export function deriveHandleBounds(nodeLookup: ReactFlowState['nodeLookup']) {
  for (const n of nodeLookup.values()) {
    const hb = n.internals.handleBounds;
    if (!hb || hb.source?.length || !HANDLE_KINDS.has(n.type ?? '') || !n.measured.width || !n.measured.height) continue;
    const w = n.measured.width, h = n.measured.height, z = n.connectable === false ? 5 : 10; // .jb-handle-hidden / .jb-handle
    const at = { top: [w / 2, 0], right: [w, h / 2], bottom: [w / 2, h], left: [0, h / 2] } as const;
    n.internals.handleBounds = {
      target: null,
      source: SIDES.map(([side, pos]) => ({ id: handleId(side), type: 'source' as const, nodeId: n.id, position: pos, x: at[side][0] - z / 2, y: at[side][1] - z / 2, width: z, height: z })),
    };
  }
}
function useMeasureHandles(id: string, live: boolean) {
  const api = useStoreApi();
  useLayoutEffect(() => {
    if (!live) return;
    const n = api.getState().nodeLookup.get(id);
    if (!n?.internals.handleBounds || n.internals.handleBounds.source?.length) return; // unmeasured (React Flow will) or fine
    if (!remeasure.size) {
      requestAnimationFrame(() => {
        const { domNode, updateNodeInternals, nodeLookup } = api.getState();
        deriveHandleBounds(nodeLookup);
        const updates = new Map<string, { id: string; nodeElement: HTMLDivElement; force: boolean }>();
        for (const nid of remeasure) {
          const el = domNode?.querySelector<HTMLDivElement>(`.react-flow__node[data-id="${CSS.escape(nid)}"]`);
          if (el) updates.set(nid, { id: nid, nodeElement: el, force: true });
        }
        remeasure.clear();
        if (updates.size) updateNodeInternals(updates);
      });
    }
    remeasure.add(id);
  }, [api, id, live]);
}

function Handles({ id, show }: { id: string; show: boolean }) {
  const far = useContext(FarZoomContext);
  useMeasureHandles(id, !far);
  if (far) return null;
  // One handle per side; the canvas uses loose connection mode, so a connector can start or end on any of them.
  const className = show ? 'jb-handle' : 'jb-handle-hidden';
  return <>{SIDES.map(([side, pos]) => <Handle key={side} id={handleId(side)} type="source" position={pos} isConnectable={show} className={className} />)}</>;
}

/**
 * Node components read only `id` and `selected`; everything else comes from per-node selectors. React Flow also
 * passes the absolute position and drag state, which change on every drag frame, so the default shallow compare
 * re-rendered each dragged card per frame (PT-11). Compare the two props that matter.
 */
const sameNodeProps = (a: NodeProps<FlowNode>, b: NodeProps<FlowNode>) => a.id === b.id && a.selected === b.selected;

function useCommon(id: string) {
  useRenderCount(id);
  const dimmed = useUi((s) => s.dimmed.has(id));
  const highlighted = useUi((s) => s.highlighted === id);
  const comments = useUi((s) => s.commentCounts.get(id) ?? 0);
  const readOnly = useNodeSelect(id, (s) => s.readOnly);
  return { dimmed, highlighted, comments, readOnly };
}

function Frame({ id, children, dimmed, highlighted, selected, className = '', comments }: {
  id: string; children: ReactNode; dimmed: boolean; highlighted: boolean; selected: boolean; className?: string; comments: number;
}) {
  return (
    <div data-node={id} className={`jb-card ${className} ${dimmed ? 'jb-dimmed' : ''} ${highlighted ? 'jb-highlight' : ''} ${selected ? 'jb-selected' : ''}`}>
      {children}
      {comments > 0 && <span className="jb-comment-badge" aria-label={`${comments} comment threads`}>{comments}</span>}
    </div>
  );
}

function StatusPill({ id, optionId }: { id: string; optionId: string }) {
  const opt = useNodeSelect(id, (s) => s.view.fields.get(STATUS_FIELD_ID)?.options.find((o) => o.id === optionId));
  if (!opt) return null;
  return <span className="jb-pill" style={{ borderColor: colourOf(opt.colour), color: colourOf(opt.colour) }}>{opt.label}</span>;
}

const DesignCardNode = memo(function DesignCardNode({ id, selected }: NodeProps<FlowNode>) {
  const rec = useNodeRec(id);
  const { dimmed, highlighted, comments, readOnly } = useCommon(id);
  const settings = useNodeSelect(id, (s) => s.view.settings);
  const shownFields = useNodeSelect(id, (s) => s.view.fields);
  // The hidden sub-item count depends on other cards, so a collapsed card listens to every change; others to their own.
  const collapsed = rec ? designCollapsed(rec.data) : false;
  const childCount = useNodeSelect(id, (s) => (collapsed ? descendants(id, childrenOf(s.view.nodes)).length : 0), collapsed);
  if (!rec) return null;
  const d = readDesignCard(rec.data);
  const fresh = freshness(d, new Date(), readThresholds(settings));
  const extra = [...shownFields.values()].filter((f) => f.showOnCard && f.id !== STATUS_FIELD_ID && d.fieldValues[f.id] !== undefined && d.fieldValues[f.id] !== '');
  return (
    <Frame id={id} dimmed={dimmed} highlighted={highlighted} selected={selected} comments={comments} className={`jb-design ${d.cardSize === 'large' ? 'jb-large' : ''}`}>
      <Handles id={id} show={!readOnly} />
      <div className="jb-card-title">{d.title}</div>
      <div className="jb-card-meta">
        <StatusPill id={id} optionId={String(d.fieldValues[STATUS_FIELD_ID] ?? '')} />
        {d.area && <span>{d.area}</span>}
        {d.versionTag && <span>{d.versionTag}</span>}
        {d.owner ? <span>{d.owner}</span> : <span className="jb-warn">No owner</span>}
        <span className={`jb-fresh jb-fresh-${fresh}`}>{fresh === 'never' ? 'Never reviewed' : fresh[0].toUpperCase() + fresh.slice(1)}</span>
      </div>
      {extra.length > 0 && (
        <div className="jb-card-fields">
          {extra.map((f) => {
            const v = d.fieldValues[f.id];
            const label = f.kind === 'picker' ? f.options.find((o) => o.id === v)?.label : f.kind === 'toggle' ? (v ? 'Yes' : 'No') : String(v);
            return <span key={f.id}>{f.label}: {label}</span>;
          })}
        </div>
      )}
      {childCount > 0 && <div className="jb-card-children">{childCount} hidden sub-items</div>}
    </Frame>
  );
}, sameNodeProps);

const ProductCardNode = memo(function ProductCardNode({ id, selected }: NodeProps<FlowNode>) {
  const rec = useNodeRec(id);
  const { dimmed, highlighted, comments, readOnly } = useCommon(id);
  if (!rec) return null;
  const p = readProductCard(rec.data);
  return (
    <Frame id={id} dimmed={dimmed} highlighted={highlighted} selected={selected} comments={comments} className="jb-product">
      <Handles id={id} show={!readOnly} />
      <div className="jb-product-band">Product</div>
      <div className="jb-card-title">{p.title}</div>
      {p.journeyStage && <div className="jb-quiet">Stage: {p.journeyStage}</div>}
      {p.status && <div className="jb-quiet">Status: {p.status}</div>}
      <DemandOnCard id={id} />{/* JB-503: demand band, target date and attention badge */}
    </Frame>
  );
}, sameNodeProps);

const SectionNode = memo(function SectionNode({ id, selected }: NodeProps<FlowNode>) {
  const rec = useNodeRec(id);
  const dimmed = useUi((s) => s.dimmed.has(id));
  useRenderCount(id);
  if (!rec) return null;
  const s = readSection(rec.data);
  return (
    <div className={`jb-section ${selected ? 'jb-selected' : ''} ${dimmed ? 'jb-dimmed' : ''}`} style={{ borderColor: colourOf(s.color), background: `${colourOf(s.color)}14` }}>
      <div className="jb-section-label" style={{ color: colourOf(s.color) }}>{s.label}</div>
    </div>
  );
}, sameNodeProps);

const TEXT_SIZE: Record<string, string> = { s: '0.8rem', m: '1rem', l: '1.4rem', xl: '2rem' };
const TEXT_FONT: Record<string, string> = { sans: 'inherit', serif: 'Georgia, serif', mono: 'ui-monospace, monospace' };
const TextNode = memo(function TextNode({ id, selected }: NodeProps<FlowNode>) {
  const rec = useNodeRec(id);
  useRenderCount(id);
  if (!rec) return null;
  const t = readText(rec.data);
  return (
    <div className={`jb-text ${selected ? 'jb-selected' : ''}`} style={{ fontSize: TEXT_SIZE[t.size], fontFamily: TEXT_FONT[t.font], fontWeight: t.bold ? 700 : 400, color: colourOf(t.color) }}>
      {t.text || ' '}
    </div>
  );
}, sameNodeProps);

const StatsNode = memo(function StatsNode({ id, selected }: NodeProps<FlowNode>) {
  const rec = useNodeRec(id);
  useRenderCount(id);
  const { store } = useBoard();
  const revision = useStoreSelect((s) => s.revision);
  if (!rec) return null;
  void revision;
  const cfg = readStats(rec.data);
  const nodes = store.view.nodes;
  let cards = [...nodes.values()];
  if (cfg.scope.type === 'section') { const sec = nodes.get(cfg.scope.sectionId); cards = sec ? cards.filter((n) => insideSection(n, sec)) : []; }
  if (cfg.scope.type === 'selection') { const ids = new Set(cfg.scope.nodeIds); cards = cards.filter((n) => ids.has(n.id)); }
  const field = store.view.fields.get(cfg.attributeId);
  const r = computeStats(cards, field, cfg.goalOptionId, cfg.excludedOptionIds);
  return (
    <div className={`jb-card jb-stats ${selected ? 'jb-selected' : ''}`}>
      <div className="jb-card-title">{field?.label ?? 'Statistics'}</div>
      <div className="jb-stats-headline">{r.goalPct === null ? 'No cards yet' : `${r.goalPct}% ${r.goalLabel}`}</div>
      <ul className="jb-stats-rows">
        {r.rows.map((row) => (
          <li key={row.optionId}><span className="jb-dot" style={{ background: colourOf(row.colour) }} />{row.label}<span>{row.count}</span></li>
        ))}
      </ul>
      <div className="jb-quiet">{r.total} Design cards</div>
    </div>
  );
}, sameNodeProps);

/** JB-305: an unknown kind is shown, movable and deletable, and its data is never rewritten. */
const UnsupportedNode = memo(function UnsupportedNode({ id, selected }: NodeProps<FlowNode>) {
  const rec = useNodeRec(id);
  if (!rec) return null;
  return <div className={`jb-card jb-unsupported ${selected ? 'jb-selected' : ''}`}>Unsupported card ({rec.kind})</div>;
}, sameNodeProps);

export const NODE_TYPES = {
  'design-card': DesignCardNode, 'product-card': ProductCardNode, section: SectionNode, text: TextNode, stats: StatsNode,
  unsupported: UnsupportedNode,
};
