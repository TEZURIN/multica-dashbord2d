package ghsnapshot

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParsePatch(t *testing.T) {
	cases := []struct {
		name       string
		patch      string
		added, cut int
		want       []Edit
		whole      bool
	}{
		{"replaces a line", "@@ -3,3 +3,3 @@ func a\n x\n-old\n+new\n y", 1, 1, []Edit{{3, 4}}, true},
		{"adds after a line", "@@ -4,0 +5,2 @@\n+a\n+b", 2, 0, []Edit{{4, 4}}, true},
		{"new file", "@@ -0,0 +1 @@\n+a\n\\ No newline at end of file", 1, 0, []Edit{{0, 0}}, true},
		{"one old line", "@@ -7 +7 @@\n-a\n+b", 1, 1, []Edit{{6, 7}}, true},
		{"two places in one hunk", "@@ -1,4 +1,3 @@\n-a\n b\n c\n-d\n+e", 1, 2, []Edit{{0, 1}, {3, 4}}, true},
		{"two hunks", "@@ -1,2 +1,2 @@\n-a\n+b\n c\n@@ -20,1 +20,2 @@\n x\n+y", 2, 1, []Edit{{0, 1}, {20, 20}}, true},
		{"a removed line that starts with dashes", "@@ -2,1 +1,0 @@\n--- a", 0, 1, []Edit{{1, 2}}, true},
		{"cut off", "@@ -3,3 +3,3 @@\n x\n-old", 1, 1, []Edit{{3, 4}}, false},
		{"not a patch", "@@ what", 1, 0, nil, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			edits, whole := parsePatch(c.patch, c.added, c.cut)
			if whole != c.whole || (whole && !reflect.DeepEqual(edits, c.want)) {
				t.Fatalf("got %v %v, want %v %v", edits, whole, c.want, c.whole)
			}
		})
	}
}

func TestEditTouches(t *testing.T) {
	line4 := Edit{3, 4}
	for other, want := range map[Edit]bool{
		{3, 4}: true,  // the same line
		{4, 5}: true,  // the next line: nothing unchanged in between
		{4, 4}: true,  // added right after it
		{5, 6}: false, // line 5 stays between them
		{0, 2}: false,
	} {
		if line4.Touches(other) != want || other.Touches(line4) != want {
			t.Errorf("line 4 and %v: want %v", other, want)
		}
	}
}

func changesManager(t *testing.T, handle func(w http.ResponseWriter, path string)) *Manager {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/access_tokens") {
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"token":"t","expires_at":"2099-01-01T00:00:00Z"}`))
			return
		}
		handle(w, r.URL.Path)
	}))
	t.Cleanup(srv.Close)
	return NewManager(newTestClient(t, srv.URL), nil, nil, nil)
}

func TestChangesWithoutContentsAccessNameTheFilesOnly(t *testing.T) {
	m := changesManager(t, func(w http.ResponseWriter, path string) {
		if strings.Contains(path, "/compare/") {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"message":"Resource not accessible by integration"}`))
			return
		}
		_, _ = w.Write([]byte(`[{"filename":"b.go","previous_filename":"a.go","status":"renamed"},{"filename":"logo.png","status":"modified"}]`))
	})
	got, err := m.Changes(t.Context(), 1, "acme", "app", "main", 7, "head")
	if err != nil {
		t.Fatal(err)
	}
	want := &PRChanges{Files: []ChangedFile{{Path: "a.go", LinesKnown: true}, {Path: "logo.png"}}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestChangesAreReadOnceAndFailuresNotAtOnceAgain(t *testing.T) {
	var asked atomic.Int32
	var broken atomic.Bool
	broken.Store(true)
	m := changesManager(t, func(w http.ResponseWriter, path string) {
		asked.Add(1)
		if broken.Load() {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"merge_base_commit":{"sha":"base"},"files":[]}`))
	})
	now := time.Now()
	m.now = func() time.Time { return now }
	read := func() error {
		_, err := m.Changes(t.Context(), 1, "acme", "app", "main", 7, "head")
		return err
	}
	if read() == nil || read() == nil || asked.Load() != 2 {
		t.Fatalf("asked %d times", asked.Load())
	}
	broken.Store(false)
	now = now.Add(failedReadPause + time.Second)
	if err := read(); err != nil {
		t.Fatal(err)
	}
	if err := read(); err != nil || asked.Load() != 3 {
		t.Fatalf("err %v, asked %d times", err, asked.Load())
	}
}
