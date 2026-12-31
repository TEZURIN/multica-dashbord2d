package branchrun

import (
	"encoding/binary"
	"net/netip"
	"unsafe"

	"golang.org/x/sys/windows"
)

var getExtendedTCPTable = windows.NewLazySystemDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")

const (
	jobObjectBasicProcessIDList = 3
	tcpTableOwnerPIDListener    = 3
)

// openPort returns a port of the tree that other devices can reach, or 0.
func (t *tree) openPort() int {
	members := t.processIDs()
	if len(members) == 0 {
		return 0
	}
	// Rows of MIB_TCPTABLE_OWNER_PID and MIB_TCP6TABLE_OWNER_PID: their size,
	// and where the local address, the local port and the process id are.
	for _, table := range []struct{ family, size, addr, addrLen, port, pid int }{
		{windows.AF_INET, 24, 4, 4, 8, 20},
		{windows.AF_INET6, 56, 0, 16, 20, 52},
	} {
		raw := listeningTable(table.family)
		if len(raw) < 4 {
			continue
		}
		rows := raw[4:]
		for range binary.LittleEndian.Uint32(raw) {
			if len(rows) < table.size {
				break
			}
			row := rows[:table.size]
			rows = rows[table.size:]
			addr, _ := netip.AddrFromSlice(row[table.addr : table.addr+table.addrLen])
			if members[binary.LittleEndian.Uint32(row[table.pid:])] && !addr.Unmap().IsLoopback() {
				return int(binary.BigEndian.Uint16(row[table.port:]))
			}
		}
	}
	return 0
}

func (t *tree) processIDs() map[uint32]bool {
	var list struct {
		assigned, listed uint32
		ids              [1024]uintptr
	}
	if err := windows.QueryInformationJobObject(t.job, jobObjectBasicProcessIDList,
		uintptr(unsafe.Pointer(&list)), uint32(unsafe.Sizeof(list)), nil); err != nil {
		return nil
	}
	out := map[uint32]bool{}
	for _, id := range list.ids[:min(int(list.listed), len(list.ids))] {
		out[uint32(id)] = true
	}
	return out
}

func listeningTable(family int) []byte {
	size := uint32(16 << 10)
	// The table can grow between two calls.
	for range 5 {
		buf := make([]byte, size)
		code, _, _ := getExtendedTCPTable.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0,
			uintptr(family), tcpTableOwnerPIDListener, 0)
		switch windows.Errno(code) {
		case 0:
			return buf
		case windows.ERROR_INSUFFICIENT_BUFFER:
		default:
			return nil
		}
	}
	return nil
}
