package branchrun

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// openPort returns a port of the tree that other devices can reach, or 0.
func (t *tree) openPort() int {
	sockets := map[string]int{}
	for _, table := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		if data, err := os.ReadFile(table); err == nil {
			reachableSockets(data, sockets)
		}
	}
	if len(sockets) == 0 {
		return 0
	}
	members, err := t.members()
	if err != nil {
		return 0
	}
	for _, p := range members {
		dir := filepath.Join("/proc", strconv.Itoa(p.pid), "fd")
		fds, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, fd := range fds {
			link, err := os.Readlink(filepath.Join(dir, fd.Name()))
			if err != nil {
				continue
			}
			if inode, ok := strings.CutPrefix(link, "socket:["); ok {
				if port := sockets[strings.TrimSuffix(inode, "]")]; port != 0 {
					return port
				}
			}
		}
	}
	return 0
}

// reachableSockets adds the listening sockets of a /proc/net/tcp table that
// are not bound to a loopback address, by inode.
func reachableSockets(table []byte, into map[string]int) {
	const listening = "0A"
	for line := range bytes.Lines(table) {
		fields := strings.Fields(string(line))
		if len(fields) < 10 || fields[3] != listening {
			continue
		}
		rawAddr, rawPort, ok := strings.Cut(fields[1], ":")
		if !ok {
			continue
		}
		raw, err := hex.DecodeString(rawAddr)
		port, portErr := strconv.ParseUint(rawPort, 16, 16)
		if err != nil || portErr != nil || len(raw)%4 != 0 {
			continue
		}
		// The kernel prints each 32-bit word as a number of this machine.
		for i := 0; i < len(raw); i += 4 {
			binary.NativeEndian.PutUint32(raw[i:], binary.BigEndian.Uint32(raw[i:]))
		}
		if addr, ok := netip.AddrFromSlice(raw); ok && !addr.Unmap().IsLoopback() {
			into[fields[9]] = int(port)
		}
	}
}
