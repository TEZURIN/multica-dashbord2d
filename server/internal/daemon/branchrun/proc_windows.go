package branchrun

import (
	"fmt"
	"os/exec"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	createNewConsole = 0x00000010
	createSuspended  = 0x00000004
	createNoWindow   = 0x08000000
)

type treeOS struct {
	job windows.Handle
}

// jobAccounting is JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.
type jobAccounting struct {
	TotalUserTime             int64
	TotalKernelTime           int64
	ThisPeriodTotalUserTime   int64
	ThisPeriodTotalKernelTime int64
	TotalPageFaultCount       uint32
	TotalProcesses            uint32
	ActiveProcesses           uint32
	TotalTerminatedProcesses  uint32
}

// shellCommand hands the script to cmd.exe as it is written. Go's own quoting
// is for programs that split arguments the C way, which cmd.exe does not.
func shellCommand(script string) *exec.Cmd {
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: `cmd.exe /D /S /C "` + script + `"`}
	return cmd
}

// start creates the command suspended and puts it in a Job Object before it
// runs an instruction, so nothing it starts can be outside. The job ends with
// its last handle: if the daemon dies, so does the run.
func (t *tree) start(string) error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return fmt.Errorf("create job object: %w", err)
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
		windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS | windows.JOB_OBJECT_LIMIT_JOB_MEMORY |
		windows.JOB_OBJECT_LIMIT_PRIORITY_CLASS
	info.BasicLimitInformation.ActiveProcessLimit = uint32(t.limits.Processes)
	info.BasicLimitInformation.PriorityClass = windows.BELOW_NORMAL_PRIORITY_CLASS
	if t.window {
		info.BasicLimitInformation.PriorityClass = windows.NORMAL_PRIORITY_CLASS
	}
	info.JobMemoryLimit = uintptr(t.limits.Memory)
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		_ = windows.CloseHandle(job)
		return fmt.Errorf("limit job object: %w", err)
	}
	if t.cmd.SysProcAttr == nil {
		t.cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	if t.window {
		// Its own windows show; a console beside them does not.
		t.cmd.SysProcAttr.CreationFlags |= createNoWindow | createSuspended
	} else {
		t.cmd.SysProcAttr.HideWindow = true
		t.cmd.SysProcAttr.CreationFlags |= createNewConsole | createSuspended
	}
	t.cmd.WaitDelay = stopGrace
	if err := t.cmd.Start(); err != nil {
		_ = windows.CloseHandle(job)
		return err
	}
	fail := func(err error) error {
		_ = t.cmd.Process.Kill()
		_ = t.cmd.Wait()
		_ = windows.CloseHandle(job)
		return err
	}
	pid := uint32(t.cmd.Process.Pid)
	handle, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return fail(fmt.Errorf("open process: %w", err))
	}
	err = windows.AssignProcessToJobObject(job, handle)
	_ = windows.CloseHandle(handle)
	if err != nil {
		return fail(fmt.Errorf("assign process to job object: %w", err))
	}
	if err := resumeProcess(pid); err != nil {
		return fail(err)
	}
	t.job = job
	return nil
}

func resumeProcess(pid uint32) error {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return fmt.Errorf("list threads: %w", err)
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ThreadEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	resumed := false
	for err = windows.Thread32First(snapshot, &entry); err == nil; err = windows.Thread32Next(snapshot, &entry) {
		if entry.OwnerProcessID != pid {
			continue
		}
		thread, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, entry.ThreadID)
		if err != nil {
			return fmt.Errorf("open thread: %w", err)
		}
		_, err = windows.ResumeThread(thread)
		_ = windows.CloseHandle(thread)
		if err != nil {
			return fmt.Errorf("resume thread: %w", err)
		}
		resumed = true
	}
	if !resumed {
		return fmt.Errorf("process %d has no threads", pid)
	}
	return nil
}

func (t *tree) active() (uint32, error) {
	var info jobAccounting
	err := windows.QueryInformationJobObject(t.job, windows.JobObjectBasicAccountingInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), nil)
	return info.ActiveProcesses, err
}

// usage reports no memory: the job itself refuses to go over its limit.
func (t *tree) usage() (processes int, memory int64, err error) {
	n, err := t.active()
	return int(n), 0, err
}

func (t *tree) stop() bool {
	for deadline := time.Now().Add(stopGrace); time.Now().Before(deadline); {
		if n, err := t.active(); err == nil && n == 0 {
			return true
		}
		_ = windows.TerminateJobObject(t.job, 1)
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

func (t *tree) close() {
	if t.job != 0 {
		_ = windows.CloseHandle(t.job)
		t.job = 0
	}
}

// stopLeftovers has nothing to do: a job ends with the daemon that held it.
func stopLeftovers(string) bool { return true }
