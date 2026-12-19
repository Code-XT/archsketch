"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addEdge,
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  getNodesBounds,
  getViewportForBounds,
  type Connection,
  type IsValidConnection,
  type OnConnectEnd,
} from "@xyflow/react";
import { SPECS } from "@/engine/catalog";
import { applyPatch, type PatchOp } from "@/engine/patch";
import { auditGraph } from "@/engine/audit";
import { presetById } from "@/engine/presets";
import { useThrottledValue } from "@/lib/hooks";
import { decodeGraph } from "@/engine/share";
import { emptyState, simulate, stepState } from "@/engine/simulate";
import type { NodeKind, SimGraph, SimNode, SimState } from "@/engine/types";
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
import { autoConnection, connectionProblem } from "@/lib/connect";
import { COL_GAP, ROW_GAP, tidyLayout } from "@/lib/layout";
import {
  fromSimGraph,
  newId,
  structuralKey,
  toSimGraph,
  type ArchData,
  type ArchNode,
  type FlowEdge,
  type GraphExtras,
} from "@/lib/graph";
import { AnalyzeDrawer } from "./AnalyzeDrawer";
import { ArchNodeView, STATUS_COLOR } from "./ArchNodeView";
import { FlowEdgeView, PARTICLE_BUDGET, particleCount } from "./FlowEdgeView";
import { NodeFaultControls } from "./FaultControls";
import { EdgeInspector } from "./EdgeInspector";
import { ChaosPanel, activeFaults, type ActiveFault } from "./ChaosPanel";
import { GameDayDock } from "./GameDayDock";
import { mergeNodeFaults, zoneImpact, type Scenario } from "@/engine/chaos";
import { faultsFor } from "@/engine/faults";
import { scenariosFor } from "@/engine/scenarios";
import { useChaosRunner } from "@/lib/useChaosRunner";
import type { EdgeFaults, GlobalChaos, Slo } from "@/engine/types";
import { CostBreakdown } from "./CostBreakdown";
import { DesignsPanel, type CurrentDesign } from "./DesignsPanel";
import { EndpointTable } from "./EndpointTable";
import { Inspector } from "./Inspector";
import { DRAG_MIME, Palette } from "./Palette";
import { ShareMenu } from "./ShareMenu";
import { SimContext } from "./SimContext";
import { InsightBar } from "./InsightBar";
import { LoadCurve } from "./LoadCurve";
import { insight as describeInsight } from "@/engine/analysis";
import { useAnalysis } from "@/lib/useAnalysis";
import { usePanels, type LeftPanel } from "@/lib/usePanels";
import { validateOps } from "@/engine/patch";

interface Toast {
  text: string;
  tone?: "error";
  action?: { label: string; run: () => void };
}

const nodeTypes = { arch: ArchNodeView };
/** The minimap earns its corner only once a design is bigger than the screen. */
const MINIMAP_FROM = 12;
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
    g.slo ?? null,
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
  /** Global chaos and the SLO: graph-wide, kept beside React Flow's nodes and edges. */
  const [extras, setExtras] = useState<GraphExtras>({});
  const extrasRef = useRef(extras);
  extrasRef.current = extras;
  const [baseline, setBaseline] = useState(() => editKey(toSimGraph(initial.nodes, initial.edges)));
  const [storageError, setStorageError] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const [simState, setSimState] = useState<SimState>(emptyState);
  const [simSeconds, setSimSeconds] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), toast.action ? 6000 : 4500);
    return () => window.clearTimeout(t);
  }, [toast]);
  const reducedMotion = usePrefersReducedMotion();
  const panels = usePanels();
  const [showMap, setShowMap] = useState(true);
  const [highlight, setHighlight] = useState<ReadonlySet<string>>(() => new Set());
  const highlightIds = useCallback((ids: string[] | null) => setHighlight(new Set(ids ?? [])), []);
  const [lastLeft, setLastLeft] = useState<Exclude<LeftPanel, null>>("components");
  const toggleLeft = useCallback(
    (which?: Exclude<LeftPanel, null>) => {
      const target = which ?? lastLeft;
      setLastLeft(target);
      panels.setLeft(panels.left === target ? null : target);
    },
    [panels, lastLeft],
  );
  const { screenToFlowPosition, fitView, getViewport, setViewport, getNodes } = useReactFlow();
  const wrapper = useRef<HTMLDivElement>(null);

  // ---- Simulation ----------------------------------------------------------------
  const rawGraph = toSimGraph(nodes, edges, extras);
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

  /** True while the view is the app's own fit (no user pan or zoom since). */
  const fittedRef = useRef(true);
  // Fit the design once React Flow has measured every node (fitting earlier uses guessed sizes).
  const fitSoon = useCallback(
    (duration = 0) => {
      let frames = 0;
      const go = () => {
        if (getNodes().some((n) => !n.measured?.width) && frames++ < 30) {
          requestAnimationFrame(go);
          return;
        }
        fittedRef.current = true;
        fitView({ padding: "8%", duration, maxZoom: 1.25 });
      };
      requestAnimationFrame(() => requestAnimationFrame(go));
    },
    [getNodes, fitView],
  );
  useEffect(() => fitSoon(), [fitSoon]);

  // ---- Graph editing ---------------------------------------------------------------
  const loadGraph = useCallback(
    (g: SimGraph) => {
      const rf = fromSimGraph(g);
      setNodes(rf.nodes);
      setEdges(rf.edges);
      setExtras({ chaos: g.chaos, slo: g.slo });
      setSimState(emptyState());
      setSimSeconds(0);
      fitSoon(300);
    },
    [setNodes, setEdges, fitSoon],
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
    const g = plain(toSimGraph(ns, es, extrasRef.current));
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
  const liveSig = JSON.stringify(toSimGraph(nodes, edges, extras));
  useEffect(() => {
    if (!hydrated || current.kind !== "saved") return;
    const t = window.setTimeout(flushCurrent, 400);
    return () => window.clearTimeout(t);
  }, [liveSig, current, hydrated, flushCurrent]);

  const dirty = current.kind !== "saved" && editKey(toSimGraph(nodes, edges, extras)) !== baseline;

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
    const d = createDesign(list, base, plain(toSimGraph(nodes, edges, extras)));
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
  const getGraph = useCallback(() => toSimGraph(live2.current.nodes, live2.current.edges, extrasRef.current), []);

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
      const id = newId(kind);
      const spec = SPECS[kind];
      // Wire it to the selected component when the direction is obvious (Redis after a service, an LB before it).
      const { nodes: ns0, edges: es0 } = live2.current;
      const sim = toSimGraph(ns0, es0);
      const sel = ns0.find((n) => n.selected);
      const selSim = sel ? sim.nodes.find((n) => n.id === sel.id)! : null;
      const fresh = { id, kind, label: spec.title, config: { ...spec.defaults } } as SimNode;
      let dir = autoConnection(selSim, kind);
      if (dir && selSim) {
        const [a, b] = dir === "after" ? [selSim, fresh] : [fresh, selSim];
        if (connectionProblem(a, b, sim.edges)) dir = null;
      }
      let pos = position;
      if (!pos && dir && sel) {
        const siblings = dir === "after" ? es0.filter((e) => e.source === sel.id).length : es0.filter((e) => e.target === sel.id).length;
        pos = { x: sel.position.x + (dir === "after" ? COL_GAP : -COL_GAP), y: sel.position.y + siblings * ROW_GAP };
      }
      if (!pos) {
        const rect = wrapper.current?.getBoundingClientRect();
        const vp = getViewport();
        const cx = rect ? rect.width / 2 : 400;
        const cy = rect ? rect.height / 2 : 300;
        pos = { x: (cx - vp.x) / vp.zoom - 80 + Math.random() * 40, y: (cy - vp.y) / vp.zoom - 40 + Math.random() * 40 };
      }
      setNodes((ns) => [
        ...ns.map((n) => ({ ...n, selected: false })),
        { id, type: "arch", position: pos!, selected: true, data: { kind, label: spec.title, config: { ...spec.defaults } } },
      ]);
      if (dir && sel) {
        const [source, target] = dir === "after" ? [sel.id, id] : [id, sel.id];
        const edgeId = `e-${source}-${target}`;
        setEdges((es) => [...es, { id: edgeId, source, target, type: "flow" }]);
        const [from, to] = dir === "after" ? [sel.data.label, spec.title] : [spec.title, sel.data.label];
        setToast({
          text: `Connected ${from} → ${to}.`,
          action: { label: "Undo", run: () => setEdges((es) => es.filter((e) => e.id !== edgeId)) },
        });
      }
    },
    [setNodes, setEdges, getViewport],
  );

  const onConnect = useCallback(
    (c: Connection) =>
      setEdges((es) => addEdge({ ...c, id: `e-${c.source}-${c.target}`, type: "flow" }, es) as FlowEdge[]),
    [setEdges],
  );

  const problemFor = useCallback((source: string, target: string) => {
    const sim = toSimGraph(live2.current.nodes, live2.current.edges);
    const a = sim.nodes.find((n) => n.id === source);
    const b = sim.nodes.find((n) => n.id === target);
    return a && b ? connectionProblem(a, b, sim.edges) : "Connect two components.";
  }, []);

  const isValidConnection: IsValidConnection<FlowEdge> = useCallback(
    (c) => problemFor(c.source, c.target) === null,
    [problemFor],
  );

  // A refused connection says why, instead of silently snapping back.
  const onConnectEnd: OnConnectEnd = useCallback(
    (e, state) => {
      if (state.isValid === true || !state.fromNode || !state.fromHandle) return;
      // Some components have no input handle (Client Traffic), so look for the node under the pointer too.
      const pt = "changedTouches" in e ? e.changedTouches[0] : e;
      const under = document.elementFromPoint(pt.clientX, pt.clientY)?.closest<HTMLElement>(".react-flow__node")?.dataset.id;
      const other = state.toNode?.id ?? under;
      if (!other || other === state.fromNode.id) return;
      const [s, t] = state.fromHandle.type === "source" ? [state.fromNode.id, other] : [other, state.fromNode.id];
      const problem = problemFor(s, t);
      if (problem) setToast({ text: problem, tone: "error" });
    },
    [problemFor],
  );

  const tidy = useCallback(() => {
    const { nodes: ns, edges: es } = live2.current;
    const before = Object.fromEntries(ns.map((n) => [n.id, n.position]));
    const pos = tidyLayout(toSimGraph(ns, es));
    setNodes((list) => list.map((n) => (pos[n.id] ? { ...n, position: pos[n.id] } : n)));
    fitSoon(400);
    setToast({
      text: "Laid out left to right, following the requests.",
      action: { label: "Undo", run: () => setNodes((list) => list.map((n) => (before[n.id] ? { ...n, position: before[n.id] } : n))) },
    });
  }, [setNodes, fitSoon]);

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

  // ---- Chaos: live faults, game days, blast radius -------------------------------
  const clients = nodes.filter((n) => n.data.kind === "client");
  const flashSale = clients.length > 0 && clients.every((n) => n.data.spike);
  const retrying = clients.length > 0 && clients.every((n) => n.data.faults?.retryStorm);
  const mapNodes = (pred: (n: ArchNode) => boolean, f: (d: ArchData) => Partial<ArchData>) =>
    setNodes((ns) => ns.map((n) => (pred(n) ? { ...n, data: { ...n.data, ...f(n.data) } } : n)));
  const toggleFlashSale = () => mapNodes((n) => n.data.kind === "client", () => ({ spike: !flashSale }));
  const toggleRetries = (on: boolean) =>
    mapNodes(
      (n) => n.data.kind === "client",
      (d) => {
        const { retryStorm: _drop, ...rest } = d.faults ?? {};
        void _drop;
        const faults = on ? { ...rest, retryStorm: 3 } : rest;
        return { faults: Object.keys(faults).length ? faults : undefined };
      },
    );
  const setChaos = useCallback((c: GlobalChaos | undefined) => {
    const clean = c && Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined));
    setExtras((x) => ({ ...x, chaos: clean && Object.keys(clean).length ? (clean as GlobalChaos) : undefined }));
  }, []);
  const setSlo = useCallback((slo: Slo) => setExtras((x) => ({ ...x, slo })), []);
  const clearNodeChaos = useCallback(
    (id: string) => setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, down: false, spike: false, faults: undefined } } : n))),
    [setNodes],
  );
  const setEdgeFaults = useCallback(
    (id: string, faults: EdgeFaults | undefined) => setEdges((es) => es.map((e) => (e.id === id ? { ...e, data: { ...e.data, faults } } : e))),
    [setEdges],
  );
  const restoreAll = () => {
    setNodes((ns) => ns.map((n) => (n.data.down || n.data.spike || n.data.faults ? { ...n, data: { ...n.data, down: false, spike: false, faults: undefined } } : n)));
    setEdges((es) => es.map((e) => (e.data?.faults ? { ...e, data: { ...e.data, faults: undefined } } : e)));
    setChaos(undefined);
  };
  const loseZone = () => {
    setNodes((ns) =>
      ns.map((n) => {
        const hit = zoneImpact({ id: n.id, kind: n.data.kind, label: n.data.label, config: n.data.config } as never, 0);
        if (hit.down) return { ...n, data: { ...n.data, down: true } };
        if (hit.faults) return { ...n, data: { ...n.data, faults: mergeNodeFaults(n.data.faults, hit.faults) } };
        return n;
      }),
    );
    setToast({ text: "Zone lost: single-zone parts are offline, spread pools lost a third. Multi-AZ databases are failing over (about 60 s)." });
  };
  const flushCaches = () => {
    const can = (n: ArchNode) => faultsFor(n.data.kind).some((f) => f.key === "hitRateLoss");
    if (!nodes.some(can)) {
      setToast({ text: "This design has no cache or CDN to flush.", tone: "error" });
      return;
    }
    mapNodes(can, (d) => ({ faults: { ...d.faults, hitRateLoss: 1 } }));
  };
  const selectedEdge = edges.find((e) => e.selected) ?? null;
  const active: ActiveFault[] = useMemo(
    () => activeFaults(graph, labelOf, clearNodeChaos, (id) => setEdgeFaults(id, undefined), setChaos),
    [graph, labelOf, clearNodeChaos, setEdgeFaults, setChaos],
  );
  const selectFault = (f: ActiveFault) => {
    if (f.nodeId) focusNodes([f.nodeId]);
    else if (f.edgeId) setEdges((es) => es.map((e) => ({ ...e, selected: e.id === f.edgeId })));
    if (f.nodeId || f.edgeId) panels.setRight(true);
  };

  // Game days run on a clean copy of the design in a worker; the canvas replays the result.
  const runner = useChaosRunner();
  const scenarios = useMemo(() => scenariosFor(graph), [graph]);
  const [lastScenario, setLastScenario] = useState<Scenario | null>(null);
  const [replayIndex, setReplayIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const runGameDay = (s: Scenario) => {
    setLastScenario(s);
    setPlaying(false);
    runner.startScenario(graph, s);
    if (panels.narrow) panels.setLeft(null); // the overlay would cover the replay
  };
  const run = runner.run;
  useEffect(() => {
    if (!run) return;
    setReplayIndex(0);
    setPlaying(!reducedMotion);
    // Fit the design into the space above the dock so the replay is visible.
    const t = window.setTimeout(() => {
      const dock = document.querySelector(".dockwrap")?.getBoundingClientRect().height ?? 0;
      const el = wrapper.current;
      const ns = getNodes();
      if (!el || ns.length === 0) return;
      // Fit into the canvas area above the dock. (fitView is queued until the next node
      // change in React Flow 13, so the viewport is computed and set directly.)
      const vp = getViewportForBounds(getNodesBounds(ns), el.clientWidth, Math.max(140, el.clientHeight - dock - 24), 0.2, 1.1, "8%");
      fittedRef.current = false;
      setViewport(vp, { duration: 300 });
    }, 60);
    return () => window.clearTimeout(t);
    // Only when a new run arrives: re-renders during the replay must not cancel the fit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);
  useEffect(() => {
    if (!playing || !run) return;
    // A whole run replays in about twelve seconds.
    const step = Math.max(40, 12000 / run.ticks.length);
    const t = window.setInterval(
      () =>
        setReplayIndex((i) => {
          if (i >= run.ticks.length - 1) {
            setPlaying(false);
            return i;
          }
          return i + 1;
        }),
      step,
    );
    return () => window.clearInterval(t);
  }, [playing, run]);
  const closeRun = () => {
    setPlaying(false);
    runner.setRun(null);
    fitSoon(300);
  };
  const replayTick = run ? run.ticks[Math.min(replayIndex, run.ticks.length - 1)] : null;
  const blastKey = useMemo(() => JSON.stringify([key, graph.slo ?? null]), [key, graph.slo]);

  const applyOps = useCallback(
    (ops: PatchOp[]) => {
      const next = applyPatch(toSimGraph(nodes, edges, extras), ops);
      const rf = fromSimGraph(next);
      const touched = new Set(ops.flatMap((o) => (o.op === "add" ? [o.node.id] : o.op === "update" ? [o.id] : [])));
      setNodes(rf.nodes.map((n) => ({ ...n, selected: false, className: touched.has(n.id) ? "just-fixed" : undefined })));
      setEdges(rf.edges);
    },
    [nodes, edges, extras, setNodes, setEdges],
  );

  const focusNodes = useCallback(
    (ids: string[]) => {
      setNodes((ns) => ns.map((n) => ({ ...n, selected: ids.includes(n.id) })));
      fittedRef.current = false;
      window.setTimeout(() => fitView({ nodes: ids.map((id) => ({ id })), padding: "30%", duration: 400, maxZoom: 1.2 }), 30);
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
  // While replaying, the components a fault is hitting at that moment are outlined.
  const replayTargets = useMemo(() => {
    if (!run || !replayTick) return null;
    const ids = run.scenario.events
      .filter((e) => replayTick.active.includes(e.id))
      .flatMap((e) => ("nodeId" in e.action ? [e.action.nodeId] : []));
    return new Set(ids);
  }, [run, replayTick]);
  const ctx = useMemo(
    () => ({
      result: replayTick?.result ?? result,
      reducedMotion,
      particleScale,
      highlight: replayTargets && highlight.size === 0 ? replayTargets : highlight,
    }),
    [result, replayTick, replayTargets, reducedMotion, particleScale, highlight],
  );

  // Headroom, load curve, steady-state review and fix previews: computed in a worker.
  const { analysis, stale } = useAnalysis(graph);
  const insightNow = useMemo(
    () => describeInsight(graph, result, analysis?.headroom ?? null, analysis?.audit ?? null, analysis?.previews ?? {}),
    [graph, result, analysis],
  );
  // A fix computed for an earlier version of the design is re-checked before it is applied.
  const applyFix = useCallback(
    (ops: PatchOp[]) => {
      const valid = validateOps(graph, ops);
      if (valid) applyOps(valid);
      else setToast({ text: "The design changed since that suggestion. It will update in a moment.", tone: "error" });
      setHighlight(new Set());
    },
    [graph, applyOps],
  );

  // When panels open or close (or the window resizes) the canvas changes size. If the view
  // is still the app's own fit, refit; once the user has panned or zoomed, keep their centre.
  useEffect(() => {
    const el = wrapper.current;
    if (!el) return;
    let last = { w: el.clientWidth, h: el.clientHeight };
    let timer = 0;
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w === last.w && h === last.h) return;
        if (fittedRef.current) fitSoon(200);
        else {
          const vp = getViewport();
          setViewport({ x: vp.x + (w - last.w) / 2, y: vp.y + (h - last.h) / 2, zoom: vp.zoom });
        }
        last = { w, h };
      }, 60);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      window.clearTimeout(timer);
    };
  }, [getViewport, setViewport, fitSoon]);

  // [ and ] toggle the side panels (not while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "Escape" && panels.narrow && (panels.left || panels.right)) {
        panels.setLeft(null);
        panels.setRight(false);
        return;
      }
      if (e.key === "[") toggleLeft();
      else if (e.key === "]") panels.setRight(!panels.right);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleLeft, panels]);

  return (
    <SimContext.Provider value={ctx}>
      <div
        className={`app-shell ${panels.left ? "has-left" : ""} ${panels.right ? "has-right" : ""} ${panels.narrow ? "is-narrow" : ""}`}
      >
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
            <button
              type="button"
              className="btn btn--ghost btn--icon"
              aria-pressed={panels.right}
              aria-label={panels.right ? "Hide details panel" : "Show details panel"}
              title="Details panel ( ] )"
              onClick={() => panels.setRight(!panels.right)}
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M15 4v16" />
              </svg>
            </button>
            {active.length > 0 && (
              <button type="button" className="btn btn--ghost" onClick={restoreAll} title="Undo every fault, spike and outage">
                Restore all
              </button>
            )}
            <button type="button" className="btn btn--primary" onClick={() => setReviewOpen(true)} disabled={nodes.length === 0}>
              Review
            </button>
            <button
              type="button"
              className={`btn btn--warn ${active.length ? "has-count" : ""}`}
              aria-pressed={panels.left === "chaos"}
              disabled={nodes.length === 0}
              onClick={() => toggleLeft("chaos")}
            >
              Chaos
              {active.length > 0 && <span className="btn__count" aria-label={`${active.length} active`}>{active.length}</span>}
            </button>
          </div>
        </header>

        <nav className="rail" aria-label="Panels">
          <button
            type="button"
            className="rail__btn"
            aria-pressed={panels.left === "designs"}
            title="Designs ( [ )"
            onClick={() => toggleLeft("designs")}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <rect x="4" y="3" width="13" height="16" rx="1.5" />
              <path d="M8 7h5M8 10.5h5M8 14h3M20 7v14H8" />
            </svg>
            <span>Designs</span>
          </button>
          <button
            type="button"
            className="rail__btn"
            aria-pressed={panels.left === "components"}
            title="Components ( [ )"
            onClick={() => toggleLeft("components")}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
              <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
              <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
              <path d="M17.25 14v6.5M14 17.25h6.5" />
            </svg>
            <span>Add</span>
          </button>
          <button
            type="button"
            className="rail__btn"
            aria-pressed={panels.left === "chaos"}
            title="Chaos lab ( [ )"
            onClick={() => toggleLeft("chaos")}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <path d="M13 2L5 13h6l-1 9 8-11h-6z" />
            </svg>
            <span>Chaos</span>
            {active.length > 0 && <span className="rail__dot" aria-hidden="true" />}
          </button>
        </nav>

        {panels.left && (
          <aside className="panel leftpanel" aria-label={panels.left === "designs" ? "Designs" : panels.left === "chaos" ? "Chaos lab" : "Components"}>
            {panels.left === "chaos" ? (
              <ChaosPanel
                graph={graph}
                label={labelOf}
                active={active}
                flashSale={flashSale}
                retrying={retrying}
                hasClients={clients.length > 0}
                onChaos={setChaos}
                onFlashSale={toggleFlashSale}
                onRetries={toggleRetries}
                onZone={loseZone}
                onFlushCaches={flushCaches}
                onRestoreAll={restoreAll}
                onSelect={selectFault}
                onHighlight={highlightIds}
                onSlo={setSlo}
                scenarios={scenarios}
                onRun={runGameDay}
                runningScenario={runner.busy.scenario}
                blast={runner.blast?.report ?? null}
                blastStale={Boolean(runner.blast && runner.blast.forKey !== blastKey)}
                blastBusy={runner.busy.blast}
                onBlast={() => runner.startBlast(graph, blastKey)}
                onSelectNode={(id) => {
                  focusNodes([id]);
                  panels.setRight(true);
                }}
              />
            ) : panels.left === "designs" ? (
              <DesignsPanel
                current={current}
                designs={designs}
                hydrated={hydrated}
                onOpenPreset={(id) => {
                  openPreset(id);
                  if (panels.narrow) panels.setLeft(null);
                }}
                onOpenSaved={(id) => {
                  openSaved(id);
                  if (panels.narrow) panels.setLeft(null);
                }}
                onNew={newDesign}
                onDuplicate={duplicateDesign}
                onDelete={deleteDesign}
              />
            ) : (
              <Palette
                onAdd={(k) => {
                  addNode(k);
                  if (panels.narrow) panels.setLeft(null);
                }}
              />
            )}
          </aside>
        )}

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
            onConnectEnd={onConnectEnd}
            onNodeDoubleClick={() => panels.setRight(true)}
            onMoveStart={(e) => {
              if (e) fittedRef.current = false; // a user pan or zoom, not a programmatic fit
            }}
            defaultEdgeOptions={{ type: "flow" }}
            forceColorMode="dark"
            fitView
            fitViewOptions={{ padding: "8%" }}
            minZoom={0.2}
            proOptions={{ hideAttribution: true }}
            deleteKeyCode={["Backspace", "Delete"]}
            onlyRenderVisibleElements={nodes.length > 40}
          >
            <Background id="minor" variant={BackgroundVariant.Lines} gap={24} color="var(--grid-minor)" />
            <Background id="major" variant={BackgroundVariant.Lines} gap={120} color="var(--grid-major)" />
            <Controls showInteractive={false}>
              <ControlButton onClick={tidy} title="Tidy layout" aria-label="Tidy layout">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <rect x="3" y="4" width="5" height="5" rx="1" />
                  <rect x="16" y="4" width="5" height="5" rx="1" />
                  <rect x="16" y="15" width="5" height="5" rx="1" />
                  <path d="M8 6.5h8M12 6.5v11h4" />
                </svg>
              </ControlButton>
              {nodes.length >= MINIMAP_FROM && !panels.narrow && (
                <ControlButton
                  onClick={() => setShowMap((v) => !v)}
                  title={showMap ? "Hide overview map" : "Show overview map"}
                  aria-label={showMap ? "Hide overview map" : "Show overview map"}
                  aria-pressed={showMap}
                >
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z" />
                    <path d="M9 4v14M15 6v14" />
                  </svg>
                </ControlButton>
              )}
            </Controls>
            {showMap && nodes.length >= MINIMAP_FROM && !panels.narrow && (
              <MiniMap
                style={{ width: 168, height: 112 }}
                pannable
                zoomable
                nodeColor={(n) => STATUS_COLOR[result.nodes[n.id]?.status ?? "idle"]}
                maskColor="rgba(8, 20, 40, 0.72)"
              />
            )}
          </ReactFlow>
          {toast && (
            <div className={`toast ${toast.tone === "error" ? "toast--error" : ""}`} role="status">
              <p>{toast.text}</p>
              {toast.action && (
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  onClick={() => {
                    toast.action!.run();
                    setToast(null);
                  }}
                >
                  {toast.action.label}
                </button>
              )}
            </div>
          )}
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

        {panels.right && (
        <aside className="panel sidepanel" aria-label="Details">
          {selected ? (
            <Inspector node={selected} metrics={result.nodes[selected.id]} onChange={updateNode} onDelete={deleteNode}>
              <NodeFaultControls node={selected} onChange={updateNode} />
            </Inspector>
          ) : selectedEdge ? (
            <EdgeInspector
              from={labelOf(selectedEdge.source)}
              to={labelOf(selectedEdge.target)}
              metrics={result.edges[selectedEdge.id]}
              faults={selectedEdge.data?.faults}
              onFaults={(f) => setEdgeFaults(selectedEdge.id, f)}
              onDelete={() => setEdges((es) => es.filter((e) => e.id !== selectedEdge.id))}
            />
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
              {analysis && analysis.curve.length > 0 && result.summary.offeredRps > 0 && (
                <LoadCurve curve={analysis.curve} breaksAt={analysis.headroom.breaksAt} stale={stale} />
              )}
              <p className="overview__tip">
                Select a component to tune it. Edges show live traffic: green under 50 ms, amber up to 250 ms, red when slow or
                dropping requests.
              </p>
              {simSeconds > 0 && <p className="overview__clock">Simulated time: {Math.round(simSeconds)} s</p>}
              <EndpointTable clients={clients} result={result} onSelect={selectNode} />
              <CostBreakdown cost={result.cost} />
            </div>
          )}
        </aside>
        )}

        <AnalyzeDrawer
          open={reviewOpen}
          onClose={() => setReviewOpen(false)}
          graph={graph}
          graphKey={key}
          audit={audit}
          previews={analysis?.previews ?? {}}
          onApply={applyOps}
          onFocus={focusNodes}
          onHighlight={highlightIds}
        />

        {(run || runner.busy.scenario) && (
          <div className="dockwrap">
            {run && !runner.busy.scenario ? (
              <GameDayDock
                run={run}
                index={Math.min(replayIndex, run.ticks.length - 1)}
                playing={playing}
                onIndex={setReplayIndex}
                onPlay={(on) => {
                  if (on && replayIndex >= run.ticks.length - 1) setReplayIndex(0);
                  setPlaying(on);
                }}
                onClose={closeRun}
                onRerun={() => lastScenario && runGameDay(scenariosFor(graph).find((x) => x.template.id === lastScenario.id && !("unavailable" in x.built))?.built as Scenario ?? lastScenario)}
              />
            ) : (
              <p className="dock dock--busy" role="status">
                Running {lastScenario?.name ?? "the game day"}…
              </p>
            )}
          </div>
        )}
        {runner.error && (
          <p className="dock dock--busy" role="alert">
            The run failed: {runner.error}
          </p>
        )}

        <InsightBar
          result={result}
          insight={insightNow}
          room={analysis?.headroom ?? null}
          stale={stale}
          labelOf={labelOf}
          onApply={applyFix}
          onShow={focusNodes}
          onHighlight={highlightIds}
        />
      </div>
    </SimContext.Provider>
  );
}
