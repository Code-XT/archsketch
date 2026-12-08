"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addEdge,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type IsValidConnection,
} from "@xyflow/react";
import { SPECS } from "@/engine/catalog";
import { applyPatch, type PatchOp } from "@/engine/patch";
import { PRESETS, presetById } from "@/engine/presets";
import { decodeGraph } from "@/engine/share";
import { emptyState, simulate, stepState } from "@/engine/simulate";
import type { NodeKind, SimGraph, SimState } from "@/engine/types";
import { loadRoom, roomsEnabled } from "@/lib/rooms";
import { fromSimGraph, newId, structuralKey, toSimGraph, type ArchData, type ArchNode, type FlowEdge } from "@/lib/graph";
import { AnalyzeDrawer } from "./AnalyzeDrawer";
import { ArchNodeView, STATUS_COLOR } from "./ArchNodeView";
import { FlowEdgeView } from "./FlowEdgeView";
import { ChaosControls } from "./ChaosControls";
import { CostBreakdown } from "./CostBreakdown";
import { Inspector } from "./Inspector";
import { DRAG_MIME, Palette } from "./Palette";
import { ShareMenu } from "./ShareMenu";
import { SimContext } from "./SimContext";
import { SummaryBar } from "./SummaryBar";

const nodeTypes = { arch: ArchNodeView };
const edgeTypes = { flow: FlowEdgeView };
/** One UI tick (250 ms) advances queue backlogs by this many simulated seconds. */
export const SIM_SECONDS_PER_TICK = 5;
const TICK_MS = 250;
const DEFAULT_PRESET = "monolith";

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return reduced;
}

export default function Simulator() {
  return (
    <ReactFlowProvider>
      <Workbench />
    </ReactFlowProvider>
  );
}

function Workbench() {
  const initial = useMemo(() => fromSimGraph(presetById(DEFAULT_PRESET)!.graph()), []);
  const [nodes, setNodes, onNodesChange] = useNodesState<ArchNode>(initial.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>(initial.edges);
  const [presetId, setPresetId] = useState<string | null>(DEFAULT_PRESET);
  const [simState, setSimState] = useState<SimState>(emptyState);
  const [simSeconds, setSimSeconds] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const { screenToFlowPosition, fitView, getViewport } = useReactFlow();
  const wrapper = useRef<HTMLDivElement>(null);

  // ---- Simulation ----------------------------------------------------------------
  const rawGraph = toSimGraph(nodes, edges);
  const key = structuralKey(rawGraph);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-derive only when structure changes, not on drag
  const graph: SimGraph = useMemo(() => rawGraph, [key]);
  const result = useMemo(() => simulate(graph, simState), [graph, simState]);

  const live = useRef({ graph, simState, result });
  live.current = { graph, simState, result };
  useEffect(() => {
    const t = window.setInterval(() => {
      const { graph: g, simState: s, result: r } = live.current;
      const active = Object.values(r.nodes).some((m) => m.queue && (m.queue.backlog > 0 || m.queue.growthRps > 0.5));
      if (!active) return;
      setSimState(stepState(g, s, r, SIM_SECONDS_PER_TICK));
      setSimSeconds((x) => x + SIM_SECONDS_PER_TICK);
    }, TICK_MS);
    return () => window.clearInterval(t);
  }, []);

  // Refit once nodes have been measured on first paint.
  useEffect(() => {
    const t = window.setTimeout(() => fitView({ padding: 0.2 }), 50);
    return () => window.clearTimeout(t);
  }, [fitView]);

  // The review drawer widens the side column: refit so nothing hides behind it.
  useEffect(() => {
    const t = window.setTimeout(() => fitView({ padding: 0.2, duration: 300 }), 260);
    return () => window.clearTimeout(t);
  }, [reviewOpen, fitView]);

  // ---- Graph editing ---------------------------------------------------------------
  const loadGraph = useCallback(
    (g: SimGraph, preset: string | null) => {
      const rf = fromSimGraph(g);
      setNodes(rf.nodes);
      setEdges(rf.edges);
      setPresetId(preset);
      setSimState(emptyState());
      setSimSeconds(0);
      window.setTimeout(() => fitView({ padding: 0.2, duration: 400 }), 50);
    },
    [setNodes, setEdges, fitView],
  );

  // Open a shared design from #g=… (URL-encoded) or ?room=… (server-persisted).
  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1)).get("g");
    const room = new URLSearchParams(window.location.search).get("room");
    if (hash) {
      decodeGraph(hash).then((g) =>
        g ? loadGraph(g, null) : setNotice("This share link is damaged or from an incompatible version. Showing a preset instead."),
      );
    } else if (room) {
      if (!roomsEnabled) setNotice("Room links need the ArchSketch API, which this deployment does not have.");
      else
        loadRoom(room)
          .then((g) => (g ? loadGraph(g, null) : setNotice("That room does not exist or could not be read.")))
          .catch(() => setNotice("The room server could not be reached."));
    }
  }, [loadGraph]);

  const live2 = useRef({ nodes, edges });
  live2.current = { nodes, edges };
  const getGraph = useCallback(() => toSimGraph(live2.current.nodes, live2.current.edges), []);

  const updateNode = useCallback(
    (id: string, patch: Partial<ArchData>) =>
      setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n))),
    [setNodes],
  );

  const deleteNode = useCallback(
    (id: string) => {
      setNodes((ns) => ns.filter((n) => n.id !== id));
      setEdges((es) => es.filter((e) => e.source !== id && e.target !== id));
    },
    [setNodes, setEdges],
  );

  const addNode = useCallback(
    (kind: NodeKind, position?: { x: number; y: number }) => {
      let pos = position;
      if (!pos) {
        const rect = wrapper.current?.getBoundingClientRect();
        const vp = getViewport();
        const cx = rect ? rect.width / 2 : 400;
        const cy = rect ? rect.height / 2 : 300;
        pos = { x: (cx - vp.x) / vp.zoom - 80 + Math.random() * 40, y: (cy - vp.y) / vp.zoom - 40 + Math.random() * 40 };
      }
      const id = newId(kind);
      const spec = SPECS[kind];
      setNodes((ns) => [
        ...ns.map((n) => ({ ...n, selected: false })),
        { id, type: "arch", position: pos!, selected: true, data: { kind, label: spec.title, config: { ...spec.defaults } } },
      ]);
    },
    [setNodes, getViewport],
  );

  const onConnect = useCallback(
    (c: Connection) =>
      setEdges((es) => addEdge({ ...c, id: `e-${c.source}-${c.target}`, type: "flow" }, es) as FlowEdge[]),
    [setEdges],
  );

  const isValidConnection: IsValidConnection<FlowEdge> = useCallback(
    (c) => {
      if (c.source === c.target) return false;
      const target = nodes.find((n) => n.id === c.target);
      if (!target || target.data.kind === "client") return false;
      return !edges.some((e) => e.source === c.source && e.target === c.target);
    },
    [nodes, edges],
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      const kind = e.dataTransfer.getData(DRAG_MIME) as NodeKind;
      if (!kind || !(kind in SPECS)) return;
      const p = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      addNode(kind, { x: p.x - 80, y: p.y - 30 });
    },
    [screenToFlowPosition, addNode],
  );

  const selectNode = useCallback(
    (id: string) => setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === id }))),
    [setNodes],
  );
  const labelOf = useCallback((id: string) => nodes.find((n) => n.id === id)?.data.label ?? id, [nodes]);

  // Global chaos: flash sale on every client / bring everything back.
  const clients = nodes.filter((n) => n.data.kind === "client");
  const flashSale = clients.length > 0 && clients.every((n) => n.data.spike);
  const anyDown = nodes.some((n) => n.data.down);
  const toggleFlashSale = () =>
    setNodes((ns) => ns.map((n) => (n.data.kind === "client" ? { ...n, data: { ...n.data, spike: !flashSale } } : n)));
  const restoreAll = () =>
    setNodes((ns) => ns.map((n) => (n.data.down ? { ...n, data: { ...n.data, down: false } } : n)));

  const applyOps = useCallback(
    (ops: PatchOp[]) => {
      const next = applyPatch(toSimGraph(nodes, edges), ops);
      const rf = fromSimGraph(next);
      const touched = new Set(ops.flatMap((o) => (o.op === "add" ? [o.node.id] : o.op === "update" ? [o.id] : [])));
      setNodes(rf.nodes.map((n) => ({ ...n, selected: false, className: touched.has(n.id) ? "just-fixed" : undefined })));
      setEdges(rf.edges);
      setPresetId(null);
    },
    [nodes, edges, setNodes, setEdges],
  );

  const focusNodes = useCallback(
    (ids: string[]) => {
      setNodes((ns) => ns.map((n) => ({ ...n, selected: ids.includes(n.id) })));
      window.setTimeout(() => fitView({ nodes: ids.map((id) => ({ id })), padding: 0.6, duration: 400, maxZoom: 1.2 }), 30);
    },
    [setNodes, fitView],
  );

  const selected = nodes.find((n) => n.selected) ?? null;
  const preset = presetId ? presetById(presetId) : undefined;
  const ctx = useMemo(() => ({ result, reducedMotion }), [result, reducedMotion]);

  return (
    <SimContext.Provider value={ctx}>
      <div className="app-shell">
        <header className="topbar">
          <div className="brand">
            <span className="brand__mark" aria-hidden="true" />
            <span className="brand__name">ArchSketch</span>
          </div>
          <div className="presets" role="tablist" aria-label="Reference architectures">
            {PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={presetId === p.id}
                className="preset"
                onClick={() => loadGraph(p.graph(), p.id)}
              >
                <span className="preset__name">{p.name}</span>
                <span className="preset__tag">{p.tagline}</span>
              </button>
            ))}
            <button type="button" className="preset preset--blank" onClick={() => loadGraph({ nodes: [], edges: [] }, null)}>
              <span className="preset__name">Blank canvas</span>
              <span className="preset__tag">Start from scratch</span>
            </button>
          </div>
          <div className="topbar__actions">
            <ShareMenu getGraph={getGraph} />
            {anyDown && (
              <button type="button" className="btn btn--ghost" onClick={restoreAll}>
                Restore all
              </button>
            )}
            <button type="button" className="btn btn--primary" onClick={() => setReviewOpen(true)} disabled={nodes.length === 0}>
              Review
            </button>
            <button
              type="button"
              className="btn btn--warn"
              aria-pressed={flashSale}
              disabled={clients.length === 0}
              onClick={toggleFlashSale}
            >
              {flashSale ? "End flash sale" : "Flash sale 5×"}
            </button>
          </div>
        </header>

        <Palette onAdd={addNode} />

        <main className="canvas" ref={wrapper} onDrop={onDrop} onDragOver={(e) => e.preventDefault()}>
          <ReactFlow<ArchNode, FlowEdge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            defaultEdgeOptions={{ type: "flow" }}
            forceColorMode="dark"
            fitView
            fitViewOptions={{ padding: 0.2 }}
            minZoom={0.2}
            proOptions={{ hideAttribution: true }}
            deleteKeyCode={["Backspace", "Delete"]}
          >
            <Background id="minor" variant={BackgroundVariant.Lines} gap={24} color="var(--grid-minor)" />
            <Background id="major" variant={BackgroundVariant.Lines} gap={120} color="var(--grid-major)" />
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              nodeColor={(n) => STATUS_COLOR[result.nodes[n.id]?.status ?? "idle"]}
              maskColor="rgba(13, 24, 38, 0.75)"
            />
          </ReactFlow>
          {notice && (
            <div className="canvas__notice" role="alert">
              <p>{notice}</p>
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => setNotice(null)}>
                Dismiss
              </button>
            </div>
          )}
          {nodes.length === 0 && (
            <div className="canvas__empty">
              <p>Drag a Client Traffic node from the left to start, then connect components by dragging between their handles.</p>
            </div>
          )}
        </main>

        <aside className="panel sidepanel" aria-label="Inspector">
          {selected ? (
            <Inspector node={selected} metrics={result.nodes[selected.id]} onChange={updateNode} onDelete={deleteNode}>
              <ChaosControls node={selected} onChange={updateNode} />
            </Inspector>
          ) : (
            <div className="overview">
              <h2>{preset ? preset.name : "Your architecture"}</h2>
              <p>{preset ? preset.description : "Select a component to configure it and see its live metrics."}</p>
              <p className="overview__tip">
                Select any component to tune it. Edges show live traffic: green under 50 ms, amber up to 250 ms, red when slow or
                dropping requests.
              </p>
              {simSeconds > 0 && <p className="overview__clock">Simulated time: {Math.round(simSeconds)} s</p>}
              <CostBreakdown cost={result.cost} />
            </div>
          )}
        </aside>

        <AnalyzeDrawer
          open={reviewOpen}
          onClose={() => setReviewOpen(false)}
          graph={graph}
          graphKey={key}
          result={result}
          onApply={applyOps}
          onFocus={focusNodes}
        />

        <SummaryBar result={result} labelOf={labelOf} onSelect={selectNode} />
      </div>
    </SimContext.Provider>
  );
}
