package server

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Code-XT/archsketch/backend/internal/store"
)

const doc = `{"graph":{"nodes":[
 {"id":"c","kind":"client","label":"Users","config":{"rps":100}},
 {"id":"a","kind":"app","label":"API","config":{"instances":2,"tier":"medium"},"position":{"x":10,"y":20}}],
 "edges":[{"id":"e-c-a","source":"c","target":"a"}]},"extra":"ignored"}`

func newTestServer(t *testing.T, cfg Config) *httptest.Server {
	t.Helper()
	srv := New(store.NewMemory(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts
}

func post(t *testing.T, url, body string, headers ...string) *http.Response {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestRoomRoundTrip(t *testing.T) {
	ts := newTestServer(t, Config{})
	res := post(t, ts.URL+"/api/rooms", doc)
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("create: %d", res.StatusCode)
	}
	var created struct{ ID string }
	json.NewDecoder(res.Body).Decode(&created)

	res, _ = http.Get(ts.URL + "/api/rooms/" + created.ID)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("get: %d", res.StatusCode)
	}
	var got struct {
		ID    string
		Graph struct {
			Nodes []struct {
				ID       string
				Position struct{ X, Y float64 }
			}
			Edges []struct{ Source, Target string }
		}
	}
	body, _ := io.ReadAll(res.Body)
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("bad json %s: %v", body, err)
	}
	if got.ID != created.ID || len(got.Graph.Nodes) != 2 || got.Graph.Nodes[1].Position.Y != 20 || len(got.Graph.Edges) != 1 {
		t.Fatalf("unexpected room %s", body)
	}
	if strings.Contains(string(body), "ignored") {
		t.Fatal("unknown fields must not be persisted")
	}
	if res.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("missing security headers")
	}
}

func TestRoomErrors(t *testing.T) {
	ts := newTestServer(t, Config{})
	cases := []struct {
		name, body string
		want       int
	}{
		{"not json", "nope", http.StatusBadRequest},
		{"missing graph", `{}`, http.StatusBadRequest},
		{"invalid graph", `{"graph":{"nodes":[{"id":"x","kind":"mainframe"}],"edges":[]}}`, http.StatusUnprocessableEntity},
		{"too large", `{"graph":{"nodes":[],"edges":[],"pad":"` + strings.Repeat("x", 300<<10) + `"}}`, http.StatusRequestEntityTooLarge},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if res := post(t, ts.URL+"/api/rooms", c.body); res.StatusCode != c.want {
				t.Fatalf("got %d want %d", res.StatusCode, c.want)
			}
		})
	}
	for _, id := range []string{"missing123", "..%2F..%2Fetc", "x"} {
		if res, _ := http.Get(ts.URL + "/api/rooms/" + id); res.StatusCode != http.StatusNotFound {
			t.Fatalf("%s: got %d", id, res.StatusCode)
		}
	}
}

func TestValidateEndpoint(t *testing.T) {
	ts := newTestServer(t, Config{})
	res := post(t, ts.URL+"/api/validate", `{"graph":{"nodes":[{"id":"a","kind":"app"}],"edges":[]}}`)
	var r struct {
		Valid  bool
		Issues []struct{ Code string }
	}
	json.NewDecoder(res.Body).Decode(&r)
	if res.StatusCode != 200 || !r.Valid || len(r.Issues) == 0 {
		t.Fatalf("unexpected %d %+v", res.StatusCode, r)
	}
}

func TestCORS(t *testing.T) {
	ts := newTestServer(t, Config{AllowedOrigins: []string{"https://archsketch.example"}})
	req, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/rooms", nil)
	req.Header.Set("Origin", "https://archsketch.example")
	res, _ := http.DefaultClient.Do(req)
	if res.StatusCode != http.StatusNoContent || res.Header.Get("Access-Control-Allow-Origin") != "https://archsketch.example" {
		t.Fatalf("preflight: %d %q", res.StatusCode, res.Header.Get("Access-Control-Allow-Origin"))
	}
	req.Header.Set("Origin", "https://evil.example")
	res, _ = http.DefaultClient.Do(req)
	if res.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("must not allow other origins")
	}
}

func TestRateLimit(t *testing.T) {
	ts := newTestServer(t, Config{WritesPerMinute: 3})
	for i := range 3 {
		if res := post(t, ts.URL+"/api/validate", doc); res.StatusCode != 200 {
			t.Fatalf("request %d: %d", i, res.StatusCode)
		}
	}
	if res := post(t, ts.URL+"/api/validate", doc); res.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("want 429, got %d", res.StatusCode)
	}
	// Reads are not limited.
	if res, _ := http.Get(ts.URL + "/healthz"); res.StatusCode != 200 {
		t.Fatal("healthz limited")
	}
}

func TestLimiterWindowAndForwardedFor(t *testing.T) {
	l := newLimiter(1, time.Minute)
	now := time.Unix(0, 0)
	l.now = func() time.Time { return now }
	if !l.allow("a") || l.allow("a") {
		t.Fatal("window not enforced")
	}
	now = now.Add(time.Minute)
	if !l.allow("a") {
		t.Fatal("window did not reset")
	}

	s := &Server{cfg: Config{TrustProxy: false}}
	r := httptest.NewRequest(http.MethodPost, "/", nil)
	r.RemoteAddr = "10.0.0.1:1234"
	r.Header.Set("X-Forwarded-For", "1.2.3.4")
	if s.clientIP(r) != "10.0.0.1" {
		t.Fatal("must ignore X-Forwarded-For unless trusted")
	}
	s.cfg.TrustProxy = true
	if s.clientIP(r) != "1.2.3.4" {
		t.Fatal("must use X-Forwarded-For when trusted")
	}
}

func TestRoomIsNormalisedAndQuotaEnforced(t *testing.T) {
	st := store.NewMemory()
	srv := New(st, Config{MaxRooms: 1}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	body := `{"graph":{"nodes":[{"id":"a","kind":"app","label":"` + strings.Repeat("L", 100) +
		`","config":{"instances":2,"blob":"` + strings.Repeat("x", 1000) + `"}}],"edges":[{"source":"a","target":"ghost"}]}}`
	res := post(t, ts.URL+"/api/rooms", body)
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("create: %d", res.StatusCode)
	}
	var created struct{ ID string }
	json.NewDecoder(res.Body).Decode(&created)
	stored, _ := st.Load(t.Context(), created.ID)
	if strings.Contains(string(stored), "blob") || strings.Contains(string(stored), "ghost") || strings.Contains(string(stored), strings.Repeat("L", 41)) {
		t.Fatalf("stored document not normalised: %s", stored)
	}
	if res := post(t, ts.URL+"/api/rooms", doc); res.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("quota: want 507, got %d", res.StatusCode)
	}
}
