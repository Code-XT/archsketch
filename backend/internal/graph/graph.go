// Package graph validates ArchSketch architecture documents server-side.
//
// It mirrors the frontend's schema rules (frontend/src/engine/schema.ts and
// catalog.ts) so rooms never persist documents the client would reject, and
// adds topology checks useful to API consumers (cycles, orphans, dangling edges).
package graph

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
)

const (
	MaxNodes    = 120
	MaxEdges    = 400
	MaxLabelLen = 40
)

var idRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Kinds lists the component kinds the simulator understands.
var Kinds = map[string]bool{
	"client": true, "cdn": true, "gateway": true, "lb": true, "app": true, "queue": true,
	"worker": true, "cache": true, "db_primary": true, "db_replica": true, "object_storage": true,
	"nosql": true, "external": true, "geo": true, "realtime": true, "search": true,
}

type numRange struct{ min, max float64 }

// numericRules bounds the numeric config fields; values outside are reported as issues.
var numericRules = map[string]map[string]numRange{
	"client":         {"rps": {0, 200000}, "readRatio": {0, 1}, "payloadKb": {0.1, 10240}},
	"cdn":            {"hitRate": {0, 0.99}},
	"gateway":        {"limitRps": {1, 1000000}},
	"app":            {"instances": {1, 200}, "maxInstances": {1, 200}, "timeoutMs": {0, 60000}},
	"queue":          {"brokers": {1, 30}, "retentionHours": {1, 720}},
	"worker":         {"instances": {1, 200}, "failureRate": {0, 0.5}, "maxInstances": {1, 200}},
	"cache":          {"hitRate": {0, 0.99}, "ttlSec": {1, 86400}, "replicas": {0, 5}},
	"db_primary":     {"storageGb": {10, 65536}},
	"object_storage": {"share": {0, 1}, "storedGb": {1, 10000000}},
	"nosql":          {"shards": {1, 256}, "replication": {1, 5}, "hotKeySkew": {0, 0.9}},
	"geo":            {"crossRegionMs": {0, 500}},
	"realtime":       {"instances": {1, 200}, "msgIntervalSec": {1, 3600}, "fanout": {1, 100000}},
	"search":         {"nodes": {1, 100}, "shards": {1, 200}, "replicas": {0, 5}, "share": {0, 1}},
	"external": {
		"latencyMs": {1, 10000}, "errorRate": {0, 0.5}, "quotaRps": {0, 1000000},
		"retries": {0, 5}, "pricePerMillion": {0, 100000},
	},
}

// Node is one component of the architecture.
type Node struct {
	ID       string                     `json:"id"`
	Kind     string                     `json:"kind"`
	Label    string                     `json:"label"`
	Config   map[string]json.RawMessage `json:"config,omitempty"`
	Down     bool                       `json:"down,omitempty"`
	Spike    bool                       `json:"spike,omitempty"`
	Faults   map[string]json.RawMessage `json:"faults,omitempty"`
	Position *struct {
		X float64 `json:"x"`
		Y float64 `json:"y"`
	} `json:"position,omitempty"`
}

// Edge is a directed traffic connection.
type Edge struct {
	ID     string                     `json:"id,omitempty"`
	Source string                     `json:"source"`
	Target string                     `json:"target"`
	Faults map[string]json.RawMessage `json:"faults,omitempty"`
}

// Graph is a full architecture document.
type Graph struct {
	Nodes []Node                     `json:"nodes"`
	Edges []Edge                     `json:"edges"`
	Chaos map[string]json.RawMessage `json:"chaos,omitempty"`
	SLO   map[string]json.RawMessage `json:"slo,omitempty"`
}

// Chaos settings the simulator understands, by where they live. The frontend
// clamps ranges and decides which faults apply to which kind when it loads a
// document; the server only keeps known keys holding a number or true.
var (
	nodeFaultKeys = map[string]bool{
		"capacityLoss": true, "slowdown": true, "errorRate": true, "pauseMs": true, "hitRateLoss": true,
		"replicaLag": true, "readOnly": true, "hotKey": true, "poisonRate": true, "quotaCut": true, "retryStorm": true,
	}
	edgeFaultKeys = map[string]bool{"cut": true, "latencyMs": true, "lossRate": true}
	chaosKeys     = map[string]bool{"trafficMultiplier": true, "scalingFrozen": true}
	sloKeys       = map[string]bool{"availability": true, "p99Ms": true}
)

// keepSettings returns the known keys whose values are a finite number or true.
func keepSettings(in map[string]json.RawMessage, known map[string]bool) (map[string]json.RawMessage, []string) {
	if len(in) == 0 {
		return nil, nil
	}
	out := map[string]json.RawMessage{}
	var dropped []string
	for k, raw := range in {
		if !known[k] || len(raw) > 32 {
			dropped = append(dropped, k)
			continue
		}
		var b bool
		var f float64
		if json.Unmarshal(raw, &b) == nil && b {
			out[k] = json.RawMessage("true")
		} else if json.Unmarshal(raw, &f) == nil {
			out[k] = raw
		} else {
			dropped = append(dropped, k)
		}
	}
	sort.Strings(dropped)
	if len(out) == 0 {
		return nil, dropped
	}
	return out, dropped
}

// Severity of a validation issue. Errors make a document unacceptable for storage.
type Severity string

const (
	Error   Severity = "error"
	Warning Severity = "warning"
)

// Issue is one validation finding.
type Issue struct {
	Severity Severity `json:"severity"`
	Code     string   `json:"code"`
	Message  string   `json:"message"`
	NodeIDs  []string `json:"nodeIds,omitempty"`
}

// Report is the result of Validate.
type Report struct {
	Valid  bool    `json:"valid"`
	Issues []Issue `json:"issues"`
	Stats  struct {
		Nodes   int            `json:"nodes"`
		Edges   int            `json:"edges"`
		ByKind  map[string]int `json:"byKind"`
		Clients int            `json:"clients"`
	} `json:"stats"`
}

// Validate checks structure, limits and topology. Valid is false if any issue is an Error.
func Validate(g Graph) Report {
	var r Report
	r.Stats.ByKind = map[string]int{}
	r.Issues = []Issue{}
	add := func(sev Severity, code, msg string, ids ...string) {
		r.Issues = append(r.Issues, Issue{Severity: sev, Code: code, Message: msg, NodeIDs: ids})
	}

	if len(g.Nodes) > MaxNodes {
		add(Error, "too_many_nodes", fmt.Sprintf("at most %d components are allowed", MaxNodes))
	}
	if len(g.Edges) > MaxEdges {
		add(Error, "too_many_edges", fmt.Sprintf("at most %d connections are allowed", MaxEdges))
	}

	kinds := map[string]string{}
	for _, n := range g.Nodes {
		switch {
		case !idRE.MatchString(n.ID):
			add(Error, "bad_id", fmt.Sprintf("component id %q must be 1-64 letters, digits, '-' or '_'", truncate(n.ID, 70)))
			continue
		case kinds[n.ID] != "":
			add(Error, "duplicate_id", fmt.Sprintf("component id %q is used twice", n.ID), n.ID)
			continue
		case !Kinds[n.Kind]:
			add(Error, "unknown_kind", fmt.Sprintf("component %q has unknown kind %q", n.ID, truncate(n.Kind, 40)), n.ID)
			continue
		}
		kinds[n.ID] = n.Kind
		r.Stats.ByKind[n.Kind]++
		if n.Kind == "client" {
			r.Stats.Clients++
		}
		if len([]rune(n.Label)) > MaxLabelLen {
			add(Warning, "long_label", fmt.Sprintf("label of %q is longer than %d characters and will be truncated", n.ID, MaxLabelLen), n.ID)
		}
		if _, dropped := keepSettings(n.Faults, nodeFaultKeys); len(dropped) > 0 {
			add(Warning, "unknown_fault", fmt.Sprintf("%s: unknown or invalid faults %v will be dropped", n.ID, dropped), n.ID)
		}
		for key, raw := range n.Config {
			rule, ok := numericRules[n.Kind][key]
			if !ok {
				continue
			}
			var v float64
			if err := json.Unmarshal(raw, &v); err != nil {
				add(Error, "bad_config", fmt.Sprintf("%s.%s must be a number", n.ID, key), n.ID)
				continue
			}
			if v < rule.min || v > rule.max {
				add(Warning, "config_out_of_range", fmt.Sprintf("%s.%s = %g is outside %g..%g and will be clamped", n.ID, key, v, rule.min, rule.max), n.ID)
			}
		}
	}
	r.Stats.Nodes = len(kinds)

	adj := map[string][]string{}
	indeg := map[string]int{}
	seen := map[string]bool{}
	for _, e := range g.Edges {
		switch {
		case kinds[e.Source] == "" || kinds[e.Target] == "":
			add(Warning, "dangling_edge", fmt.Sprintf("connection %s -> %s references a missing component and will be dropped", truncate(e.Source, 64), truncate(e.Target, 64)))
			continue
		case e.Source == e.Target:
			add(Warning, "self_loop", fmt.Sprintf("%s connects to itself; ignored", e.Source), e.Source)
			continue
		case kinds[e.Target] == "client":
			add(Error, "edge_into_client", fmt.Sprintf("%s -> %s: clients only generate traffic", e.Source, e.Target), e.Source, e.Target)
			continue
		}
		key := e.Source + "\x00" + e.Target
		if seen[key] {
			continue
		}
		seen[key] = true
		adj[e.Source] = append(adj[e.Source], e.Target)
		indeg[e.Target]++
		r.Stats.Edges++
	}

	if r.Stats.Clients == 0 && r.Stats.Nodes > 0 {
		add(Warning, "no_client", "no Client Traffic component: nothing will generate load")
	}
	ids := make([]string, 0, len(kinds))
	for id := range kinds {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if kinds[id] != "client" && indeg[id] == 0 {
			add(Warning, "orphan", fmt.Sprintf("%s receives no traffic", id), id)
		}
	}
	for _, cyc := range findCycles(ids, adj) {
		add(Warning, "cycle", fmt.Sprintf("connection %s -> %s closes a loop; the simulator ignores it", cyc[0], cyc[1]), cyc[0], cyc[1])
	}

	r.Valid = true
	for _, is := range r.Issues {
		if is.Severity == Error {
			r.Valid = false
			break
		}
	}
	return r
}

// findCycles returns back edges found by an iterative DFS in deterministic order.
func findCycles(ids []string, adj map[string][]string) [][2]string {
	const (
		white = iota
		grey
		black
	)
	color := map[string]int{}
	var back [][2]string
	type frame struct {
		id string
		i  int
	}
	for _, root := range ids {
		if color[root] != white {
			continue
		}
		stack := []frame{{root, 0}}
		color[root] = grey
		for len(stack) > 0 {
			top := &stack[len(stack)-1]
			if top.i >= len(adj[top.id]) {
				color[top.id] = black
				stack = stack[:len(stack)-1]
				continue
			}
			next := adj[top.id][top.i]
			top.i++
			switch color[next] {
			case grey:
				back = append(back, [2]string{top.id, next})
			case white:
				color[next] = grey
				stack = append(stack, frame{next, 0})
			}
		}
	}
	return back
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// configKeys lists every configurable field per kind (numeric, boolean and enum).
var configKeys = map[string][]string{
	"client":         {"rps", "readRatio", "payloadKb"},
	"cdn":            {"hitRate"},
	"gateway":        {"rateLimit", "limitRps"},
	"lb":             {"algorithm"},
	"app":            {"instances", "tier", "calls", "autoscale", "maxInstances", "timeoutMs", "circuitBreaker"},
	"queue":          {"brokers", "deadLetter", "retentionHours"},
	"worker":         {"instances", "tier", "failureRate", "autoscale", "maxInstances"},
	"cache":          {"hitRate", "ttlSec", "tier", "replicas"},
	"db_primary":     {"tier", "standby", "storageGb"},
	"db_replica":     {"tier"},
	"object_storage": {"share", "storedGb"},
	"nosql":          {"shards", "tier", "replication", "hotKeySkew"},
	"external":       {"latencyMs", "errorRate", "quotaRps", "retries", "pricePerMillion"},
	"geo":            {"mode", "crossRegionMs"},
	"realtime":       {"instances", "tier", "msgIntervalSec", "fanout"},
	"search":         {"nodes", "tier", "shards", "replicas", "share"},
}

// Normalize returns the document as it should be stored: unknown config keys
// dropped, labels truncated, and dangling, self-looping or duplicate edges
// removed. Call it only on documents that passed Validate.
func Normalize(g Graph) Graph {
	out := Graph{Nodes: make([]Node, 0, len(g.Nodes)), Edges: make([]Edge, 0, len(g.Edges))}
	out.Chaos, _ = keepSettings(g.Chaos, chaosKeys)
	out.SLO, _ = keepSettings(g.SLO, sloKeys)
	known := map[string]bool{}
	for _, n := range g.Nodes {
		cfg := map[string]json.RawMessage{}
		for _, k := range configKeys[n.Kind] {
			if v, ok := n.Config[k]; ok && len(v) <= 64 {
				cfg[k] = v
			}
		}
		n.Config = cfg
		n.Faults, _ = keepSettings(n.Faults, nodeFaultKeys)
		n.Label = truncateRunes(n.Label, MaxLabelLen)
		known[n.ID] = true
		out.Nodes = append(out.Nodes, n)
	}
	seen := map[string]bool{}
	for _, e := range g.Edges {
		key := e.Source + "\x00" + e.Target
		if !known[e.Source] || !known[e.Target] || e.Source == e.Target || seen[key] {
			continue
		}
		if !idRE.MatchString(e.ID) && len(e.ID) > 0 {
			e.ID = ""
		}
		e.Faults, _ = keepSettings(e.Faults, edgeFaultKeys)
		seen[key] = true
		out.Edges = append(out.Edges, e)
	}
	return out
}

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}
