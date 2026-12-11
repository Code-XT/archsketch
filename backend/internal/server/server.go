// Package server exposes the ArchSketch HTTP API:
//
//	GET  /healthz          liveness
//	POST /api/validate     topology validation report for a graph
//	POST /api/rooms        persist a graph, returns {"id": "..."}
//	GET  /api/rooms/{id}   load a persisted graph
package server

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/Code-XT/archsketch/backend/internal/graph"
	"github.com/Code-XT/archsketch/backend/internal/store"
)

const maxBody = 256 << 10

var roomIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{6,32}$`)

// Config controls cross-origin access and write rate limiting.
type Config struct {
	// AllowedOrigins for CORS; "*" allows any origin (rooms carry no credentials).
	AllowedOrigins []string
	// WritesPerMinute per client IP for POST endpoints.
	WritesPerMinute int
	// TrustProxy uses the first X-Forwarded-For hop as the client IP (only behind a trusted proxy).
	TrustProxy bool
	// MaxRooms caps the number of stored rooms (disk-fill protection).
	MaxRooms int
}

type Server struct {
	store   store.Store
	cfg     Config
	limiter *limiter
	log     *slog.Logger
}

func New(st store.Store, cfg Config, log *slog.Logger) *Server {
	if cfg.WritesPerMinute <= 0 {
		cfg.WritesPerMinute = 30
	}
	if cfg.MaxRooms <= 0 {
		cfg.MaxRooms = 100_000
	}
	return &Server{store: st, cfg: cfg, limiter: newLimiter(cfg.WritesPerMinute, time.Minute), log: log}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("POST /api/validate", s.limited(s.handleValidate))
	mux.HandleFunc("POST /api/rooms", s.limited(s.handleCreateRoom))
	mux.HandleFunc("GET /api/rooms/{id}", s.handleGetRoom)
	return s.cors(securityHeaders(mux))
}

type graphBody struct {
	Graph *graph.Graph `json:"graph"`
}

func decodeGraph(w http.ResponseWriter, r *http.Request) (*graph.Graph, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	dec := json.NewDecoder(r.Body)
	var body graphBody
	if err := dec.Decode(&body); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeError(w, http.StatusRequestEntityTooLarge, "architecture document is larger than 256 KB")
		} else {
			writeError(w, http.StatusBadRequest, "body must be JSON of the form {\"graph\": {\"nodes\": [...], \"edges\": [...]}}")
		}
		return nil, false
	}
	if body.Graph == nil {
		writeError(w, http.StatusBadRequest, "missing \"graph\"")
		return nil, false
	}
	return body.Graph, true
}

func (s *Server) handleValidate(w http.ResponseWriter, r *http.Request) {
	g, ok := decodeGraph(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, graph.Validate(*g))
}

func (s *Server) handleCreateRoom(w http.ResponseWriter, r *http.Request) {
	g, ok := decodeGraph(w, r)
	if !ok {
		return
	}
	report := graph.Validate(*g)
	if !report.Valid {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{"error": "architecture failed validation", "issues": report.Issues})
		return
	}
	if n, err := s.store.Count(r.Context()); err != nil || n >= s.cfg.MaxRooms {
		if err != nil {
			s.log.Error("count rooms", "err", err)
		}
		writeError(w, http.StatusInsufficientStorage, "room storage is full; use a copy-link share instead")
		return
	}
	// Store the normalised, re-encoded document: unknown fields and config keys never reach disk.
	doc, err := json.Marshal(graph.Normalize(*g))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not encode document")
		return
	}
	id, err := s.store.Save(r.Context(), doc)
	if err != nil {
		s.log.Error("save room", "err", err)
		writeError(w, http.StatusInternalServerError, "could not save the room")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": id})
}

func (s *Server) handleGetRoom(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !roomIDRE.MatchString(id) {
		writeError(w, http.StatusNotFound, "room not found")
		return
	}
	doc, err := s.store.Load(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "room not found")
		return
	}
	if err != nil {
		s.log.Error("load room", "err", err)
		writeError(w, http.StatusInternalServerError, "could not load the room")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "public, max-age=300, immutable")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"id":"` + id + `","graph":`))
	_, _ = w.Write(doc)
	_, _ = w.Write([]byte(`}`))
}

// ---- middleware --------------------------------------------------------------

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			return strings.TrimSpace(strings.Split(xff, ",")[0])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) limited(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.limiter.allow(s.clientIP(r)) {
			w.Header().Set("Retry-After", "60")
			writeError(w, http.StatusTooManyRequests, "too many requests; try again in a minute")
			return
		}
		h(w, r)
	}
}

func (s *Server) cors(next http.Handler) http.Handler {
	allowAny := false
	allowed := map[string]bool{}
	for _, o := range s.cfg.AllowedOrigins {
		o = strings.TrimRight(strings.TrimSpace(o), "/")
		if o == "*" {
			allowAny = true
		} else if o != "" {
			allowed[o] = true
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && (allowAny || allowed[origin]) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			w.Header().Set("Access-Control-Max-Age", "600")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// ---- fixed-window rate limiter ----------------------------------------------

type limiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	hits   map[string]*bucket
	now    func() time.Time
}

type bucket struct {
	start time.Time
	count int
}

func newLimiter(limit int, window time.Duration) *limiter {
	return &limiter{limit: limit, window: window, hits: map[string]*bucket{}, now: time.Now}
}

func (l *limiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if len(l.hits) > 10000 {
		for k, b := range l.hits {
			if now.Sub(b.start) >= l.window {
				delete(l.hits, k)
			}
		}
	}
	b, ok := l.hits[key]
	if !ok || now.Sub(b.start) >= l.window {
		l.hits[key] = &bucket{start: now, count: 1}
		return true
	}
	b.count++
	return b.count <= l.limit
}
