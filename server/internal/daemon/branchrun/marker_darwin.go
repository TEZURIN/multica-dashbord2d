package branchrun

import "golang.org/x/sys/unix"

// hasMarker reads the environment a process started with. macOS hides it for
// its own programs such as /bin/sh; those are found by session and parent.
func hasMarker(pid int, token string) bool {
	buf, err := unix.SysctlRaw("kern.procargs2", pid)
	return err == nil && containsMarker(buf, token)
}
