package repocache

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCreateRunCheckoutSharesNoFilesWithTheCache(t *testing.T) {
	t.Parallel()
	source := createTestRepo(t)
	cache := New(t.TempDir(), testLogger())
	if err := cache.Sync("ws-1", []RepoInfo{{URL: source}}); err != nil {
		t.Fatal(err)
	}
	bare := cache.Lookup("ws-1", source)
	commit := gitRefCommit(t, bare, getRemoteDefaultBranch(bare))
	dest := filepath.Join(t.TempDir(), "code")
	if err := cache.CreateRunCheckout(t.Context(), "ws-1", source, commit, dest); err != nil {
		t.Fatal(err)
	}
	if got := gitHead(t, dest); got != commit {
		t.Fatalf("HEAD is %s, want %s", got, commit)
	}
	objects := filepath.Join(dest, ".git", "objects")
	files := 0
	err := filepath.WalkDir(objects, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		files++
		own, err := os.Stat(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(objects, path)
		if cached, err := os.Stat(filepath.Join(bare, "objects", rel)); err == nil && os.SameFile(own, cached) {
			t.Errorf("%s is the cache's own file", rel)
		}
		return nil
	})
	if err != nil || files == 0 {
		t.Fatalf("looked at %d objects: %v", files, err)
	}

	missing := strings.Repeat("1", 40)
	if err := cache.CreateRunCheckout(t.Context(), "ws-1", source, missing, dest+"-2"); !errors.Is(err, ErrCommitMissing) {
		t.Fatalf("a commit that is not there: %v", err)
	}
}
