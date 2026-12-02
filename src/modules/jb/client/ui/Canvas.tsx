'use client';
// The board canvas (JB-201 to JB-205, JB-701, NFR-04) on React Flow (@xyflow/react).
// Drag positions live in React Flow's own state; the store sees one batch on drag stop (PERF-22, D-16).
import {
  Background, ConnectionMode, Controls, MiniMap, ReactFlow, ViewportPortal, applyNodeChanges, getViewportForBounds, useReactFlow, useStore, useStoreApi,
  type Connection, type Edge, type NodeChange, type OnNodeDrag, type OnMove, type ReactFlowState,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { nodeSize, STATUS_FIELD_ID } from '../../derive';
import { childrenOf, connect, deleteNodes, DragSession, duplicate, nearestInDirection, nodeLabel, nudge } from '../actions';
import { useBoard, useReadOnly, useStoreSelect, useUi } from '../context';
import { CANVAS_PROPS, FlowEdgeCache, FlowNodeCache, hiddenByCollapse, type FlowNode } from '../flow';
import type { Cursor } from '../live';
import FarEdges from './FarEdges';
import { deriveHandleBounds, FAR_ZOOM, FarZoomContext, NODE_TYPES } from './nodes';

// Far until a queued fit-to-board has run: a large board opens fitted far out, and starting near would mount every
// card with live handles, every connector and the minimap only to replace them all once the fit lands (PT-10).
const farZoom = (s: ReactFlowState) => s.fitViewQueued || s.transform[2] < FAR_ZOOM;
const paneSize = (s: ReactFlowState) => (s.width && s.height ? `${s.width}x${s.height}` : '');

/**
 * Opening a large board (PT-10): mounting, styling and measuring 2,000 cards is several hundred milliseconds of
 * main-thread work in one go, before any card shows. Above PROGRESSIVE_MIN cards the canvas is positioned first
 * (fitted from the stored sizes, as React Flow's fitView would with its default padding) and the cards are handed
 * to React Flow in slices, one per frame, sized to keep each frame's work near SLICE_BUDGET_MS. Smaller boards are
 * rendered at once and fitted by React Flow as before.
 */
const PROGRESSIVE_MIN = 300;
const SLICE_BUDGET_MS = 30;
// Literal props hoisted so each render passes the same references (see the handlers below).
const PAN_BUTTONS = [1, 2];
const MULTI_KEYS = ['Shift', 'Meta', 'Control'];
const PRO_OPTIONS = { hideAttribution: true };
const NO_EDGES: Edge[] = [];

export interface Pin { id: string; x: number; y: number; resolved: boolean; count: number }

interface Props {
  pins: Pin[];
  cursors: Cursor[];
  onPin: (threadId: string) => void;
  onPointer?: (x: number, y: number) => void;
  onViewport?: (v: { x: number; y: number; zoom: number }) => void;
  initialViewport: { x: number; y: number; zoom: number } | null;
  presentation?: boolean;
}

export default function Canvas({ pins, cursors, onPin, onPointer, onViewport, initialViewport, presentation }: Props) {
  const { store, ui, announce } = useBoard();
  const readOnly = useReadOnly() || Boolean(presentation);
  const revision = useStoreSelect((s) => s.revision);
  const rf = useReactFlow<FlowNode>();
  const cache = useRef(new FlowNodeCache());
  const edgeCache = useRef(new FlowEdgeCache());
  const lastBuilt = useRef(new Map<string, FlowNode>());
  const storeFar = useStore(farZoom);
  const pane = useStore(paneSize);
  // Progressive first render (see PROGRESSIVE_MIN): null = everything; a number = cards handed to React Flow so far.
  const [progressiveStart] = useState(() => store.view.nodes.size > PROGRESSIVE_MIN);
  const [limit, setLimit] = useState<number | null>(() => (progressiveStart ? 0 : null));
  const progressive = limit !== null;
  const far = storeFar || (progressive && limit === 0);
  const rfApi = useStoreApi<FlowNode>();
  // Leaving far zoom: cards measured without handles get handle bounds from their size before React Flow's
  // connectors render in this same pass (otherwise they are skipped until the cards are measured again).
  useMemo(() => { if (!far) deriveHandleBounds(rfApi.getState().nodeLookup); }, [far, rfApi]);
  const drag = useRef<{ session: DragSession; anchor: string; x0: number; y0: number; carries: boolean } | null>(null);
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const focused = useRef<string | null>(null);

  const statusLabel = useCallback((id: string) => store.view.fields.get(STATUS_FIELD_ID)?.options.find((o) => o.id === id)?.label, [store]);

  // Rebuild canvas arrays when the store changes (commits only, never per drag frame). Unchanged nodes keep their objects.
  useEffect(() => {
    const view = store.view;
    const hidden = hiddenByCollapse(view.nodes, childrenOf(view.nodes));
    const built = cache.current.build(view.nodes, hidden, readOnly, (n) => nodeLabel(n, statusLabel));
    // React Flow keeps its own copies of our node objects (measured size, selection, drag position) through
    // onNodesChange. A node whose record did not change keeps React Flow's copy; a changed one carries its measured
    // size and selection over. Handing back the cache's original objects made React Flow treat every node as new:
    // all 2,000 were re-adopted, lost their measurements and were measured again on every edit (PT-10 to PT-12).
    const last = lastBuilt.current;
    const moving = drag.current?.session.start;
    setNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      let same = prev.length === built.length;
      const out = built.map((n, i) => {
        const p = prevById.get(n.id);
        if (!p) { same = false; return n; }
        if (last.get(n.id) === n) { if (prev[i] !== p) same = false; return p; }
        same = false;
        return { ...n, measured: p.measured, selected: p.selected, ...(moving?.has(n.id) ? { position: p.position } : {}) };
      });
      return same ? prev : out;
    });
    lastBuilt.current = new Map(built.map((n) => [n.id, n]));
    setEdges(edgeCache.current.build(view.edges, view.nodes, hidden)); // same array when no edge changed
  }, [revision, readOnly, store, statusLabel]);

  // Position the view before the first slice: the saved viewport, else a fit of the stored card sizes.
  const slice = useRef({ size: 150, last: 0, positioned: false });
  useEffect(() => {
    const sl = slice.current;
    if (!progressive || sl.positioned || !pane) return;
    sl.positioned = true;
    if (!initialViewport) {
      const [w, h] = pane.split('x').map(Number);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of store.view.nodes.values()) {
        const sz = nodeSize(n);
        x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + sz.w); y1 = Math.max(y1, n.y + sz.h);
      }
      void rf.setViewport(getViewportForBounds({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, w, h, CANVAS_PROPS.minZoom, CANVAS_PROPS.maxZoom, 0.1));
    }
    const raf = requestAnimationFrame((t) => { sl.last = t; setLimit(sl.size); });
    return () => cancelAnimationFrame(raf);
  }, [progressive, pane, initialViewport, rf, store]);
  // Then one slice per frame, sized from how long the previous frame took, until every card is handed over.
  const total = nodes.length;
  useEffect(() => {
    if (!progressive || !limit) return;
    const raf = requestAnimationFrame((t) => {
      const sl = slice.current;
      const took = t - sl.last;
      sl.size = Math.max(25, Math.round(sl.size * (took > SLICE_BUDGET_MS * 1.5 ? 0.6 : took < SLICE_BUDGET_MS ? 1.4 : 1)));
      sl.last = t;
      setLimit((l) => (l === null || l + sl.size >= total ? null : l + sl.size));
    });
    return () => cancelAnimationFrame(raf);
  }, [progressive, limit, total]);
  const shownNodes = useMemo(() => (limit === null ? nodes : nodes.slice(0, limit)), [nodes, limit]);

  const onNodesChange = useCallback((changes: NodeChange<FlowNode>[]) => {
    setNodes((ns) => applyNodeChanges(changes, ns));
    if (changes.some((c) => c.type === 'select')) {
      queueMicrotask(() => ui.set({ selection: rf.getNodes().filter((n) => n.selected).map((n) => n.id) }));
    }
  }, [rf, ui]);

  const onNodeDragStart: OnNodeDrag<FlowNode> = useCallback((_e, node, dragged) => {
    if (readOnly) return;
    const session = new DragSession(store, dragged.map((n) => n.id));
    drag.current = { session, anchor: node.id, x0: node.position.x, y0: node.position.y, carries: session.moving.length > dragged.length };
  }, [readOnly, store]);

  const onNodeDrag: OnNodeDrag<FlowNode> = useCallback((_e, node) => {
    const d = drag.current;
    // React Flow moves the dragged nodes itself; only carried nodes (subtree, section members) need a pass here, and
    // a drag without any skips the per-frame copy of the whole node array (PT-11).
    if (!d || !d.carries || node.id !== d.anchor) return;
    const pos = d.session.positions(node.position.x - d.x0, node.position.y - d.y0);
    // Carried nodes (subtree, section members) follow in transient state only.
    setNodes((ns) => ns.map((n) => {
      const p = pos.get(n.id);
      return p && !n.dragging && (n.position.x !== p.x || n.position.y !== p.y) ? { ...n, position: p } : n;
    }));
  }, []);

  const onNodeDragStop: OnNodeDrag<FlowNode> = useCallback((_e, node) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const dx = node.position.x - d.x0, dy = node.position.y - d.y0;
    if (d.session.end(dx, dy)) announce(`${d.session.moving.length} ${d.session.moving.length === 1 ? 'card' : 'cards'} moved`);
  }, [announce]);

  const onConnect = useCallback((c: Connection) => {
    if (readOnly || !c.source || !c.target) return;
    const side = (h: string | null | undefined) => (h ? h.replace(/^[st]-/, '') : null);
    if (connect(store, c.source, c.target, side(c.sourceHandle), side(c.targetHandle))) announce('Connector added');
  }, [readOnly, store, announce]);

  // ── keyboard (NFR-04) ──
  const focusNode = useCallback((id: string) => {
    const n = store.view.nodes.get(id);
    if (!n) return;
    focused.current = id;
    const el = () => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
    if (!el()) void rf.setCenter(n.x + 120, n.y + 60, { zoom: Math.max(rf.getZoom(), 0.6), duration: 0 });
    requestAnimationFrame(() => el()?.focus());
  }, [rf, store]);

  const selectedIds = useCallback(() => rf.getNodes().filter((n) => n.selected).map((n) => n.id), [rf]);

  const onKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const mod = e.ctrlKey || e.metaKey;
    const nodeEl = target.closest<HTMLElement>('.react-flow__node');
    const current = nodeEl?.dataset.id ?? focused.current;
    const dirs: Record<string, 'up' | 'down' | 'left' | 'right'> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
    if (e.key in dirs) {
      e.preventDefault();
      if (e.altKey) {
        if (readOnly) return;
        const ids = selectedIds().length ? selectedIds() : current ? [current] : [];
        const step = e.shiftKey ? 1 : 8;
        const [dx, dy] = { up: [0, -step], down: [0, step], left: [-step, 0], right: [step, 0] }[dirs[e.key]];
        const moved = nudge(store, ids, dx, dy);
        if (moved) announce(`${moved} ${moved === 1 ? 'card' : 'cards'} moved`);
        return;
      }
      const from = current ? store.view.nodes.get(current) : [...store.view.nodes.values()][0];
      if (!from) return;
      const next = current ? nearestInDirection(store.view.nodes.values(), from, dirs[e.key]) : from;
      if (next) focusNode(next.id); else announce('No card in that direction');
      return;
    }
    if (e.key === 'Enter' && current) { e.preventDefault(); ui.set({ panelNodeId: current, panelEdgeId: null }); return; }
    if (e.key === 'Escape') { setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n))); ui.set({ panelNodeId: null, panelEdgeId: null, selection: [] }); return; }
    if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); setNodes((ns) => ns.map((n) => ({ ...n, selected: !n.hidden }))); return; }
    if (readOnly) return;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); const r = e.shiftKey ? store.redo() : store.undo(); if (r === 'skipped') announce('Nothing to undo, others have changed these items'); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); store.redo(); return; }
    if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      const ids = selectedIds().length ? selectedIds() : current ? [current] : [];
      const made = duplicate(store, ids);
      if (made.length) announce(`${made.length} ${made.length === 1 ? 'card' : 'cards'} duplicated`);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const ids = selectedIds().length ? selectedIds() : current ? [current] : [];
      if (!ids.length) return;
      e.preventDefault();
      const kids = childrenOf(store.view.nodes);
      const hasSub = ids.some((i) => (kids.get(i) ?? []).length);
      // JB-806: Keep sub-items or Delete all, both one undo step.
      const mode = hasSub ? (window.confirm('This card has sub-items. OK deletes them too; Cancel keeps them and moves them up.') ? 'all' : 'keep') : 'keep';
      const n = deleteNodes(store, ids, mode);
      if (n) { announce(`${n} ${n === 1 ? 'card' : 'cards'} deleted`); ui.set({ panelNodeId: null, selection: [] }); }
    }
  }, [readOnly, store, ui, announce, focusNode, selectedIds]);

  const edgePanel = useCallback((_: unknown, edge: Edge) => {
    if (!edge.id.startsWith('h:')) ui.set({ panelEdgeId: edge.id, panelNodeId: null });
  }, [ui]);

  const deepFocus = useUi((s) => s.highlighted);
  useEffect(() => { if (deepFocus) { const n = store.view.nodes.get(deepFocus); if (n) void rf.setCenter(n.x + 120, n.y + 60, { zoom: 1, duration: 300 }); } }, [deepFocus, rf, store]);

  const moveEnd = useRef<ReturnType<typeof setTimeout> | null>(null);
  const defaultViewport = useMemo(() => initialViewport ?? undefined, [initialViewport]);

  // Handlers passed to React Flow keep one identity: a new function on each render is written into React Flow's store,
  // which runs every node, edge and handle selector again (PT-11: the canvas re-renders on every drag frame).
  const latest = useRef({ onPointer, onViewport });
  useEffect(() => { latest.current = { onPointer, onViewport }; });
  const hasPointer = Boolean(onPointer);
  const onPointerMove = useCallback((e: ReactPointerEvent) => {
    const fn = latest.current.onPointer;
    if (!fn) return;
    const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    fn(p.x, p.y);
  }, [rf]);
  const onMoveEnd: OnMove = useCallback((_, v) => {
    if (!latest.current.onViewport) return;
    if (moveEnd.current) clearTimeout(moveEnd.current);
    moveEnd.current = setTimeout(() => latest.current.onViewport?.(v), 1000);
  }, []);
  const onNodeDoubleClick = useCallback((_: ReactMouseEvent, n: FlowNode) => ui.set({ panelNodeId: n.id, panelEdgeId: null }), [ui]);
  const onNodeClick = useCallback((_: ReactMouseEvent, n: FlowNode) => { focused.current = n.id; }, []);
  const onPaneClick = useCallback(() => ui.set({ panelNodeId: null, panelEdgeId: null }), [ui]);

  return (
    <FarZoomContext.Provider value={far}>
    <div className={`jb-canvas ${far ? 'jb-far' : ''}`} onKeyDown={onKeyDown} onPointerMove={hasPointer ? onPointerMove : undefined}>
      <ReactFlow<FlowNode>
        {...CANVAS_PROPS}
        nodes={shownNodes} edges={far ? NO_EDGES : edges} nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        onNodeDragStart={onNodeDragStart} onNodeDrag={onNodeDrag} onNodeDragStop={onNodeDragStop}
        onConnect={onConnect} connectionMode={ConnectionMode.Loose}
        onNodeDoubleClick={onNodeDoubleClick}
        onNodeClick={onNodeClick}
        onEdgeClick={edgePanel}
        onPaneClick={onPaneClick}
        nodesDraggable={!readOnly} nodesConnectable={!readOnly} elementsSelectable
        selectionOnDrag={!readOnly} panOnDrag={readOnly ? true : PAN_BUTTONS} selectionKeyCode="Shift" multiSelectionKeyCode={MULTI_KEYS}
        deleteKeyCode={null} zoomOnDoubleClick={false}
        defaultViewport={defaultViewport} fitView={!initialViewport && !progressiveStart}
        onMoveEnd={onMoveEnd}
        proOptions={PRO_OPTIONS}
        aria-label="Board canvas. Tab to a card, arrow keys move between cards, Enter opens details, Alt and arrows move cards."
      >
        <Background gap={24} />
        {!presentation && <Controls showInteractive={false} />}
        {/* Far out the canvas already shows the board as an overview, so the minimap (one store subscriber per card)
            is left out and connectors are drawn by FarEdges (see FAR_ZOOM). */}
        {!presentation && !far && <MiniMap pannable zoomable ariaLabel="Board overview" />}
        {far && <FarEdges edges={edges} />}
        <ViewportPortal>
          {pins.map((p) => (
            <button key={p.id} type="button" className={`jb-pin ${p.resolved ? 'jb-pin-resolved' : ''}`} style={{ transform: `translate(${p.x}px, ${p.y}px)` }}
              onClick={() => onPin(p.id)} aria-label={`Comment thread, ${p.count} ${p.count === 1 ? 'message' : 'messages'}${p.resolved ? ', resolved' : ''}`}>
              {p.count}
            </button>
          ))}
          {cursors.map((c) => (
            <div key={c.userId} className="jb-cursor" style={{ transform: `translate(${c.x}px, ${c.y}px)`, color: c.colour }} aria-hidden>
              <svg width="14" height="14" viewBox="0 0 14 14"><path d="M0 0 L14 5 L6 7 L4 14 Z" fill="currentColor" /></svg>
              <span style={{ background: c.colour }}>{c.name}</span>
            </div>
          ))}
        </ViewportPortal>
      </ReactFlow>
    </div>
    </FarZoomContext.Provider>
  );
}
