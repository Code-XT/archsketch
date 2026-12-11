// Command api serves the ArchSketch rooms + validation API.
//
// Environment:
//
//	PORT             listen port (default 8080)
//	DATABASE_PATH    SQLite file (default ./data/archsketch.db); "memory" for an in-process store
//	ALLOWED_ORIGINS  comma-separated CORS origins (default http://localhost:3000)
//	WRITES_PER_MIN   POST requests per client IP per minute (default 30)
//	TRUST_PROXY      "true" to take the client IP from X-Forwarded-For
//	MAX_ROOMS        maximum number of stored rooms (default 100000)
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Code-XT/archsketch/backend/internal/server"
	"github.com/Code-XT/archsketch/backend/internal/store"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))

	var st store.Store
	dbPath := env("DATABASE_PATH", "./data/archsketch.db")
	if dbPath == "memory" {
		st = store.NewMemory()
	} else {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
			log.Error("create data dir", "err", err)
			os.Exit(1)
		}
		s, err := store.OpenSQLite(dbPath)
		if err != nil {
			log.Error("open database", "err", err)
			os.Exit(1)
		}
		st = s
	}
	defer st.Close()

	writes, _ := strconv.Atoi(env("WRITES_PER_MIN", "30"))
	maxRooms, _ := strconv.Atoi(env("MAX_ROOMS", "100000"))
	srv := server.New(st, server.Config{
		AllowedOrigins:  strings.Split(env("ALLOWED_ORIGINS", "http://localhost:3000"), ","),
		WritesPerMinute: writes,
		TrustProxy:      env("TRUST_PROXY", "false") == "true",
		MaxRooms:        maxRooms,
	}, log)

	httpServer := &http.Server{
		Addr:              ":" + env("PORT", "8080"),
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		log.Info("listening", "addr", httpServer.Addr)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("serve", "err", err)
			stop()
		}
	}()
	<-ctx.Done()
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdown)
}
