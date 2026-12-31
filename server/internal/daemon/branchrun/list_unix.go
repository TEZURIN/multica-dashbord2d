//go:build !windows && !linux

package branchrun

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

func listProcesses() ([]process, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "/bin/ps", "-A", "-o", "pid=,ppid=,rss=,stat=").Output()
	if err != nil {
		return nil, err
	}
	var out []process
	for line := range strings.Lines(string(raw)) {
		fields := strings.Fields(line)
		if len(fields) < 4 || strings.HasPrefix(fields[3], "Z") {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		if err != nil {
			continue
		}
		ppid, _ := strconv.Atoi(fields[1])
		kib, _ := strconv.ParseInt(fields[2], 10, 64)
		out = append(out, process{pid: pid, ppid: ppid, rss: kib * 1024})
	}
	return out, nil
}
