'use client';
// Node components (JB-401, JB-501, JB-601 to JB-603, JB-305). Each reads ITS record and ITS transient
// state through per-node selectors (D-14), so an edit or drag elsewhere does not re-render it.
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { createContext, memo, useContext, type ReactNode } from 'react';
import { designCollapsed, readDesignCard, readProductCard, readSection, readStats, readText } from '../../kinds';
import { computeStats, freshness, insideSection, readThresholds, STATUS_FIELD_ID } from '../../derive';
import { useBoard, useNodeRec, useReadOnly, useStoreSelect, useUi } from '../context';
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
 * every card is mounted. A React Flow <Handle> subscribes to the canvas store, and 2,000 cards with live handles meant
 * thousands of selectors on every drag frame. Far out, cards draw static handle elements with the same classes and
 * data attributes, so React Flow measures the same handle bounds and connectors attach exactly as before. They are
 * not painted (`jb-handle-far`, visibility hidden): each handle is a transformed element and so its own paint chunk,
 * and 8,000 of them made the browser's layer assignment take about 25 ms per drag frame. Starting a
 * new connector needs live handles, which come back as soon as the view is zoomed in past FAR_ZOOM (cards are then
 * about 70 px wide). The flag is one context value set by the canvas, so crossing the threshold re-renders cards once.
 */
export const FAR_ZOOM = 0.3;
export const FarZoomContext = createContext(false);

function Handles({ id, show }: { id: string; show: boolean }) {
  const far = useContext(FarZoomContext);
  const className = show ? 'jb-handle' : 'jb-handle-hidden';
  if (far) {
    return (
      <>
        {SIDES.map(([side, pos]) => (
          <div key={side} data-handleid={handleId(side)} data-nodeid={id} data-handlepos={pos} data-id={`${id}-${handleId(side)}-source`}
            className={`react-flow__handle react-flow__handle-${pos} nodrag nopan source ${className} jb-handle-far`} />
        ))}
      </>
    );
  }
  // One handle per side; the canvas uses loose connection mode, so a connector can start or end on any of them.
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
  const readOnly = useReadOnly();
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

function StatusPill({ optionId }: { optionId: string }) {
  const opt = useStoreSelect((s) => s.view.fields.get(STATUS_FIELD_ID)?.options.find((o) => o.id === optionId));
  if (!opt) return null;
  return <span className="jb-pill" style={{ borderColor: colourOf(opt.colour), color: colourOf(opt.colour) }}>{opt.label}</span>;
}

const DesignCardNode = memo(function DesignCardNode({ id, selected }: NodeProps<FlowNode>) {
  const rec = useNodeRec(id);
  const { dimmed, highlighted, comments, readOnly } = useCommon(id);
  const settings = useStoreSelect((s) => s.view.settings);
  const shownFields = useStoreSelect((s) => s.view.fields);
  const childCount = useStoreSelect((s) => {
    const n = s.view.nodes.get(id);
    return n && designCollapsed(n.data) ? descendants(id, childrenOf(s.view.nodes)).length : 0;
  });
  if (!rec) return null;
  const d = readDesignCard(rec.data);
  const fresh = freshness(d, new Date(), readThresholds(settings));
  const extra = [...shownFields.values()].filter((f) => f.showOnCard && f.id !== STATUS_FIELD_ID && d.fieldValues[f.id] !== undefined && d.fieldValues[f.id] !== '');
  return (
    <Frame id={id} dimmed={dimmed} highlighted={highlighted} selected={selected} comments={comments} className={`jb-design ${d.cardSize === 'large' ? 'jb-large' : ''}`}>
      <Handles id={id} show={!readOnly} />
      <div className="jb-card-title">{d.title}</div>
      <div className="jb-card-meta">
        <StatusPill optionId={String(d.fieldValues[STATUS_FIELD_ID] ?? '')} />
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
