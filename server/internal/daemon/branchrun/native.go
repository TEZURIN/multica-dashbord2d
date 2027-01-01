package branchrun

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	_ "image/png"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/pelletier/go-toml/v2"
	"golang.org/x/image/draw"

	"github.com/multica-ai/multica/server/internal/daemon/localenv"
)

// A native program is built on this computer and shows its card a picture it
// draws itself, without a window. Its window opens only when the person asks,
// every time anew, and on this computer only.

const (
	// pictureToken stands for the file a program writes its picture to.
	pictureToken = "{picture}"
	windowLog    = "window.log"
	pictureLog   = "picture.log"
	// windowSuffix marks the opened window apart from the run, like shotSuffix.
	windowSuffix = "-window"
	// nativeShotTimeout leaves a program time to load what it draws.
	nativeShotTimeout = 2 * time.Minute

	maxPictureFile   = 64 << 20
	maxPicturePixels = 40_000_000
	maxPictureWidth  = 1280
	maxProgressRunes = 200
)

// nativeProgram is the [native] table of .multica/environments.toml.
type nativeProgram struct {
	// Build is a shell command, run in the checkout's root.
	Build string `toml:"build"`
	// Program is the file the build makes, relative to the root and without
	// ".exe". It is started directly, not by a shell, so one file fits every
	// system.
	Program string   `toml:"program"`
	Args    []string `toml:"args"`
	// PictureArgs make the program write a PNG or JPEG to {picture} and exit
	// without opening a window.
	PictureArgs []string `toml:"picture_args"`
}

// detectNative reads the [native] table. A table with a mistake in it is
// reported, not skipped: the project meant to be opened this way.
func detectNative(root string, plan *Plan) bool {
	data, ok := readInside(root, localenv.ConfigPath)
	if !ok {
		return false
	}
	var file struct {
		Native *nativeProgram `toml:"native"`
	}
	if err := toml.Unmarshal(data, &file); err != nil || file.Native == nil {
		return false
	}
	n := *file.Native
	n.Build = strings.TrimSpace(n.Build)
	plan.Source, plan.native = SourceNative, n
	plan.Install = n.Build
	plan.Start = commandLine(n.Program, n.Args)
	if len(n.PictureArgs) > 0 {
		plan.Picture = commandLine(n.Program, n.PictureArgs)
	}
	plan.problem = n.validate(plan)
	return true
}

func (n nativeProgram) validate(plan *Plan) error {
	if n.Program == "" || !filepath.IsLocal(filepath.FromSlash(n.Program)) || strings.Contains(n.Program, `\`) {
		return errors.New("[native] program must be a file inside the repository, such as target/release/app")
	}
	if len(n.PictureArgs) > 0 && !strings.Contains(strings.Join(n.PictureArgs, "\n"), pictureToken) {
		return fmt.Errorf("[native] picture_args must say where the picture goes with %s", pictureToken)
	}
	for _, line := range []string{plan.Install, plan.Start, plan.Picture} {
		if strings.ContainsAny(line, "\x00\r\n") || utf8.RuneCountInString(line) > maxCommand {
			return fmt.Errorf("[native] every command is one line of at most %d characters", maxCommand)
		}
	}
	return nil
}

// commandLine is a command as the person is shown it.
func commandLine(program string, args []string) string {
	words := make([]string, 0, len(args)+1)
	for _, word := range append([]string{program}, args...) {
		if word == "" || strings.ContainsAny(word, " \t\r\n\"'") {
			word = strconv.Quote(word)
		}
		words = append(words, word)
	}
	return strings.Join(words, " ")
}

func (n nativeProgram) hashPart() string {
	raw, _ := json.Marshal(n)
	return string(raw)
}

// path is where the built program is. A link must not lead out of the checkout.
func (n nativeProgram) path(checkout string) (string, error) {
	name := filepath.FromSlash(n.Program)
	if runtime.GOOS == "windows" && !strings.EqualFold(filepath.Ext(name), ".exe") {
		name += ".exe"
	}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return "", err
	}
	defer root.Close()
	if info, err := root.Stat(name); err != nil || !info.Mode().IsRegular() {
		return "", errors.New(filepath.ToSlash(name))
	}
	return filepath.Join(checkout, name), nil
}

// Open shows the window of a built program, on this computer. A window that is
// already open stays the only one.
func (m *Manager) Open(ctx context.Context, runID string) error {
	m.mu.Lock()
	r := m.runs[runID]
	var opens chan chan error
	if r != nil {
		opens = r.opens
	}
	m.mu.Unlock()
	if r == nil {
		return ErrUnknown
	}
	if opens == nil {
		return ErrNotLive
	}
	answer := make(chan error, 1)
	select {
	case opens <- answer:
		return <-answer
	case <-r.done:
		return ErrNotLive
	case <-ctx.Done():
		return ctx.Err()
	}
}

// serveNative builds the program, takes its picture, and opens its window
// whenever the person asks, until the run ends.
func (m *Manager) serveNative(ctx context.Context, r *run, env []string, out *os.File, command func(string) (*tree, error)) error {
	report := func(s State) {
		s.RunID, s.Owner = r.req.RunID, r.req.Owner
		m.Report(s)
	}
	native := r.plan.native
	if native.Build != "" {
		report(State{Status: StatusInstalling})
		t, err := command(native.Build)
		if err != nil {
			return err
		}
		last := ""
		if err := m.finish(ctx, t, out, func() {
			if line := lastLine(tail(out.Name(), 4<<10)); line != last {
				last = line
				report(State{Status: StatusInstalling, Detail: line})
			}
		}); err != nil {
			return err
		}
	}
	program, err := native.path(r.code())
	if err != nil {
		return failure{reason: ReasonNoProgram, detail: err.Error()}
	}

	expires := time.Now().Add(m.Limits.Life)
	var (
		window                     *tree
		windowOut                  *os.File
		windowDone                 <-chan struct{}
		windowReason, windowDetail string
		pictureDetail              string
	)
	say := func(picture []byte) {
		s := State{Status: StatusRunning, ExpiresAt: expires, Reason: windowReason, Detail: windowDetail, Picture: picture}
		if s.Reason == "" && pictureDetail != "" {
			s.Reason, s.Detail = ReasonPicture, pictureDetail
		}
		report(s)
	}
	say(nil)

	type shotResult struct {
		picture []byte
		err     error
	}
	shots := make(chan shotResult, 1)
	shotCtx, endShot := context.WithCancel(ctx)
	var shot sync.WaitGroup
	if len(native.PictureArgs) > 0 {
		shot.Go(func() {
			picture, err := m.nativePicture(shotCtx, r, program, env)
			shots <- shotResult{picture, err}
		})
	}
	defer func() {
		endShot()
		shot.Wait()
	}()

	closeWindow := func() {
		if window == nil {
			return
		}
		if !window.stop() {
			m.logger.Warn("branch run: some processes could not be stopped", "run_id", r.req.RunID)
		}
		window.close()
		_ = windowOut.Close()
		window, windowDone = nil, nil
	}
	defer closeWindow()
	openWindow := func() error {
		file, err := os.OpenFile(filepath.Join(r.dir, windowLog), os.O_CREATE|os.O_WRONLY|os.O_APPEND|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		cmd := exec.Command(program, native.Args...)
		cmd.Dir, cmd.Stdout, cmd.Stderr = r.code(), file, file
		cmd.Env = append(withMarker(env, r.token+windowSuffix), displayEnv()...)
		t, err := startWindow(cmd, r.token+windowSuffix, m.Limits)
		if err != nil {
			_ = file.Close()
			return err
		}
		window, windowOut, windowDone = t, file, t.done
		return nil
	}
	// lookAtWindow notices that the window was closed, and that the program
	// went over a limit, which ends the run.
	lookAtWindow := func() error {
		if window == nil {
			return nil
		}
		err := m.check(window, windowOut)
		var over failure
		switch {
		case err == nil:
			return nil
		case errors.As(err, &over) && over.reason != ReasonExited:
			if over.detail == "" {
				over.detail = excerpt(tail(windowOut.Name(), 8<<10))
			}
			return over
		}
		<-window.done
		crashed := window.err
		closeWindow()
		windowReason, windowDetail = "", ""
		if crashed != nil {
			windowReason = ReasonProgram
			windowDetail = excerpt(tail(filepath.Join(r.dir, windowLog), 8<<10) + "\n" + crashed.Error())
		}
		say(nil)
		return nil
	}

	m.mu.Lock()
	r.opens = make(chan chan error)
	opens := r.opens
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		r.opens = nil
		m.mu.Unlock()
	}()
	watch := time.NewTicker(watchEvery)
	defer watch.Stop()
	life := time.NewTimer(time.Until(expires))
	defer life.Stop()
	for {
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-life.C:
			r.cancel(stopReason(ReasonExpired))
		case answer := <-opens:
			// It may have been closed a moment ago.
			if err := lookAtWindow(); err != nil {
				answer <- ErrNotLive
				return err
			}
			if window != nil {
				answer <- nil
				continue
			}
			windowReason, windowDetail = ReasonWindowOpen, ""
			err := openWindow()
			if err != nil {
				windowReason, windowDetail = ReasonProgram, excerpt(err.Error())
				err = errors.New(ReasonProgram)
			}
			say(nil)
			answer <- err
		case <-windowDone:
			// What it started may live on; the next looks see to that.
			windowDone = nil
			if err := lookAtWindow(); err != nil {
				return err
			}
		case <-watch.C:
			if err := lookAtWindow(); err != nil {
				return err
			}
		case got := <-shots:
			if ctx.Err() != nil {
				continue
			}
			if got.err != nil {
				pictureDetail = excerpt(got.err.Error())
			}
			say(got.picture)
		}
	}
}

// nativePicture has the program draw its picture, without a window.
func (m *Manager) nativePicture(ctx context.Context, r *run, program string, env []string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, nativeShotTimeout)
	defer cancel()
	file := filepath.Join(r.dir, "picture.png")
	out, err := os.OpenFile(filepath.Join(r.dir, pictureLog), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	defer out.Close()
	args := make([]string, 0, len(r.plan.native.PictureArgs))
	for _, arg := range r.plan.native.PictureArgs {
		args = append(args, strings.ReplaceAll(arg, pictureToken, file))
	}
	cmd := exec.Command(program, args...)
	cmd.Dir, cmd.Env, cmd.Stdout, cmd.Stderr = r.code(), withMarker(env, r.token+shotSuffix), out, out
	t, err := startTree(cmd, r.token+shotSuffix, m.Limits)
	if err != nil {
		return nil, err
	}
	defer t.close()
	defer t.stop()
	failed := func(why string) error {
		return errors.New(strings.TrimSpace(tail(out.Name(), 8<<10) + "\n" + why))
	}
	select {
	case <-t.done:
	case <-ctx.Done():
		return nil, failed("no picture within " + nativeShotTimeout.String())
	}
	if t.err != nil {
		return nil, failed(t.err.Error())
	}
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxPictureFile {
		return nil, failed("the program wrote no picture")
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	picture, err := cardPicture(raw)
	if err != nil {
		return nil, failed(err.Error())
	}
	return picture, nil
}

// cardPicture makes a program's picture as small as a card needs it.
func cardPicture(raw []byte) ([]byte, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("the picture is not a PNG or JPEG: %w", err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > maxPicturePixels {
		return nil, fmt.Errorf("the picture is too large: %dx%d", cfg.Width, cfg.Height)
	}
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("the picture is broken: %w", err)
	}
	width, height := cfg.Width, cfg.Height
	if width > maxPictureWidth {
		width, height = maxPictureWidth, max(1, height*maxPictureWidth/width)
	}
	// JPEG has no transparency: what shows through becomes black.
	small := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(small, small.Bounds(), image.Black, image.Point{}, draw.Src)
	draw.CatmullRom.Scale(small, small.Bounds(), src, src.Bounds(), draw.Over, nil)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, small, &jpeg.Options{Quality: 80}); err != nil {
		return nil, err
	}
	if buf.Len() > maxShotBytes {
		return nil, errors.New("the picture is too large")
	}
	return buf.Bytes(), nil
}

// lastLine is the newest line of some output, as progress to show.
func lastLine(s string) string {
	s = strings.TrimSpace(ansiRE.ReplaceAllString(s, ""))
	if i := strings.LastIndexAny(s, "\r\n"); i >= 0 {
		s = strings.TrimSpace(s[i+1:])
	}
	if runes := []rune(s); len(runes) > maxProgressRunes {
		s = string(runes[:maxProgressRunes])
	}
	return s
}
