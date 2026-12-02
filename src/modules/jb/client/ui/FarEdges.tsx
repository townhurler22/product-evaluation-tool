'use client';
// Connectors at far zoom (level of detail, PT-11; see FAR_ZOOM in nodes.tsx). Below FAR_ZOOM a large board shows
// every card at once, and React Flow then mounts one edge component (with its own store selector, its own <svg> and
// an edge position computed on every canvas update) per connector: with 2,000 connectors that cost more than the
// whole frame budget on each drag frame. Far out, connectors are drawn here instead: one <svg> under the cards,
// one <path> per connector, laid out once and afterwards updated only for connectors whose cards moved or resized.
// Paths use React Flow's own path helpers and handle bounds, so they match what React Flow draws when zoomed in.
// Labels are left out (they would be under 4 px) and connectors cannot be clicked here; zooming in past FAR_ZOOM
// hands them back to React Flow.
import { getBezierPath, getSmoothStepPath, Position, useStore, useStoreApi, type Edge, type InternalNode, type ReactFlowState } from '@xyflow/react';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { FlowNode } from '../flow';

type Bounds = NonNullable<InternalNode<FlowNode>['internals']['handleBounds']>;
type HandleBox = NonNullable<Bounds['source']>[number];

/** Same pick as React Flow (loose mode): by id among the node's handles, else the first. */
function pick(list: HandleBox[], id: string | null | undefined): HandleBox | undefined {
  return id ? list.find((h) => h.id === id) : list[0];
}

function handlePoint(n: InternalNode<FlowNode>, h: HandleBox | undefined, fallback: Position) {
  const { x: ax, y: ay } = n.internals.positionAbsolute;
  const pos = (h?.position as Position | undefined) ?? fallback;
  const x = ax + (h?.x ?? 0), y = ay + (h?.y ?? 0);
  const w = h?.width ?? n.measured.width ?? 0, hh = h?.height ?? n.measured.height ?? 0;
  switch (pos) {
    case Position.Top: return { x: x + w / 2, y, pos };
    case Position.Bottom: return { x: x + w / 2, y: y + hh, pos };
    case Position.Left: return { x, y: y + hh / 2, pos };
    default: return { x: x + w, y: y + hh / 2, pos };
  }
}

/** The SVG path for one edge, or null while either end is unmeasured (React Flow does not draw those either). */
export function farEdgePath(e: Edge, lookup: Map<string, InternalNode<FlowNode>>): string | null {
  const s = lookup.get(e.source), t = lookup.get(e.target);
  if (!s?.internals.handleBounds || !t?.internals.handleBounds) return null;
  const sb = s.internals.handleBounds, tb = t.internals.handleBounds;
  const sh = pick(sb.source ?? [], e.sourceHandle);
  const th = pick([...(tb.target ?? []), ...(tb.source ?? [])], e.targetHandle);
  if (!sh || !th) return null;
  const a = handlePoint(s, sh, Position.Bottom), b = handlePoint(t, th, Position.Top);
  const p = { sourceX: a.x, sourceY: a.y, sourcePosition: a.pos, targetX: b.x, targetY: b.y, targetPosition: b.pos };
  return (e.type === 'smoothstep' ? getSmoothStepPath(p) : getBezierPath(p))[0];
}

const labelLayer = (s: ReactFlowState) => s.domNode?.querySelector('.react-flow__edgelabel-renderer') ?? null;

interface Seen { x: number; y: number; w: number | undefined; h: number | undefined; hb: unknown }

export default function FarEdges({ edges }: { edges: Edge[] }) {
  const api = useStoreApi<FlowNode>();
  // Under the cards: the edge-label layer sits between React Flow's edges and nodes inside the viewport transform
  // (found the way React Flow's own ViewportPortal finds its layer).
  const host = useStore(labelLayer);
  const paths = useRef(new Map<string, SVGPathElement>());
  const seen = useRef(new Map<string, Seen>());
  const shown = useMemo(() => edges.filter((e) => !e.hidden), [edges]);

  useLayoutEffect(() => {
    if (!host) return;
    const byNode = new Map<string, Edge[]>();
    for (const e of shown) for (const id of [e.source, e.target]) { const l = byNode.get(id); if (l) l.push(e); else byNode.set(id, [e]); }
    const draw = (e: Edge, lookup: ReactFlowState<FlowNode>['nodeLookup']) => {
      const el = paths.current.get(e.id);
      if (!el) return;
      const d = farEdgePath(e, lookup);
      if (d) el.setAttribute('d', d); else el.removeAttribute('d');
    };
    const snapshot = (n: InternalNode<FlowNode>): Seen => ({ x: n.internals.positionAbsolute.x, y: n.internals.positionAbsolute.y, w: n.measured.width, h: n.measured.height, hb: n.internals.handleBounds });
    const all = (s: ReactFlowState<FlowNode>) => {
      seen.current = new Map();
      for (const [id, n] of s.nodeLookup) seen.current.set(id, snapshot(n));
      for (const e of shown) draw(e, s.nodeLookup);
    };
    all(api.getState());
    // Afterwards only connectors of cards whose position, size or handles changed (a drag moves a few cards a frame).
    return api.subscribe((s) => {
      const dirty = new Set<Edge>();
      for (const [id, n] of s.nodeLookup) {
        const p = seen.current.get(id);
        if (p && p.x === n.internals.positionAbsolute.x && p.y === n.internals.positionAbsolute.y && p.w === n.measured.width && p.h === n.measured.height && p.hb === n.internals.handleBounds) continue;
        seen.current.set(id, snapshot(n));
        for (const e of byNode.get(id) ?? []) dirty.add(e);
      }
      for (const e of dirty) draw(e, s.nodeLookup);
    });
  }, [api, host, shown]);

  if (!host) return null;
  return createPortal(
    <svg className="jb-far-edges" aria-hidden>
      <defs>
        <marker id="jb-far-arrow" viewBox="-10 -10 20 20" markerWidth="12.5" markerHeight="12.5" orient="auto-start-reverse" refX="0" refY="0">
          <polyline points="-5,-4 0,0 -5,4 -5,-4" className="jb-far-arrow" />
        </marker>
      </defs>
      {shown.map((e) => (
        <path key={e.id} ref={(el) => { if (el) paths.current.set(e.id, el); else paths.current.delete(e.id); }}
          className={e.className === 'jb-hierarchy' ? 'jb-far-edge jb-far-hierarchy' : 'jb-far-edge'}
          markerEnd={e.markerEnd ? 'url(#jb-far-arrow)' : undefined} />
      ))}
    </svg>,
    host,
  );
}
