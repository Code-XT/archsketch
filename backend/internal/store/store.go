// Package store persists shared architecture rooms.
package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"time"

	_ "modernc.org/sqlite" // pure-Go SQLite driver (no cgo)
)

// ErrNotFound is returned when a room id does not exist.
var ErrNotFound = errors.New("room not found")

// Store saves and loads room documents (already-validated JSON).
type Store interface {
	Save(ctx context.Context, doc []byte) (string, error)
	Load(ctx context.Context, id string) ([]byte, error)
	Count(ctx context.Context) (int, error)
	Close() error
}

const idAlphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

// NewID returns a 10-character random room id (~58 bits of entropy) without ambiguous characters.
func NewID() (string, error) {
	const n = 10
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	out := make([]byte, n)
	for i, v := range b {
		out[i] = idAlphabet[int(v)%len(idAlphabet)]
	}
	return string(out), nil
}

// SQLite is a Store backed by a SQLite database file.
type SQLite struct{ db *sql.DB }

// OpenSQLite opens (and migrates) the database at path. Use ":memory:" for tests.
func OpenSQLite(path string) (*SQLite, error) {
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // SQLite has a single writer; serialise to avoid SQLITE_BUSY.
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS rooms (
		id         TEXT PRIMARY KEY,
		doc        TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`); err != nil {
		db.Close()
		return nil, err
	}
	return &SQLite{db: db}, nil
}

func (s *SQLite) Save(ctx context.Context, doc []byte) (string, error) {
	for range 5 {
		id, err := NewID()
		if err != nil {
			return "", err
		}
		res, err := s.db.ExecContext(ctx, `INSERT OR IGNORE INTO rooms (id, doc, created_at) VALUES (?, ?, ?)`, id, string(doc), time.Now().Unix())
		if err != nil {
			return "", err
		}
		if n, _ := res.RowsAffected(); n == 1 {
			return id, nil
		}
	}
	return "", errors.New("could not allocate a unique room id")
}

func (s *SQLite) Load(ctx context.Context, id string) ([]byte, error) {
	var doc string
	err := s.db.QueryRowContext(ctx, `SELECT doc FROM rooms WHERE id = ?`, id).Scan(&doc)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return []byte(doc), nil
}

func (s *SQLite) Count(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM rooms`).Scan(&n)
	return n, err
}

func (s *SQLite) Close() error { return s.db.Close() }

// Memory is an in-process Store for tests and ephemeral deployments.
type Memory struct {
	mu    sync.RWMutex
	rooms map[string][]byte
}

func NewMemory() *Memory { return &Memory{rooms: map[string][]byte{}} }

func (m *Memory) Save(_ context.Context, doc []byte) (string, error) {
	id, err := NewID()
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.rooms[id] = append([]byte(nil), doc...)
	return id, nil
}

func (m *Memory) Load(_ context.Context, id string) ([]byte, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	doc, ok := m.rooms[id]
	if !ok {
		return nil, ErrNotFound
	}
	return doc, nil
}

func (m *Memory) Count(_ context.Context) (int, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.rooms), nil
}

func (m *Memory) Close() error { return nil }
