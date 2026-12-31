package branchrun

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

// showSampleWindow makes a window the way programs do, showing it as whoever
// started the program asked, and reports whether it can be seen.
func showSampleWindow() bool {
	user32 := windows.NewLazySystemDLL("user32.dll")
	const overlappedWindow, showDefault = 0x00CF0000, 10
	class, _ := windows.UTF16PtrFromString("STATIC")
	title, _ := windows.UTF16PtrFromString("Sample")
	hwnd, _, _ := user32.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)),
		overlappedWindow, 0, 0, 320, 200, 0, 0, 0, 0)
	if hwnd == 0 {
		return false
	}
	user32.NewProc("ShowWindow").Call(hwnd, showDefault)
	visible, _, _ := user32.NewProc("IsWindowVisible").Call(hwnd)
	return visible != 0
}
