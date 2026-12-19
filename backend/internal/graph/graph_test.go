package graph

import (
	"encoding/json"
	"fmt"
	"testing"
)

func parse(t *testing.T, s string) Graph {
	t.Helper()
	var g Graph
	if err := json.Unmarshal([]byte(s), &g); err != nil {
		t.Fatal(err)
	}
	return g
}

func codes(r Report) map[string]int {
	m := map[string]int{}
	for _, is := range r.Issues {
		m[is.Code]++
	}
	return m
}

const monolith = `{"nodes":[
 {"id":"clients","kind":"client","label":"Web","config":{"rps":5000,"readRatio":0.8}},
 {"id":"app","kind":"app","label":"Monolith","config":{"instances":1,"tier":"large"}},
 {"id":"db","kind":"db_primary","label":"Postgres","config":{"tier":"small"}}],
 "edges":[{"source":"clients","target":"app"},{"source":"app","target":"db"}]}`

func TestValidPreset(t *testing.T) {
	r := Validate(parse(t, monolith))
	if !r.Valid || len(r.Issues) != 0 {
		t.Fatalf("expected clean report, got %+v", r.Issues)
	}
	if r.Stats.Nodes != 3 || r.Stats.Edges != 2 || r.Stats.Clients != 1 || r.Stats.ByKind["app"] != 1 {
		t.Fatalf("bad stats %+v", r.Stats)
	}
}

func TestStructuralErrors(t *testing.T) {
	r := Validate(parse(t, `{"nodes":[
	 {"id":"a","kind":"app"},{"id":"a","kind":"app"},
	 {"id":"bad id","kind":"app"},{"id":"m","kind":"mainframe"},
	 {"id":"c","kind":"client"}],
	 "edges":[{"source":"a","target":"c"}]}`))
	if r.Valid {
		t.Fatal("expected invalid")
	}
	c := codes(r)
	for _, want := range []string{"duplicate_id", "bad_id", "unknown_kind", "edge_into_client"} {
		if c[want] == 0 {
			t.Errorf("missing %s in %v", want, c)
		}
	}
}

func TestTopologyWarnings(t *testing.T) {
	r := Validate(parse(t, `{"nodes":[
	 {"id":"c","kind":"client","config":{"rps":999999}},
	 {"id":"a","kind":"app"},{"id":"b","kind":"app"},{"id":"lonely","kind":"cache"}],
	 "edges":[{"source":"c","target":"a"},{"source":"a","target":"b"},{"source":"b","target":"a"},
	          {"source":"a","target":"a"},{"source":"a","target":"ghost"},{"source":"c","target":"a"}]}`))
	if !r.Valid {
		t.Fatalf("warnings must not invalidate: %+v", r.Issues)
	}
	c := codes(r)
	for _, want := range []string{"cycle", "self_loop", "dangling_edge", "orphan", "config_out_of_range"} {
		if c[want] != 1 {
			t.Errorf("want one %s, got %v", want, c)
		}
	}
	if r.Stats.Edges != 3 {
		t.Errorf("duplicate edge should be counted once, got %d", r.Stats.Edges)
	}
}

func TestLimitsAndBadConfig(t *testing.T) {
	g := Graph{}
	for i := 0; i <= MaxNodes; i++ {
		g.Nodes = append(g.Nodes, Node{ID: fmt.Sprintf("n%d", i), Kind: "app"})
	}
	if Validate(g).Valid {
		t.Fatal("expected node limit error")
	}
	r := Validate(parse(t, `{"nodes":[{"id":"c","kind":"client","config":{"rps":"lots"}}],"edges":[]}`))
	if r.Valid || codes(r)["bad_config"] != 1 {
		t.Fatalf("expected bad_config error, got %+v", r.Issues)
	}
}

func TestNoClient(t *testing.T) {
	r := Validate(parse(t, `{"nodes":[{"id":"a","kind":"app"}],"edges":[]}`))
	if codes(r)["no_client"] != 1 {
		t.Fatalf("expected no_client warning: %+v", r.Issues)
	}
}

func TestServicesAndStores(t *testing.T) {
	g := parse(t, `{"nodes":[
	 {"id":"c","kind":"client","config":{"rps":3000}},
	 {"id":"api","kind":"app","config":{"instances":4,"tier":"large","calls":"parallel"}},
	 {"id":"pay","kind":"external","config":{"latencyMs":180,"errorRate":0.01,"quotaRps":6000,"retries":2,"secret":"x"}},
	 {"id":"db","kind":"nosql","config":{"shards":8,"replication":3,"hotKeySkew":0.2}}],
	 "edges":[{"source":"c","target":"api"},{"source":"api","target":"pay"},{"source":"api","target":"db"}]}`)
	if r := Validate(g); !r.Valid || len(r.Issues) != 0 {
		t.Fatalf("expected clean report, got %+v", r.Issues)
	}
	n := Normalize(g)
	if _, ok := n.Nodes[2].Config["secret"]; ok {
		t.Fatal("unknown external config key was stored")
	}
	if string(n.Nodes[1].Config["calls"]) != `"parallel"` || string(n.Nodes[3].Config["shards"]) != "8" {
		t.Fatalf("known keys dropped: %+v", n.Nodes)
	}
	bad := parse(t, `{"nodes":[{"id":"c","kind":"client"},{"id":"x","kind":"external","config":{"retries":50}}],
	 "edges":[{"source":"c","target":"x"}]}`)
	if r := Validate(bad); codes(r)["config_out_of_range"] != 1 {
		t.Fatalf("expected retries out of range, got %+v", r.Issues)
	}
}

func TestRegionsRealtimeAndSearch(t *testing.T) {
	g := parse(t, `{"nodes":[
	 {"id":"c","kind":"client","config":{"rps":20000,"readRatio":0}},
	 {"id":"geo","kind":"geo","config":{"mode":"failover","crossRegionMs":80}},
	 {"id":"ws","kind":"realtime","config":{"instances":4,"tier":"large","msgIntervalSec":60,"fanout":30}},
	 {"id":"svc","kind":"app","config":{"instances":2,"autoscale":true,"maxInstances":30,"timeoutMs":1000,"circuitBreaker":true}},
	 {"id":"es","kind":"search","config":{"nodes":3,"shards":3,"replicas":1,"share":0.3}}],
	 "edges":[{"source":"c","target":"geo"},{"source":"geo","target":"ws"},{"source":"ws","target":"svc"},{"source":"svc","target":"es"}]}`)
	if r := Validate(g); !r.Valid || len(r.Issues) != 0 {
		t.Fatalf("expected clean report, got %+v", r.Issues)
	}
	n := Normalize(g)
	if string(n.Nodes[3].Config["circuitBreaker"]) != "true" || string(n.Nodes[2].Config["msgIntervalSec"]) != "60" {
		t.Fatalf("known keys dropped: %+v", n.Nodes)
	}
}

func TestChaosSettingsSurviveNormalize(t *testing.T) {
	g := parse(t, `{"nodes":[
	 {"id":"c","kind":"client","config":{"rps":1000},"faults":{"retryStorm":3}},
	 {"id":"a","kind":"app","faults":{"errorRate":0.2,"readOnly":true,"evil":"x","pauseMs":"slow"}}],
	 "edges":[{"source":"c","target":"a","faults":{"cut":true,"latencyMs":120,"bogus":1}}],
	 "chaos":{"trafficMultiplier":2,"scalingFrozen":true,"other":1},
	 "slo":{"availability":0.999,"p99Ms":300}}`)
	r := Validate(g)
	if !r.Valid || codes(r)["unknown_fault"] != 1 {
		t.Fatalf("expected one unknown_fault warning, got %+v", r.Issues)
	}
	n := Normalize(g)
	f := n.Nodes[1].Faults
	if string(f["errorRate"]) != "0.2" || string(f["readOnly"]) != "true" || f["evil"] != nil || f["pauseMs"] != nil {
		t.Fatalf("node faults: %v", f)
	}
	if e := n.Edges[0].Faults; string(e["cut"]) != "true" || string(e["latencyMs"]) != "120" || e["bogus"] != nil {
		t.Fatalf("edge faults: %v", e)
	}
	if string(n.Chaos["trafficMultiplier"]) != "2" || n.Chaos["other"] != nil || string(n.SLO["p99Ms"]) != "300" {
		t.Fatalf("chaos %v slo %v", n.Chaos, n.SLO)
	}
	if n.Nodes[0].Faults == nil || string(n.Nodes[0].Faults["retryStorm"]) != "3" {
		t.Fatalf("client faults dropped: %v", n.Nodes[0].Faults)
	}
}
