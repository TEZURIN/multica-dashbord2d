//go:build !windows

package branchrun

import (
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type treeOS struct {
	token string
	mu    sync.Mutex
	// sessions are the ones seen to belong to the tree, beside its own. A
	// session id is not reused while a member is left, and one without members
	// is forgotten at the next look.
	sessions map[int]bool
}

// process is one row of the process table.
type process struct {
	pid, ppid int
	rss       int64
}

func shellCommand(script string) *exec.Cmd { return exec.Command("/bin/sh", "-c", script) }

func (t *tree) start(token string) error {
	t.token = token
	t.sessions = map[int]bool{}
	t.cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	t.cmd.WaitDelay = stopGrace
	if err := t.cmd.Start(); err != nil {
		return err
	}
	t.sessions[t.cmd.Process.Pid] = true
	if !t.window {
		_ = syscall.Setpriority(syscall.PRIO_PGRP, t.cmd.Process.Pid, 10)
	}
	return nil
}

// members lists what is left of the tree, the command included.
func (t *tree) members() ([]process, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return treeMembers(t.token, t.sessions)
}

func treeMembers(token string, sessions map[int]bool) ([]process, error) {
	all, err := listProcesses()
	if err != nil {
		return nil, err
	}
	self := os.Getpid()
	sid := make(map[int]int, len(all))
	found := map[int]bool{}
	for _, p := range all {
		if p.pid <= 1 || p.pid == self {
			continue
		}
		if s, err := unix.Getsid(p.pid); err == nil {
			sid[p.pid] = s
		}
		found[p.pid] = sessions[sid[p.pid]] && sid[p.pid] != 0 || hasMarker(p.pid, token)
	}
	// Whatever a member started is a member too, and so is the session it
	// opened. Repeat until nothing new turns up.
	for grown := true; grown; {
		grown = false
		for _, p := range all {
			if p.pid <= 1 || p.pid == self || found[p.pid] {
				continue
			}
			if found[p.ppid] {
				found[p.pid] = true
				grown = true
			}
		}
	}
	var out []process
	live := map[int]bool{}
	for _, p := range all {
		if found[p.pid] {
			out = append(out, p)
			live[sid[p.pid]] = true
		}
	}
	for s := range sessions {
		if !live[s] {
			delete(sessions, s)
		}
	}
	for pid := range found {
		// Only a session a member leads: one it merely sits in may be older
		// than the run.
		if found[pid] && sid[pid] == pid {
			sessions[pid] = true
		}
	}
	return out, nil
}

func (t *tree) usage() (processes int, memory int64, err error) {
	members, err := t.members()
	for _, p := range members {
		memory += p.rss
	}
	return len(members), memory, err
}

// stop ends the whole tree: politely first, then not. It reports whether
// nothing is left.
func (t *tree) stop() bool {
	return stopMembers(t.members)
}

func stopMembers(members func() ([]process, error)) bool {
	signal := func(sig syscall.Signal) (left int) {
		list, err := members()
		if err != nil {
			return 1
		}
		for _, p := range list {
			_ = syscall.Kill(p.pid, sig)
		}
		return len(list)
	}
	if signal(syscall.SIGTERM) == 0 {
		return true
	}
	wait := func(limit time.Duration, sig syscall.Signal) bool {
		for deadline := time.Now().Add(limit); time.Now().Before(deadline); {
			time.Sleep(100 * time.Millisecond)
			if signal(sig) == 0 {
				return true
			}
		}
		return false
	}
	// Signal 0 only looks.
	return wait(stopGrace, 0) || wait(stopGrace, syscall.SIGKILL)
}

func (t *tree) close() {}

// stopLeftovers ends what a run of an earlier daemon process left behind. Only
// the marker counts here: session ids may have been reused since.
func stopLeftovers(token string) bool {
	if token == "" {
		return true
	}
	sessions := map[int]bool{}
	return stopMembers(func() ([]process, error) { return treeMembers(token, sessions) })
}
