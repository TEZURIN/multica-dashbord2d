package branchrun

import (
	"os/exec"
	"time"
)

// Limits bound one run. They keep a mistake in a branch from taking the
// computer down; they are not a sandbox.
type Limits struct {
	Processes int
	Memory    int64
	Install   time.Duration
	// Start is how long the page may take to answer.
	Start time.Duration
	// Life is how long a run may last before it is stopped.
	Life time.Duration
}

// DefaultLimits are generous for a dev server.
var DefaultLimits = Limits{
	Processes: 256,
	Memory:    4 << 30,
	Install:   15 * time.Minute,
	Start:     5 * time.Minute,
	Life:      2 * time.Hour,
}

const stopGrace = 5 * time.Second

// tree is a command and everything it started, the unit a run is stopped by.
// On Windows it is a Job Object. On Linux and macOS it is the command's
// session, plus what carries the run's marker or descends from either.
type tree struct {
	cmd    *exec.Cmd
	limits Limits
	// done is closed once the command itself has exited; err says how.
	done chan struct{}
	err  error
	// window lets the program show itself; every other tree stays hidden.
	window bool
	treeOS
}

// startTree starts cmd as a tree. A tree that cannot be owned is not started:
// a run that could not be stopped again would be worse than none.
func startTree(cmd *exec.Cmd, token string, limits Limits) (*tree, error) {
	return (&tree{cmd: cmd, limits: limits}).launch(token)
}

// startWindow is startTree for a program the person asked to see.
func startWindow(cmd *exec.Cmd, token string, limits Limits) (*tree, error) {
	return (&tree{cmd: cmd, limits: limits, window: true}).launch(token)
}

func (t *tree) launch(token string) (*tree, error) {
	t.done = make(chan struct{})
	if err := t.start(token); err != nil {
		return nil, err
	}
	go func() {
		t.err = t.cmd.Wait()
		close(t.done)
	}()
	return t, nil
}
