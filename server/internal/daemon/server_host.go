package daemon

import (
	"context"
	"net"
	"net/netip"
	"net/url"
	"time"
)

// branchRunsAllowed reports whether this computer may run branches for its
// owner. The Multica server never does: a branch there would sit beside
// everybody's data.
func (d *Daemon) branchRunsAllowed(ctx context.Context) bool {
	return !d.cfg.BranchRunsDisabled && !serverOnThisComputer(ctx, d.cfg.ServerBaseURL)
}

// serverOnThisComputer reports whether the server's address leads back here. A
// server behind another machine's address cannot be told apart from a remote
// one; MULTICA_BRANCH_RUNS=false is for those.
func serverOnThisComputer(ctx context.Context, baseURL string) bool {
	u, err := url.Parse(baseURL)
	if err != nil || u.Hostname() == "" {
		return false
	}
	var targets []netip.Addr
	if addr, err := netip.ParseAddr(u.Hostname()); err == nil {
		targets = []netip.Addr{addr}
	} else {
		ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if targets, err = net.DefaultResolver.LookupNetIP(ctx, "ip", u.Hostname()); err != nil {
			return false
		}
	}
	own := map[netip.Addr]bool{}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if prefix, err := netip.ParsePrefix(a.String()); err == nil {
			own[prefix.Addr().Unmap().WithZone("")] = true
		}
	}
	for _, target := range targets {
		target = target.Unmap().WithZone("")
		if target.IsLoopback() || target.IsUnspecified() || own[target] {
			return true
		}
	}
	return false
}
