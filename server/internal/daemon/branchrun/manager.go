// Package branchrun runs the branch of a task on the computer of the person
// who asked, in a checkout of its own, and shows what it serves to them only.
//
// The code is somebody else's: an agent's, or a colleague's. It runs with the
// rights of the person, so it runs only after they saw the commands and agreed,
// with none of their environment, within limits, and can always be stopped.
package branchrun

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	StatusPreparing = "preparing"
	// StatusReady: checked out, nothing has run, waiting for the person.
	StatusReady      = "ready"
	StatusInstalling = "installing"
	StatusStarting   = "starting"
	StatusRunning    = "running"
	StatusStopped    = "stopped"
	StatusFailed     = "failed"
)

// Why a run failed or stopped. The app has a sentence for each.
const (
	ReasonCheckout       = "checkout_failed"
	ReasonBranchMissing  = "branch_missing"
	ReasonNoCommand      = "no_command"
	ReasonScriptsChanged = "scripts_changed"
	ReasonTooMany        = "full"
	ReasonStartFailed    = "start_failed"
	ReasonInstall        = "install_failed"
	ReasonInstallTimeout = "install_timeout"
	ReasonExited         = "exited"
	ReasonNoPage         = "no_page"
	// ReasonExposed: other devices could have reached a port of the run.
	ReasonExposed   = "exposed"
	ReasonMemory    = "memory_limit"
	ReasonProcesses = "process_limit"
	ReasonExpired   = "expired"
	ReasonByPerson  = "by_person"
	// ReasonNotHere: this computer runs the Multica server, or opening results
	// was turned off on it.
	ReasonNotHere       = "not_here"
	ReasonDaemonStopped = "daemon_stopped"
	// ReasonNoAccess: this computer's Git may not read the repository.
	ReasonNoAccess = "no_access"
	// ReasonConfig: the [native] table of the project has a mistake.
	ReasonConfig = "invalid_config"
	// ReasonNoProgram: the build made no program where the project says.
	ReasonNoProgram = "program_missing"
)

// What a running native program is told beside its status.
const (
	ReasonWindowOpen = "window_open"
	ReasonProgram    = "program_failed"
	ReasonPicture    = "picture_failed"
)

const (
	// maxLive is how many runs a computer holds at once: two variants side by
	// side, and one more.
	maxLive    = 3
	stateFile  = "run.json"
	logFile    = "output.log"
	maxLog     = 4 << 20
	excerptLen = 1200
	watchEvery = 5 * time.Second
	maxCommand = 2000
	// unapprovedLife is how long a checkout waits for its person's answer.
	unapprovedLife = 30 * time.Minute
	// shotSuffix marks the browser of a run apart from the run itself, so
	// closing one does not end the other.
	shotSuffix = "-picture"
)

// ErrNoAccess is what a Checkout returns when Git here has no access to the
// repository.
var ErrNoAccess = errors.New("Git on this computer cannot read the repository")

// ErrBranchMissing is what a Checkout returns when the commit cannot be found.
var ErrBranchMissing = errors.New("the commit is not in the repository")

var (
	ErrUnknown = errors.New("this computer no longer has this result")
	ErrNotLive = errors.New("the branch is not running")
)

// runIDRE keeps a run id usable as a folder name.
var runIDRE = regexp.MustCompile(`^[0-9a-fA-F-]{36}$`)

type Request struct {
	RunID string
	// Owner is handed back with every State; the daemon keeps there whom to
	// report to.
	Owner       string
	WorkspaceID string
	RepoURL     string
	Branch      string
	Commit      string
	// AppOrigin is the web app that will frame the result; empty for Desktop.
	AppOrigin string
}

// Commands are what the person agreed to.
type Commands struct {
	Install     string
	Start       string
	ScriptsHash string
}

// State is what the daemon reports about a run.
type State struct {
	RunID     string
	Owner     string
	Status    string
	Reason    string
	Detail    string
	Plan      *Plan
	URL       string
	ExpiresAt time.Time
	// Picture is a JPEG of the running result, sent once.
	Picture []byte
}

type run struct {
	req    Request
	dir    string
	token  string
	plan   Plan
	cancel context.CancelCauseFunc
	done   chan struct{}
	view   *view
	env    []string
	live   bool
	// opens asks a built native program to show its window; nil until it can.
	opens chan chan error
}

type stopReason string

func (r stopReason) Error() string { return string(r) }

type Manager struct {
	Checkout  func(ctx context.Context, req Request, dest string) error
	Report    func(State)
	Tailscale Tailscale
	Limits    Limits
	// Browser finds the program that takes the pictures.
	Browser func() (string, bool)

	dir    string
	logger *slog.Logger

	mu     sync.Mutex
	runs   map[string]*run
	closed bool
	wg     sync.WaitGroup
}

func NewManager(dir string, logger *slog.Logger) *Manager {
	return &Manager{
		Tailscale: tailscaleCLI{}, Limits: DefaultLimits, Browser: findBrowser, Report: func(State) {},
		dir: dir, logger: logger, runs: map[string]*run{},
	}
}

// record is what a later daemon process needs to clean up after this one.
type record struct {
	Token string `json:"token"`
	Owner string `json:"owner"`
}

// Recover ends and removes what an earlier daemon process left behind, and
// reports those runs as stopped. Runs do not survive their daemon: nobody would
// be watching them.
func (m *Manager) Recover() {
	entries, err := os.ReadDir(filepath.Join(m.dir, "runs"))
	if err != nil {
		return
	}
	for _, e := range entries {
		id := e.Name()
		if !e.IsDir() || !runIDRE.MatchString(id) {
			continue
		}
		dir := filepath.Join(m.dir, "runs", id)
		var rec record
		if data, err := os.ReadFile(filepath.Join(dir, stateFile)); err == nil {
			_ = json.Unmarshal(data, &rec)
		}
		if rec.Token != "" && !(stopLeftovers(rec.Token) && stopLeftovers(rec.Token+shotSuffix) && stopLeftovers(rec.Token+windowSuffix)) {
			m.logger.Warn("branch run: processes of an earlier run are still there", "run_id", id)
			continue
		}
		removeAll(dir)
		m.Report(State{RunID: id, Owner: rec.Owner, Status: StatusStopped, Reason: ReasonDaemonStopped})
	}
}

// Prepare checks the branch out into a folder of its own and says what would
// run there. It runs nothing from it.
func (m *Manager) Prepare(ctx context.Context, req Request) {
	fail := func(reason string, err error) {
		detail := ""
		if err != nil {
			detail = excerpt(err.Error())
		}
		m.Report(State{RunID: req.RunID, Owner: req.Owner, Status: StatusFailed, Reason: reason, Detail: detail})
	}
	if !runIDRE.MatchString(req.RunID) {
		return
	}
	r := &run{req: req, dir: filepath.Join(m.dir, "runs", req.RunID), token: randomHex(16), done: make(chan struct{})}
	r.req.AppOrigin = trimOrigin(req.AppOrigin)
	ctx, r.cancel = context.WithCancelCause(ctx)
	m.mu.Lock()
	switch {
	case m.closed || m.runs[req.RunID] != nil:
		m.mu.Unlock()
		r.cancel(nil)
		return
	case len(m.runs) >= maxLive:
		m.mu.Unlock()
		r.cancel(nil)
		fail(ReasonTooMany, nil)
		return
	}
	m.runs[req.RunID] = r
	m.wg.Add(1)
	defer m.wg.Done()
	m.mu.Unlock()

	m.Report(State{RunID: req.RunID, Owner: req.Owner, Status: StatusPreparing})
	err := os.MkdirAll(r.dir, 0o700)
	if err == nil {
		raw, _ := json.Marshal(record{Token: r.token, Owner: req.Owner})
		err = os.WriteFile(filepath.Join(r.dir, stateFile), raw, 0o600)
	}
	if err == nil {
		err = m.Checkout(ctx, r.req, r.code())
	}
	if err != nil {
		m.forget(r)
		switch {
		case ctx.Err() != nil:
			m.reportStopped(r, context.Cause(ctx))
		case errors.Is(err, ErrBranchMissing):
			fail(ReasonBranchMissing, nil)
		case errors.Is(err, ErrNoAccess):
			fail(ReasonNoAccess, err)
		default:
			fail(ReasonCheckout, err)
		}
		return
	}
	plan := Detect(r.code())
	if plan.problem != nil {
		m.forget(r)
		fail(ReasonConfig, plan.problem)
		return
	}
	m.mu.Lock()
	stopped := ctx.Err() != nil
	if !stopped {
		r.plan = plan
	}
	m.mu.Unlock()
	if stopped {
		m.forget(r)
		m.reportStopped(r, context.Cause(ctx))
		return
	}
	m.Report(State{RunID: req.RunID, Owner: req.Owner, Status: StatusReady, Plan: &plan})
	time.AfterFunc(unapprovedLife, func() {
		m.end(r, ReasonExpired)
	})
}

func (r *run) code() string { return filepath.Join(r.dir, "code") }

// Start runs what the person agreed to. It refuses when the scripts in the
// checkout are not the ones they were shown.
func (m *Manager) Start(ctx context.Context, runID string, commands Commands) error {
	m.mu.Lock()
	r := m.runs[runID]
	if r == nil || m.closed {
		m.mu.Unlock()
		return ErrUnknown
	}
	if r.live || r.plan.Source == "" {
		m.mu.Unlock()
		return nil
	}
	reason := ""
	commands.Install, commands.Start = strings.TrimSpace(commands.Install), strings.TrimSpace(commands.Start)
	if r.plan.Source == SourceNative {
		// These are changed in the repository, not on the way here.
		commands.Install, commands.Start = r.plan.Install, r.plan.Start
	}
	switch {
	case commands.ScriptsHash != r.plan.ScriptsHash || Detect(r.code()).ScriptsHash != r.plan.ScriptsHash:
		reason = ReasonScriptsChanged
	case commands.Start == "" && r.plan.Source != SourceStatic,
		len(commands.Install) > maxCommand || len(commands.Start) > maxCommand:
		reason = ReasonNoCommand
	}
	if reason != "" {
		r.plan = Plan{}
		m.mu.Unlock()
		m.forget(r)
		m.Report(State{RunID: runID, Owner: r.req.Owner, Status: StatusFailed, Reason: reason})
		return nil
	}
	r.live = true
	runCtx, cancel := context.WithCancelCause(context.WithoutCancel(ctx))
	r.cancel = cancel
	m.wg.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.wg.Done()
		defer close(r.done)
		m.carryOut(runCtx, r, commands)
	}()
	return nil
}

// Stop ends a run and everything it started, and waits until it is gone.
func (m *Manager) Stop(runID string) error {
	m.mu.Lock()
	r := m.runs[runID]
	m.mu.Unlock()
	if r == nil {
		return ErrUnknown
	}
	m.end(r, ReasonByPerson)
	return nil
}

func (m *Manager) end(r *run, reason string) {
	m.mu.Lock()
	live, prepared := r.live, r.plan.Source != ""
	if m.runs[r.req.RunID] != r || (live && reason == ReasonExpired) {
		m.mu.Unlock()
		return
	}
	if prepared && !live {
		r.plan = Plan{}
	}
	r.cancel(stopReason(reason))
	m.mu.Unlock()
	if live {
		<-r.done
		return
	}
	if prepared {
		m.forget(r)
		m.reportStopped(r, stopReason(reason))
	}
}

// Close stops every run. Nothing keeps going after the daemon.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	runs := make([]*run, 0, len(m.runs))
	for _, r := range m.runs {
		runs = append(runs, r)
	}
	m.mu.Unlock()
	var wg sync.WaitGroup
	for _, r := range runs {
		wg.Go(func() { m.end(r, ReasonDaemonStopped) })
	}
	wg.Wait()
	m.wg.Wait()
}

// Busy reports whether a run is there, prepared or live.
func (m *Manager) Busy() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.runs) > 0
}

// Share returns a one-time link for the person's other devices.
func (m *Manager) Share(ctx context.Context, runID string) (string, error) {
	v, err := m.viewOf(runID)
	if err != nil {
		return "", err
	}
	return v.share(ctx, m.Tailscale)
}

func (m *Manager) Unshare(runID string) error {
	v, err := m.viewOf(runID)
	if err != nil {
		return err
	}
	v.closeTailnet()
	return nil
}

func (m *Manager) viewOf(runID string) (*view, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.runs[runID]
	if r == nil {
		return nil, ErrUnknown
	}
	if r.view == nil {
		return nil, ErrNotLive
	}
	return r.view, nil
}

// Log returns the end of what the run's commands printed.
func (m *Manager) Log(runID string) (string, error) {
	m.mu.Lock()
	r := m.runs[runID]
	m.mu.Unlock()
	if r == nil {
		return "", ErrUnknown
	}
	return tail(filepath.Join(r.dir, logFile), 64<<10), nil
}

func (m *Manager) forget(r *run) {
	removeAll(r.dir)
	m.mu.Lock()
	delete(m.runs, r.req.RunID)
	m.mu.Unlock()
}

func (m *Manager) reportStopped(r *run, cause error) {
	reason := ReasonByPerson
	var why stopReason
	if errors.As(cause, &why) {
		reason = string(why)
	}
	m.Report(State{RunID: r.req.RunID, Owner: r.req.Owner, Status: StatusStopped, Reason: reason})
}

// failure ends a run with a reason and the last lines it printed.
type failure struct {
	reason string
	detail string
}

func (f failure) Error() string { return f.reason }

func (m *Manager) carryOut(ctx context.Context, r *run, commands Commands) {
	err := m.serve(ctx, r, commands)
	m.mu.Lock()
	v := r.view
	r.view = nil
	m.mu.Unlock()
	if v != nil {
		v.close()
	}
	var failed failure
	state := State{RunID: r.req.RunID, Owner: r.req.Owner, Status: StatusFailed, Reason: ReasonStartFailed}
	switch {
	case errors.As(err, &failed):
		state.Reason, state.Detail = failed.reason, failed.detail
		if state.Detail == "" {
			state.Detail = excerpt(tail(filepath.Join(r.dir, logFile), 8<<10))
		}
	case ctx.Err() == nil && err != nil:
		state.Detail = excerpt(err.Error())
	}
	m.forget(r)
	if ctx.Err() != nil && failed.reason == "" {
		m.reportStopped(r, context.Cause(ctx))
		return
	}
	m.Report(state)
}

func (m *Manager) serve(ctx context.Context, r *run, commands Commands) error {
	id := r.req.RunID
	port, err := freePort()
	if err != nil {
		return err
	}
	home := filepath.Join(r.dir, "home")
	cache := filepath.Join(m.dir, "cache", cacheName(r.req))
	env, err := runEnv(os.Environ(), home, cache, r.token, port)
	if err != nil {
		return err
	}
	r.env = env
	out, err := os.OpenFile(filepath.Join(r.dir, logFile), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()

	command := func(script string) (*tree, error) {
		cmd := shellCommand(expandPort(script, port))
		cmd.Dir, cmd.Env, cmd.Stdout, cmd.Stderr = r.code(), env, out, out
		return startTree(cmd, r.token, m.Limits)
	}

	if r.plan.Source == SourceNative {
		return m.serveNative(ctx, r, env, out, command)
	}

	if commands.Install != "" {
		m.Report(State{RunID: id, Owner: r.req.Owner, Status: StatusInstalling})
		t, err := command(commands.Install)
		if err != nil {
			return err
		}
		if err := m.finish(ctx, t, out, nil); err != nil {
			return err
		}
	}

	var t *tree
	expires := time.Now().Add(m.Limits.Life)
	m.Report(State{RunID: id, Owner: r.req.Owner, Status: StatusStarting, ExpiresAt: expires})
	if commands.Start == "" {
		server, err := serveFolder(r.code(), r.plan.StaticDir, port)
		if err != nil {
			return err
		}
		defer func() {
			_ = server.Close()
			_ = server.Shutdown(context.Background())
		}()
	} else {
		if t, err = command(commands.Start); err != nil {
			return err
		}
		defer t.close()
		defer func() {
			if !t.stop() {
				m.logger.Warn("branch run: some processes could not be stopped", "run_id", id)
			}
		}()
	}

	if err := m.awaitPage(ctx, t, port, out); err != nil {
		return err
	}
	v, err := newView(port, r.req.AppOrigin, m.logger)
	if err != nil {
		return err
	}
	m.mu.Lock()
	r.view = v
	m.mu.Unlock()
	m.Report(State{RunID: id, Owner: r.req.Owner, Status: StatusRunning, URL: v.url(), ExpiresAt: expires})
	shotCtx, endShot := context.WithCancel(ctx)
	var shot sync.WaitGroup
	shot.Go(func() { m.picture(shotCtx, r, v.url(), expires) })
	defer func() {
		endShot()
		shot.Wait()
	}()

	watch := time.NewTicker(watchEvery)
	defer watch.Stop()
	life := time.NewTimer(time.Until(expires))
	defer life.Stop()
	for {
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-life.C:
			r.cancel(stopReason(ReasonExpired))
		case <-watch.C:
			if err := m.check(t, out); err != nil {
				return err
			}
			if exposed(port) {
				return exposedFailure(port)
			}
		}
	}
}

// finish waits for a command that is meant to end, and stops what it left.
// progress, if any, is called now and then meanwhile.
func (m *Manager) finish(ctx context.Context, t *tree, out *os.File, progress func()) error {
	defer t.close()
	defer t.stop()
	limit := time.NewTimer(m.Limits.Install)
	defer limit.Stop()
	watch := time.NewTicker(watchEvery)
	defer watch.Stop()
	for {
		select {
		case <-t.done:
			if t.err != nil {
				return failure{reason: ReasonInstall}
			}
			return nil
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-limit.C:
			return failure{reason: ReasonInstallTimeout}
		case <-watch.C:
			// Having ended is what this command is for; done says how.
			if err := m.check(t, out); err != nil && err != (failure{reason: ReasonExited}) {
				return err
			}
			if progress != nil {
				progress()
			}
		}
	}
}

// awaitPage waits until the port answers, and makes sure only this computer
// can reach it.
func (m *Manager) awaitPage(ctx context.Context, t *tree, port int, out *os.File) error {
	client := &http.Client{
		Timeout:       10 * time.Second,
		Transport:     loopbackTransport(),
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	limit := time.NewTimer(m.Limits.Start)
	defer limit.Stop()
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	for n := 0; ; n++ {
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-limit.C:
			return failure{reason: ReasonNoPage}
		case <-tick.C:
		}
		if exposed(port) {
			return exposedFailure(port)
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://localhost:%d/", port), nil)
		req.Header.Set("Accept", "text/html,*/*")
		// Any answer below 500 is a server that is up; 5xx may be one that is
		// still building.
		if resp, err := client.Do(req); err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode < 500 {
				return nil
			}
		}
		if n%10 == 9 {
			if err := m.check(t, out); err != nil {
				return err
			}
		}
	}
}

// check looks at a tree: is it still there, and within its limits. nil is a
// folder served by the daemon, which has none.
func (m *Manager) check(t *tree, out *os.File) error {
	if info, err := out.Stat(); err == nil && info.Size() > maxLog {
		_ = os.Truncate(out.Name(), 0)
	}
	if t == nil {
		return nil
	}
	processes, memory, err := t.usage()
	switch {
	case err != nil:
		return nil
	case processes == 0:
		return failure{reason: ReasonExited}
	case processes > m.Limits.Processes:
		return failure{reason: ReasonProcesses}
	case memory > m.Limits.Memory:
		return failure{reason: ReasonMemory}
	}
	// A branch may start more than the page, such as an API beside it.
	if port := t.openPort(); port != 0 {
		return exposedFailure(port)
	}
	return nil
}

func exposedFailure(port int) failure {
	return failure{reason: ReasonExposed, detail: fmt.Sprintf("port %d", port)}
}

// picture takes the image the card shows. Without one the card says so; a run
// does not fail over it.
func (m *Manager) picture(ctx context.Context, r *run, url string, expires time.Time) {
	browser, ok := m.Browser()
	if !ok {
		return
	}
	raw, err := takeShot(ctx, browser, url, r.dir, r.env, r.token+shotSuffix, cardShot)
	if err != nil {
		if ctx.Err() == nil {
			m.logger.Info("branch run: no picture", "run_id", r.req.RunID, "error", err)
		}
		return
	}
	if ctx.Err() == nil {
		m.Report(State{RunID: r.req.RunID, Owner: r.req.Owner, Status: StatusRunning, URL: url, ExpiresAt: expires, Picture: raw})
	}
}

// serveFolder shows a folder as it is. Hidden files stay hidden, and a link
// cannot lead out of the folder.
func serveFolder(checkout, dir string, port int) (*http.Server, error) {
	base, err := os.OpenRoot(checkout)
	if err != nil {
		return nil, err
	}
	defer base.Close()
	root, err := base.OpenRoot(filepath.Clean(dir))
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	files := http.FileServerFS(root.FS())
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.Contains(req.URL.Path, "/.") {
			http.NotFound(w, req)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		files.ServeHTTP(w, req)
	})}
	server.RegisterOnShutdown(func() { _ = root.Close() })
	go server.Serve(ln)
	return server, nil
}

func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func cacheName(req Request) string {
	return hashParts(map[string]string{"workspace": req.WorkspaceID, "repo": req.RepoURL})[:16]
}

func tail(path string, max int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return ""
	}
	start := info.Size() - max
	if start < 0 {
		start = 0
	}
	buf := make([]byte, info.Size()-start)
	n, _ := f.ReadAt(buf, start)
	return strings.ToValidUTF8(string(buf[:n]), "")
}

var ansiRE = regexp.MustCompile("\x1b\\[[0-9;?]*[ -/]*[@-~]")

// excerpt is the end of some output, short enough to show as a reason.
func excerpt(s string) string {
	s = strings.TrimSpace(ansiRE.ReplaceAllString(s, ""))
	if len(s) > excerptLen {
		s = s[len(s)-excerptLen:]
		for len(s) > 0 && !utf8.RuneStart(s[0]) {
			s = s[1:]
		}
		if _, rest, ok := strings.Cut(s, "\n"); ok {
			s = rest
		}
	}
	return s
}
