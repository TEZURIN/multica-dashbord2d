//go:build !windows

package branchrun

// showSampleWindow has no window to show where the test computer has no screen.
func showSampleWindow() bool { return true }
