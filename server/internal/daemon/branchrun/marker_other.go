//go:build !windows && !linux && !darwin

package branchrun

func hasMarker(int, string) bool { return false }
