package branchrun

import (
	"bytes"
	"os"
	"strconv"
)

func listProcesses() ([]process, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	page := int64(os.Getpagesize())
	out := make([]process, 0, len(entries))
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile("/proc/" + entry.Name() + "/stat")
		if err != nil {
			continue
		}
		// The name in parentheses may hold anything, so count from its end:
		// state ppid pgrp session ... with rss as the 22nd of them.
		end := bytes.LastIndexByte(stat, ')')
		if end < 0 {
			continue
		}
		fields := bytes.Fields(stat[end+1:])
		if len(fields) < 22 || fields[0][0] == 'Z' || fields[0][0] == 'X' {
			continue
		}
		ppid, _ := strconv.Atoi(string(fields[1]))
		rss, _ := strconv.ParseInt(string(fields[21]), 10, 64)
		out = append(out, process{pid: pid, ppid: ppid, rss: rss * page})
	}
	return out, nil
}

// hasMarker reads the environment a process started with. The kernel shows it
// to the same user only.
func hasMarker(pid int, token string) bool {
	env, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/environ")
	return err == nil && containsMarker(env, token)
}
