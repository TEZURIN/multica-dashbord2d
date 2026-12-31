//go:build !windows && !linux

package branchrun

import (
	"context"
	"net"
	"net/netip"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// openPort returns a port of the tree that other devices can reach, or 0.
func (t *tree) openPort() int {
	members, err := t.members()
	if err != nil || len(members) == 0 {
		return 0
	}
	pids := make([]string, len(members))
	for i, p := range members {
		pids[i] = strconv.Itoa(p.pid)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// lsof exits with 1 when nothing matches, so only its output counts.
	raw, _ := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fn", "-p", strings.Join(pids, ",")).Output()
	return reachablePort(string(raw))
}

// reachablePort reads the names lsof prints, such as n127.0.0.1:80 and n*:80.
func reachablePort(out string) int {
	for line := range strings.Lines(out) {
		name, ok := strings.CutPrefix(strings.TrimSpace(line), "n")
		if !ok {
			continue
		}
		host, rawPort, err := net.SplitHostPort(name)
		port, portErr := strconv.Atoi(rawPort)
		if err != nil || portErr != nil {
			continue
		}
		if addr, err := netip.ParseAddr(host); err != nil || !addr.Unmap().IsLoopback() {
			return port
		}
	}
	return 0
}
