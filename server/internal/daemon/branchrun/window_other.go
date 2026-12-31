//go:build !windows

package branchrun

import "os/exec"

func hideWindow(*exec.Cmd) {}
