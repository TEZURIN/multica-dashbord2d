package daemon

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/branchrun"
	"github.com/multica-ai/multica/server/internal/daemon/repocache"
)

// Results of the Work page. A person opens the branch of a task on their own
// computer: the server queues what they clicked, this daemon claims it, carries
// it out with branchrun, and reports how the run stands.

const (
	branchRunCheckoutTimeout = 10 * time.Minute
	branchRunReportTimeout   = 30 * time.Second
	// branchRunHeartbeat repeats the last word on a live run, which is also how
	// this daemon hears that the person stopped it while it was offline.
	branchRunHeartbeat = time.Minute
)

// BranchRunCommand is one thing the person asked for.
type BranchRunCommand struct {
	ID          string `json:"id"`
	RunID       string `json:"run_id"`
	Action      string `json:"action"`
	WorkspaceID string `json:"workspace_id"`
	RepoURL     string `json:"repo_url"`
	Branch      string `json:"branch"`
	Commit      string `json:"commit"`
	AppOrigin   string `json:"app_origin"`
	Install     string `json:"install"`
	Start       string `json:"start"`
	ScriptsHash string `json:"scripts_hash"`
}

// BranchRunCommandResult answers a command. Output is a link or a log.
type BranchRunCommandResult struct {
	OK     bool   `json:"ok"`
	Error  string `json:"error"`
	Output string `json:"output"`
}

// BranchRunReport is how a run stands.
type BranchRunReport struct {
	Status    string          `json:"status"`
	Reason    string          `json:"reason"`
	Detail    string          `json:"detail"`
	Plan      *branchrun.Plan `json:"plan,omitempty"`
	URL       string          `json:"url"`
	ExpiresAt *time.Time      `json:"expires_at,omitempty"`
	// Picture is a JPEG in base64.
	Picture string `json:"picture,omitempty"`
}

type branchRunClient interface {
	ClaimBranchRunCommands(ctx context.Context, runtimeID string) ([]BranchRunCommand, error)
	ReportBranchRunCommand(ctx context.Context, runtimeID, commandID string, result BranchRunCommandResult) error
	ReportBranchRun(ctx context.Context, runtimeID, runID string, report BranchRunReport) (ended bool, err error)
}

type branchRunService struct {
	manager *branchrun.Manager
	client  branchRunClient
	// allowed is asked again for every result: a server can move here later.
	allowed func(context.Context) bool
	logger  *slog.Logger

	mu        sync.Mutex
	recovered chan struct{}
	// reports are sent one at a time and in order, so "starting" cannot
	// arrive after "running".
	reports chan branchrun.State
	// last is the latest state of every run that has not ended; only the
	// goroutine that reports uses it.
	last map[string]branchrun.State
	// claiming marks runtimes with a claim in flight, claimAgain those a hint
	// arrived for meanwhile.
	claiming, claimAgain map[string]bool
}

func (d *Daemon) newBranchRunService(client branchRunClient) *branchRunService {
	if strings.TrimSpace(d.cfg.WorkspacesRoot) == "" {
		return nil
	}
	s := &branchRunService{
		manager: branchrun.NewManager(filepath.Join(d.cfg.WorkspacesRoot, ".branch-runs", "v1"), d.logger),
		client:  client, allowed: d.branchRunsAllowed, logger: d.logger,
		recovered: make(chan struct{}), reports: make(chan branchrun.State, 64), last: map[string]branchrun.State{},
		claiming: map[string]bool{}, claimAgain: map[string]bool{},
	}
	s.manager.Report = func(state branchrun.State) { s.reports <- state }
	s.manager.Checkout = func(ctx context.Context, req branchrun.Request, dest string) error {
		ctx, cancel := context.WithTimeout(ctx, branchRunCheckoutTimeout)
		defer cancel()
		// Only repositories of the workspace, as for agents. The computer reads
		// them with its own git access: no credential comes from the server.
		repoURL, err := d.ensureRepoReady(ctx, req.WorkspaceID, req.RepoURL)
		if err != nil {
			return withAccessHint(err)
		}
		cache, ok := d.repoCache.(interface {
			CreateRunCheckout(ctx context.Context, workspaceID, repoURL, commit, dest string) error
		})
		if !ok {
			return errors.New("this daemon keeps no repositories")
		}
		err = cache.CreateRunCheckout(ctx, req.WorkspaceID, repoURL, req.Commit, dest)
		if errors.Is(err, repocache.ErrCommitMissing) {
			return branchrun.ErrBranchMissing
		}
		return withAccessHint(err)
	}
	return s
}

// noAccessSigns is how Git says that it is not signed in, or signed in as
// somebody who may not read the repository: GitHub calls a private one missing.
var noAccessSigns = []string{
	"could not read Username", "could not read Password", "Authentication failed", "Repository not found",
	"Permission denied (publickey", "user interactivity has been disabled",
}

func withAccessHint(err error) error {
	if err == nil {
		return nil
	}
	for _, sign := range noAccessSigns {
		if strings.Contains(err.Error(), sign) {
			return fmt.Errorf("%w: %w", branchrun.ErrNoAccess, err)
		}
	}
	return err
}

// run reports how runs stand until the daemon ends, then stops them all.
func (s *branchRunService) run(ctx context.Context) {
	if s == nil {
		return
	}
	go func() {
		defer close(s.recovered)
		s.manager.Recover()
	}()
	beat := time.NewTicker(branchRunHeartbeat)
	defer beat.Stop()
	for {
		select {
		case state := <-s.reports:
			s.report(state)
		case <-beat.C:
			for _, state := range s.last {
				s.report(state)
			}
		case <-ctx.Done():
			return
		}
	}
}

// close stops every run and tells the server.
func (s *branchRunService) close() {
	if s == nil {
		return
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-s.recovered
		s.manager.Close()
	}()
	for {
		select {
		case state := <-s.reports:
			s.report(state)
		case <-done:
			for {
				select {
				case state := <-s.reports:
					s.report(state)
				default:
					return
				}
			}
		}
	}
}

func (s *branchRunService) busy() bool { return s != nil && s.manager.Busy() }

func (s *branchRunService) report(state branchrun.State) {
	report := BranchRunReport{
		Status: state.Status, Reason: state.Reason, Detail: state.Detail, Plan: state.Plan, URL: state.URL,
		Picture: base64.StdEncoding.EncodeToString(state.Picture),
	}
	if state.Status == branchrun.StatusStopped || state.Status == branchrun.StatusFailed {
		delete(s.last, state.RunID)
	} else {
		kept := state
		kept.Picture = nil
		s.last[state.RunID] = kept
	}
	if !state.ExpiresAt.IsZero() {
		report.ExpiresAt = &state.ExpiresAt
	}
	// Not the daemon's own context: a run that ends with the daemon still has
	// to be reported as stopped.
	ctx, cancel := context.WithTimeout(context.Background(), branchRunReportTimeout)
	defer cancel()
	var err error
	for attempt := range 3 {
		var ended bool
		if ended, err = s.client.ReportBranchRun(ctx, state.Owner, state.RunID, report); err == nil {
			if _, live := s.last[state.RunID]; ended && live {
				delete(s.last, state.RunID)
				go s.manager.Stop(state.RunID)
			}
			return
		}
		var refused *requestError
		if errors.As(err, &refused) && refused.StatusCode >= 400 && refused.StatusCode < 500 {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Duration(attempt+1) * time.Second):
		}
	}
	s.logger.Warn("branch run: report failed", "run_id", state.RunID, "status", state.Status, "error", err)
}

// claimCommands carries out what is queued for a runtime. One claim runs per
// runtime at a time; a hint that arrives meanwhile makes it claim again.
func (s *branchRunService) claimCommands(ctx context.Context, runtimeID string) {
	if s == nil {
		return
	}
	select {
	case <-ctx.Done():
		return
	case <-s.recovered:
	}
	s.mu.Lock()
	if s.claiming[runtimeID] {
		s.claimAgain[runtimeID] = true
		s.mu.Unlock()
		return
	}
	s.claiming[runtimeID] = true
	s.mu.Unlock()
	for {
		commands, err := s.client.ClaimBranchRunCommands(ctx, runtimeID)
		if err != nil && ctx.Err() == nil {
			s.logger.Warn("branch run: claim commands failed", "runtime_id", runtimeID, "error", err)
		}
		for _, cmd := range commands {
			go s.execute(ctx, runtimeID, cmd)
		}
		s.mu.Lock()
		again := s.claimAgain[runtimeID]
		delete(s.claimAgain, runtimeID)
		if !again || ctx.Err() != nil {
			delete(s.claiming, runtimeID)
			s.mu.Unlock()
			return
		}
		s.mu.Unlock()
	}
}

func (s *branchRunService) execute(ctx context.Context, runtimeID string, cmd BranchRunCommand) {
	output, err := s.carryOut(ctx, runtimeID, cmd)
	result := BranchRunCommandResult{OK: err == nil, Output: output}
	if err != nil {
		result.Error = err.Error()
		s.logger.Info("branch run: command failed", "action", cmd.Action, "run_id", cmd.RunID, "error", err)
	}
	reportCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), branchRunReportTimeout)
	defer cancel()
	if err := s.client.ReportBranchRunCommand(reportCtx, runtimeID, cmd.ID, result); err != nil {
		s.logger.Warn("branch run: report command failed", "command_id", cmd.ID, "error", err)
	}
}

func (s *branchRunService) carryOut(ctx context.Context, runtimeID string, cmd BranchRunCommand) (string, error) {
	switch cmd.Action {
	case "prepare":
		// How it goes is reported on the run; the command is only the request.
		go func() {
			if !s.allowed(ctx) {
				s.reports <- branchrun.State{RunID: cmd.RunID, Owner: runtimeID, Status: branchrun.StatusFailed, Reason: branchrun.ReasonNotHere}
				return
			}
			s.manager.Prepare(ctx, branchrun.Request{
				RunID: cmd.RunID, Owner: runtimeID, WorkspaceID: cmd.WorkspaceID, RepoURL: cmd.RepoURL,
				Branch: cmd.Branch, Commit: cmd.Commit, AppOrigin: cmd.AppOrigin,
			})
		}()
		return "", nil
	case "start":
		return "", s.manager.Start(ctx, cmd.RunID, branchrun.Commands{Install: cmd.Install, Start: cmd.Start, ScriptsHash: cmd.ScriptsHash})
	case "stop":
		return "", s.manager.Stop(cmd.RunID)
	case "open":
		// Allowed again each time: it starts the branch's program anew.
		if !s.allowed(ctx) {
			return "", errors.New(branchrun.ReasonNotHere)
		}
		return "", s.manager.Open(ctx, cmd.RunID)
	case "share":
		return s.manager.Share(ctx, cmd.RunID)
	case "unshare":
		return "", s.manager.Unshare(cmd.RunID)
	case "log":
		return s.manager.Log(cmd.RunID)
	}
	return "", errors.New("unsupported")
}
