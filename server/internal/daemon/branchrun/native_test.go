package branchrun

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/png"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// TestNativeSample is the native program the tests below build and open, not a
// test: a copy of this same binary.
func TestNativeSample(t *testing.T) {
	note := func(name, text string) {
		if err := os.WriteFile(name, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	at := slices.Index(os.Args, "sample-picture")
	switch {
	case at >= 0:
		note("picture.visible", fmt.Sprint(showSampleWindow()))
		if os.Args[at+1] == "none" {
			fmt.Println("sample: no graphics here")
			os.Exit(4)
		}
		var buf bytes.Buffer
		if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 1600, 900))); err != nil {
			t.Fatal(err)
		}
		note(os.Args[at+1], buf.String())
		os.Exit(0)
	case slices.Contains(os.Args, "sample-window"):
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		note("window.visible", fmt.Sprint(showSampleWindow()))
		note("window.addr", ln.Addr().String())
		for range 1200 {
			if os.Remove("close") == nil {
				os.Exit(0)
			}
			if os.Remove("crash") == nil {
				fmt.Println("sample: out of polygons")
				os.Exit(3)
			}
			time.Sleep(50 * time.Millisecond)
		}
	default:
		t.Skip("only runs as the sample program")
	}
}

const (
	nativeWindow  = `args = ["-test.run=TestNativeSample", "sample-window"]`
	nativePicture = `picture_args = ["-test.run=TestNativeSample", "sample-picture", "{picture}"]`
)

func nativeBuild() string {
	if runtime.GOOS == "windows" {
		return fmt.Sprintf(`copy /Y "%s" app.exe`, os.Args[0])
	}
	return fmt.Sprintf(`cp "%s" app`, os.Args[0])
}

func newNativeRun(t *testing.T, build string, lines ...string) *sampleRun {
	r := newSampleRun(t)
	config := "[native]\nbuild = '''" + build + "'''\nprogram = \"app\"\n" + strings.Join(lines, "\n")
	r.manager.Checkout = func(_ context.Context, _ Request, dest string) error {
		if err := os.MkdirAll(filepath.Join(dest, ".multica"), 0o700); err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dest, ".multica", "environments.toml"), []byte(config), 0o600)
	}
	return r
}

// agree prepares the run and says yes to what it shows.
func (r *sampleRun) agree() Plan {
	r.Helper()
	r.manager.Prepare(r.Context(), Request{RunID: r.id})
	plan := *r.wait(StatusReady).Plan
	if err := r.manager.Start(r.Context(), r.id, Commands{Start: "echo not this", ScriptsHash: plan.ScriptsHash}); err != nil {
		r.Fatal(err)
	}
	return plan
}

// running waits for a running state like the wanted one.
func (r *sampleRun) running(what string, like func(State) bool) State {
	r.Helper()
	for {
		if s := r.wait(StatusRunning); like(s) {
			return s
		}
		if r.Context().Err() != nil {
			r.Fatal(what)
		}
	}
}

func (r *sampleRun) exists(file string) bool {
	_, err := os.Stat(filepath.Join(r.code(), file))
	return err == nil
}

// until waits for a file of the sample to appear.
func (r *sampleRun) until(file string) {
	r.Helper()
	for range 600 {
		if r.exists(file) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	r.Fatalf("no %s", file)
}

func (r *sampleRun) tell(file string) {
	r.Helper()
	if err := os.WriteFile(filepath.Join(r.code(), file), nil, 0o600); err != nil {
		r.Fatal(err)
	}
}

func (r *sampleRun) open() {
	r.Helper()
	if err := r.manager.Open(r.Context(), r.id); err != nil {
		r.Fatal(err)
	}
}

func TestNativeProgramOpensOnlyWhenAsked(t *testing.T) {
	r := newNativeRun(t, nativeBuild(), nativeWindow, nativePicture)
	plan := r.agree()
	if plan.Source != SourceNative || plan.Install != nativeBuild() || !strings.HasPrefix(plan.Start, "app ") || !strings.Contains(plan.Picture, pictureToken) {
		t.Fatalf("the person is shown %+v", plan)
	}
	r.wait(StatusInstalling)
	pictured := r.running("no picture", func(s State) bool { return len(s.Picture) > 0 })
	cfg, format, err := image.DecodeConfig(bytes.NewReader(pictured.Picture))
	if err != nil || format != "jpeg" || cfg.Width != 1280 || cfg.Height != 720 {
		t.Fatalf("got a %s of %dx%d, %v", format, cfg.Width, cfg.Height, err)
	}
	if pictured.URL != "" || pictured.Reason != "" {
		t.Fatalf("unexpected state %+v", pictured)
	}
	if runtime.GOOS == "windows" && r.address("picture.visible") != "false" {
		t.Fatal("taking the picture showed a window")
	}
	if r.exists("window.addr") {
		t.Fatal("the window opened by itself")
	}

	r.open()
	r.running("not open", func(s State) bool { return s.Reason == ReasonWindowOpen })
	r.until("window.addr")
	if r.address("window.visible") != "true" {
		t.Fatal("the window is hidden")
	}
	first := r.address("window.addr")
	r.open()
	if err := os.Remove(filepath.Join(r.code(), "window.addr")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	if r.exists("window.addr") {
		t.Fatal("a second window opened")
	}
	r.tell("close")
	r.running("not closed", func(s State) bool { return s.Reason == "" })
	if conn, err := net.DialTimeout("tcp", first, time.Second); err == nil {
		conn.Close()
		t.Fatal("the closed program still runs")
	}

	r.open()
	r.until("window.addr")
	r.tell("crash")
	crashed := r.running("no crash", func(s State) bool { return s.Reason == ReasonProgram })
	if !strings.Contains(crashed.Detail, "out of polygons") {
		t.Fatalf("the crash says %q", crashed.Detail)
	}

	if err := os.Remove(filepath.Join(r.code(), "window.addr")); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.until("window.addr")
	last := r.address("window.addr")
	if err := r.manager.Stop(r.id); err != nil {
		t.Fatal(err)
	}
	r.wait(StatusStopped)
	r.gone(last)
	if err := r.manager.Open(t.Context(), r.id); err == nil {
		t.Fatal("opened after it was stopped")
	}
}

func TestNativeProgramWithoutAPictureStillOpens(t *testing.T) {
	r := newNativeRun(t, nativeBuild(), nativeWindow, strings.Replace(nativePicture, `"{picture}"`, `"none", "{picture}"`, 1))
	r.agree()
	s := r.running("no word on the picture", func(s State) bool { return s.Reason == ReasonPicture })
	if !strings.Contains(s.Detail, "no graphics here") {
		t.Fatalf("the picture says %q", s.Detail)
	}
	r.open()
	r.until("window.addr")
}

func TestNativeBuildFailureIsReadable(t *testing.T) {
	r := newNativeRun(t, "echo sample error: unknown type Polygom&& exit 3", nativeWindow)
	r.agree()
	if s := r.wait(StatusFailed); s.Reason != ReasonInstall || !strings.Contains(s.Detail, "unknown type Polygom") {
		t.Fatalf("got %+v", s)
	}
	r.gone()

	r = newNativeRun(t, "echo built nothing", nativeWindow)
	r.agree()
	if s := r.wait(StatusFailed); s.Reason != ReasonNoProgram || !strings.HasPrefix(s.Detail, "app") {
		t.Fatalf("got %+v", s)
	}
	r.gone()
}

func TestNativeConfig(t *testing.T) {
	detect := func(config string) Plan {
		root := t.TempDir()
		if err := os.Mkdir(filepath.Join(root, ".multica"), 0o700); err != nil {
			t.Fatal(err)
		}
		for name, text := range map[string]string{".multica/environments.toml": config, "package.json": `{"scripts":{"dev":"vite"}}`} {
			if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return Detect(root)
	}
	good := detect("[native]\nbuild = \"make\"\nprogram = \"out/app\"\nargs = [\"--name\", \"two words\"]")
	if good.problem != nil || good.Start != `out/app --name "two words"` || good.Picture != "" {
		t.Fatalf("got %+v", good)
	}
	other := detect("[native]\nbuild = \"make\"\nprogram = \"out/app\"\nargs = [\"--name\", \"two  words\"]")
	if other.ScriptsHash == good.ScriptsHash {
		t.Fatal("a yes for one command covers another")
	}
	if web := detect("[environments.worker]\nstart = \"make\"\nurl = \"\""); web.Source != SourcePackage {
		t.Fatalf("a web project became %+v", web)
	}
	for name, config := range map[string]string{
		"no program":       "[native]\nbuild = \"make\"",
		"outside":          "[native]\nprogram = \"../app\"",
		"absolute":         "[native]\nprogram = \"/bin/app\"",
		"no picture place": "[native]\nprogram = \"app\"\npicture_args = [\"--shot\"]",
		"two lines":        "[native]\nbuild = \"make\\nrm\"\nprogram = \"app\"",
	} {
		if plan := detect(config); plan.Source != SourceNative || plan.problem == nil {
			t.Errorf("%s: got %+v", name, plan)
		}
	}

	m := NewManager(t.TempDir(), slog.Default())
	t.Cleanup(m.Close)
	var last State
	m.Report = func(s State) { last = s }
	m.Checkout = func(_ context.Context, _ Request, dest string) error {
		if err := os.MkdirAll(filepath.Join(dest, ".multica"), 0o700); err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dest, ".multica", "environments.toml"), []byte("[native]\nprogram = \"../app\""), 0o600)
	}
	m.Prepare(t.Context(), Request{RunID: "44444444-4444-4444-4444-444444444444"})
	if last.Reason != ReasonConfig || last.Detail == "" || m.Busy() {
		t.Fatalf("got %+v", last)
	}
}

func TestProgramMustStayInCheckout(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	name := "app"
	if runtime.GOOS == "windows" {
		name = "app.exe"
	}
	if err := os.WriteFile(filepath.Join(outside, name), nil, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "out")); err != nil {
		t.Skip(err)
	}
	if path, err := (nativeProgram{Program: "out/app"}).path(root); err == nil {
		t.Fatalf("would start %s", path)
	}
}

// What the owner of the computer sets reaches a run, but not over what keeps
// the run apart.
func TestOwnerSetsToolchains(t *testing.T) {
	list := string(os.PathListSeparator)
	home := t.TempDir()
	env, err := runEnv([]string{
		"MULTICA_BRANCH_RUN_ENV_PATH=compiler", "PATH=tools", "MULTICA_BRANCH_RUN_ENV_RUSTUP_TOOLCHAIN=nightly",
		"MULTICA_BRANCH_RUN_ENV_HOME=elsewhere", "RUSTUP_TOOLCHAIN=other",
	}, home, t.TempDir(), "marker", 1)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		if _, err := os.Stat(filepath.Join(home, "AppData", "Local")); err != nil {
			t.Fatalf("graphics drivers hang without it: %v", err)
		}
	}
	got := map[string]string{}
	for _, kv := range env {
		key, value, _ := strings.Cut(kv, "=")
		got[key] = value
	}
	if got["PATH"] != "compiler"+list+"tools" || got["RUSTUP_TOOLCHAIN"] != "nightly" || got["HOME"] != home {
		t.Fatalf("got PATH %q, RUSTUP_TOOLCHAIN %q, HOME %q", got["PATH"], got["RUSTUP_TOOLCHAIN"], got["HOME"])
	}
}
