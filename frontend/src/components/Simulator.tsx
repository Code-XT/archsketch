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
import { auditGraph } from "@/engine/audit";
import { presetById } from "@/engine/presets";
import { useThrottledValue } from "@/lib/hooks";
import { decodeGraph } from "@/engine/share";
import { emptyState, simulate, stepState } from "@/engine/simulate";
import type { NodeKind, SimGraph, SimState } from "@/engine/types";
import {
  cleanName,
  createDesign,
  CURRENT_KEY,
  MAX_NAME,
  readDesigns,
  removeDesign,
  untitledName,
  upsertDesign,
  writeDesigns,
  type SavedDesign,
} from "@/lib/designs";
import { loadRoom, roomsEnabled } from "@/lib/rooms";
import { fromSimGraph, newId, structuralKey, toSimGraph, type ArchData, type ArchNode, type FlowEdge } from "@/lib/graph";
import { AnalyzeDrawer } from "./AnalyzeDrawer";
import { ArchNodeView, STATUS_COLOR } from "./ArchNodeView";
import { FlowEdgeView, PARTICLE_BUDGET, particleCount } from "./FlowEdgeView";
import { ChaosControls } from "./ChaosControls";
import { CostBreakdown } from "./CostBreakdown";
import { DesignsPanel, type CurrentDesign } from "./DesignsPanel";
import { EndpointTable } from "./EndpointTable";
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

/** What counts as an edit for "unsaved changes": topology, config and layout, but not transient chaos toggles. */
function editKey(g: SimGraph): string {
  return JSON.stringify([
    g.nodes.map((n) => [n.id, n.kind, n.label, n.config, n.position?.x, n.position?.y]),
    g.edges.map((e) => [e.source, e.target]),
  ]);
}

/** Plain-JSON copy (drops undefined fields) so stored and live graphs compare equal. */
const plain = (g: SimGraph): SimGraph => JSON.parse(JSON.stringify(g));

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
  const [current, setCurrent] = useState<CurrentDesign>({ kind: "preset", presetId: DEFAULT_PRESET });
  const [designs, setDesigns] = useState<SavedDesign[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [baseline, setBaseline] = useState(() => editKey(toSimGraph(initial.nodes, initial.edges)));
  const [storageError, setStorageError] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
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
      const active = Object.values(r.nodes).some(
        (m) =>
          (m.queue && (m.queue.backlog > 0 || m.queue.growthRps > 0.5)) ||
          (m.autoscale && m.autoscale.desired !== m.autoscale.current),
      );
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
    (g: SimGraph) => {
      const rf = fromSimGraph(g);
      setNodes(rf.nodes);
      setEdges(rf.edges);
      setSimState(emptyState());
      setSimSeconds(0);
      window.setTimeout(() => fitView({ padding: 0.2, duration: 400 }), 50);
    },
    [setNodes, setEdges, fitView],
  );

  // ---- Designs: presets, saved designs, shared links -----------------------------
  const liveRef = useRef({ nodes, edges, designs, current });
  liveRef.current = { nodes, edges, designs, current };

  const persist = useCallback((list: SavedDesign[]) => {
    setDesigns(list);
    setStorageError(!writeDesigns(window.localStorage, list));
  }, []);

  /** Writes the open saved design if it changed. Returns the up-to-date list. */
  const flushCurrent = useCallback((): SavedDesign[] => {
    const { nodes: ns, edges: es, designs: list, current: cur } = liveRef.current;
    if (cur.kind !== "saved") return list;
    const d = list.find((x) => x.id === cur.id);
    if (!d) return list;
    const g = plain(toSimGraph(ns, es));
    if (JSON.stringify(g) === JSON.stringify(d.graph)) return list;
    const next = upsertDesign(list, { ...d, graph: g, updatedAt: Date.now() });
    persist(next);
    return next;
  }, [persist]);

  const openDesign = useCallback(
    (g: SimGraph, cur: CurrentDesign) => {
      loadGraph(g);
      setCurrent(cur);
      setBaseline(editKey(g));
      setNotice(null);
      try {
        if (cur.kind === "saved") window.localStorage.setItem(CURRENT_KEY, cur.id);
        else window.localStorage.removeItem(CURRENT_KEY);
      } catch {
        /* storage unavailable: nothing to remember */
      }
    },
    [loadGraph],
  );

  // Mount: load saved designs, then open a shared link, or the design that was open last time.
  useEffect(() => {
    const list = readDesigns(window.localStorage);
    setDesigns(list);
    setHydrated(true);
    const hash = new URLSearchParams(window.location.hash.slice(1)).get("g");
    const room = new URLSearchParams(window.location.search).get("room");
    if (hash) {
      decodeGraph(hash).then((g) =>
        g
          ? openDesign(g, { kind: "shared" })
          : setNotice("This share link is damaged or from an incompatible version. Showing a preset instead."),
      );
    } else if (room) {
      if (!roomsEnabled) setNotice("Short links need the ArchSketch server, which this deployment does not have.");
      else
        loadRoom(room)
          .then((g) => (g ? openDesign(g, { kind: "shared" }) : setNotice("That short link does not exist or could not be read.")))
          .catch(() => setNotice("The short-link server could not be reached."));
    } else {
      let lastId: string | null = null;
      try {
        lastId = window.localStorage.getItem(CURRENT_KEY);
      } catch {
        /* ignore */
      }
      const last = list.find((d) => d.id === lastId);
      if (last) openDesign(last.graph, { kind: "saved", id: last.id });
    }
  }, [openDesign]);

  // Autosave the open saved design shortly after each edit (including layout moves).
  const liveSig = JSON.stringify(toSimGraph(nodes, edges));
  useEffect(() => {
    if (!hydrated || current.kind !== "saved") return;
    const t = window.setTimeout(flushCurrent, 400);
    return () => window.clearTimeout(t);
  }, [liveSig, current, hydrated, flushCurrent]);

  const dirty = current.kind !== "saved" && editKey(toSimGraph(nodes, edges)) !== baseline;

  /** Before leaving a preset or shared design with edits, make sure the user means to drop them. */
  const confirmLeave = useCallback(() => {
    if (!dirty) return true;
    return window.confirm("Discard your changes? Use \u201cSave as my design\u201d first to keep them.");
  }, [dirty]);

  const openPreset = (id: string) => {
    if (current.kind === "preset" && current.presetId === id && !dirty) return;
    if (!confirmLeave()) return;
    flushCurrent();
    openDesign(presetById(id)!.graph(), { kind: "preset", presetId: id });
  };

  const openSaved = (id: string) => {
    if (current.kind === "saved" && current.id === id) return;
    if (!confirmLeave()) return;
    const list = flushCurrent();
    const d = list.find((x) => x.id === id);
    if (d) openDesign(d.graph, { kind: "saved", id: d.id });
  };

  const newDesign = () => {
    if (!confirmLeave()) return;
    const list = flushCurrent();
    const d = createDesign(list, untitledName(list), { nodes: [], edges: [] });
    persist(upsertDesign(list, d));
    openDesign(d.graph, { kind: "saved", id: d.id });
    window.setTimeout(() => titleRef.current?.select(), 60);
  };

  const saveAsMine = () => {
    const list = liveRef.current.designs;
    const base = current.kind === "preset" ? `${presetById(current.presetId)!.name} (mine)` : "Shared design";
    const d = createDesign(list, base, plain(toSimGraph(nodes, edges)));
    persist(upsertDesign(list, d));
    setCurrent({ kind: "saved", id: d.id });
    try {
      window.localStorage.setItem(CURRENT_KEY, d.id);
    } catch {
      /* ignore */
    }
    window.setTimeout(() => titleRef.current?.select(), 60);
  };

  const duplicateDesign = (id: string) => {
    if (!confirmLeave()) return;
    const list = flushCurrent();
    const src = list.find((x) => x.id === id);
    if (!src) return;
    const d = createDesign(list, `${src.name} copy`, src.graph);
    persist(upsertDesign(list, d));
    openDesign(d.graph, { kind: "saved", id: d.id });
  };

  const deleteDesign = (id: string) => {
    const d = designs.find((x) => x.id === id);
    if (!d || !window.confirm(`Delete \u201c${d.name}\u201d? This cannot be undone.`)) return;
    persist(removeDesign(designs, id));
    if (current.kind === "saved" && current.id === id)
      openDesign(presetById(DEFAULT_PRESET)!.graph(), { kind: "preset", presetId: DEFAULT_PRESET });
  };

  const renameCurrent = (name: string) => {
    if (current.kind !== "saved") return;
    const d = designs.find((x) => x.id === current.id);
    if (d) persist(upsertDesign(designs, { ...d, name: name.slice(0, MAX_NAME), updatedAt: Date.now() }));
  };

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
  const preset = current.kind === "preset" ? presetById(current.presetId) : undefined;
  const savedDesign = current.kind === "saved" ? designs.find((d) => d.id === current.id) : undefined;
  // The audit re-simulates the graph many times (chaos probes): run it at once after an edit,
  // but at most every 1.5 s while queues and autoscalers tick.
  const auditResult = useThrottledValue(result, key, 1500);
  const audit = useMemo(() => (reviewOpen ? auditGraph(graph, auditResult) : null), [reviewOpen, graph, auditResult]);

  const particleScale = useMemo(() => {
    const wanted = Object.values(result.edges).reduce((a, e) => a + particleCount(e.rps), 0);
    return wanted > PARTICLE_BUDGET ? PARTICLE_BUDGET / wanted : 1;
  }, [result]);
  const ctx = useMemo(() => ({ result, reducedMotion, particleScale }), [result, reducedMotion, particleScale]);

  return (
    <SimContext.Provider value={ctx}>
      <div className="app-shell">
        <header className="topbar">
          <div className="brand">
            <span className="brand__mark" aria-hidden="true" />
            <span className="brand__name">ArchSketch</span>
          </div>
          <div className="doc">
            {savedDesign ? (
              <>
                <input
                  ref={titleRef}
                  className="doc__title doc__title--input"
                  value={savedDesign.name}
                  maxLength={MAX_NAME}
                  aria-label="Design name"
                  onChange={(e) => renameCurrent(e.target.value)}
                  onBlur={(e) => renameCurrent(cleanName(e.target.value))}
                  onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                />
                <span className={`doc__status ${storageError ? "is-error" : ""}`} role="status">
                  {storageError ? "Not saved: browser storage is full or disabled" : "Saved in this browser"}
                </span>
              </>
            ) : (
              <>
                <span className="doc__title">{preset ? preset.name : "Shared design"}</span>
                <span className="doc__chip">{preset ? "Preset" : "From a link"}</span>
                {dirty && <span className="doc__status">Unsaved changes</span>}
                <button type="button" className={`btn btn--sm ${dirty ? "btn--primary" : ""}`} onClick={saveAsMine}>
                  Save as my design
                </button>
              </>
            )}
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

        <aside className="panel palette" aria-label="Designs and components">
          <DesignsPanel
            current={current}
            designs={designs}
            hydrated={hydrated}
            onOpenPreset={openPreset}
            onOpenSaved={openSaved}
            onNew={newDesign}
            onDuplicate={duplicateDesign}
            onDelete={deleteDesign}
          />
          <Palette onAdd={addNode} />
        </aside>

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
            onlyRenderVisibleElements={nodes.length > 40}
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
              <h2>{preset ? preset.name : savedDesign ? savedDesign.name : "Shared design"}</h2>
              <p>
                {preset
                  ? preset.description
                  : savedDesign
                    ? "Your design. Changes save automatically in this browser."
                    : "Opened from a share link. Save it as your own design to keep a copy."}
              </p>
              <p className="overview__tip">
                Select any component to tune it. Edges show live traffic: green under 50 ms, amber up to 250 ms, red when slow or
                dropping requests.
              </p>
              {simSeconds > 0 && <p className="overview__clock">Simulated time: {Math.round(simSeconds)} s</p>}
              <EndpointTable clients={clients} result={result} onSelect={selectNode} />
              <CostBreakdown cost={result.cost} />
            </div>
          )}
        </aside>

        <AnalyzeDrawer
          open={reviewOpen}
          onClose={() => setReviewOpen(false)}
          graph={graph}
          graphKey={key}
          audit={audit}
          onApply={applyOps}
          onFocus={focusNodes}
        />

        <SummaryBar result={result} labelOf={labelOf} onSelect={selectNode} />
      </div>
    </SimContext.Provider>
  );
}
