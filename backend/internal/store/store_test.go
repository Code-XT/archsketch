package store

import (
	"context"
	"errors"
	"path/filepath"
	"regexp"
	"testing"
)

func exercise(t *testing.T, s Store) {
	t.Helper()
	ctx := context.Background()
	id, err := s.Save(ctx, []byte(`{"nodes":[],"edges":[]}`))
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^[A-Za-z0-9]{10}$`).MatchString(id) {
		t.Fatalf("unexpected id %q", id)
	}
	doc, err := s.Load(ctx, id)
	if err != nil || string(doc) != `{"nodes":[],"edges":[]}` {
		t.Fatalf("load: %v %q", err, doc)
	}
	if _, err := s.Load(ctx, "doesnotexist"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("want ErrNotFound, got %v", err)
	}
}

func TestMemory(t *testing.T) { exercise(t, NewMemory()) }

func TestSQLite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rooms.db")
	s, err := OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	exercise(t, s)
	id, _ := s.Save(context.Background(), []byte(`{"persist":true}`))
	s.Close()

	// Survives a reopen.
	s2, err := OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	doc, err := s2.Load(context.Background(), id)
	if err != nil || string(doc) != `{"persist":true}` {
		t.Fatalf("after reopen: %v %q", err, doc)
	}
}

func TestIDsAreUnique(t *testing.T) {
	seen := map[string]bool{}
	for range 5000 {
		id, err := NewID()
		if err != nil {
			t.Fatal(err)
		}
		if seen[id] {
			t.Fatalf("duplicate id %s", id)
		}
		seen[id] = true
	}
}
