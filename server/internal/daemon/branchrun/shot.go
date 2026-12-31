package branchrun

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// Pictures of a result are taken by a browser that is already on the computer,
// without a window and with an empty profile, so nothing the person is signed
// in to can show up in one.

// ErrNoBrowser means the computer has no browser that can take a picture.
var ErrNoBrowser = errors.New("no_browser")

const (
	shotTimeout  = 40 * time.Second
	shotLoadWait = 20 * time.Second
	// shotSettle lets a page draw after it has loaded.
	shotSettle   = 1200 * time.Millisecond
	maxShotBytes = 1536 << 10
)

// Shot describes a picture: the size of the window and of the result.
type Shot struct {
	Width, Height int
	Scale         float64
}

var cardShot = Shot{Width: 1280, Height: 800, Scale: 0.5}

func findBrowser() (string, bool) {
	var names, paths []string
	switch runtime.GOOS {
	case "darwin":
		for _, app := range []string{"Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"} {
			paths = append(paths, "/Applications/"+app+".app/Contents/MacOS/"+app)
		}
	case "windows":
		for _, root := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LocalAppData")} {
			if root != "" {
				paths = append(paths,
					filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe"),
					filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
			}
		}
	default:
		names = []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"}
	}
	for _, name := range names {
		if path, err := exec.LookPath(name); err == nil {
			return path, true
		}
	}
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			return path, true
		}
	}
	return "", false
}

// takeShot returns a JPEG of the page at url. dir is scratch space.
func takeShot(ctx context.Context, browser, url, dir string, env []string, token string, shot Shot) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, shotTimeout)
	defer cancel()
	profile, err := os.MkdirTemp(dir, "browser-")
	if err != nil {
		return nil, err
	}
	defer removeAll(profile)
	cmd := exec.Command(browser, "--headless=new", "--remote-debugging-port=0", "--user-data-dir="+profile,
		"--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
		"--disable-background-networking", "--disable-component-update", "--mute-audio", "--hide-scrollbars",
		"--deny-permission-prompts", "about:blank")
	cmd.Env = withMarker(env, token)
	t, err := startTree(cmd, token, DefaultLimits)
	if err != nil {
		return nil, fmt.Errorf("start the browser: %w", err)
	}
	defer t.close()
	defer t.stop()

	endpoint, err := devToolsAddress(ctx, filepath.Join(profile, "DevToolsActivePort"), t)
	if err != nil {
		return nil, err
	}
	conn, _, err := websocket.DefaultDialer.DialContext(ctx, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("reach the browser: %w", err)
	}
	defer conn.Close()
	conn.SetReadLimit(16 << 20)
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	return (&devTools{conn: conn}).capture(url, shot)
}

func devToolsAddress(ctx context.Context, file string, t *tree) (string, error) {
	for {
		if data, err := os.ReadFile(file); err == nil {
			if port, path, ok := strings.Cut(strings.TrimSpace(string(data)), "\n"); ok {
				return "ws://127.0.0.1:" + strings.TrimSpace(port) + strings.TrimSpace(path), nil
			}
		}
		select {
		case <-ctx.Done():
			return "", errors.New("the browser did not start in time")
		case <-t.done:
			return "", errors.New("the browser closed at once")
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// devTools speaks just enough of the DevTools protocol for one picture.
type devTools struct {
	conn    *websocket.Conn
	id      int
	session string
	loaded  bool
}

type devToolsMessage struct {
	ID     int             `json:"id"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func (d *devTools) call(method string, params map[string]any, out any) error {
	d.id++
	msg := map[string]any{"id": d.id, "method": method, "params": params}
	if d.session != "" {
		msg["sessionId"] = d.session
	}
	if err := d.conn.WriteJSON(msg); err != nil {
		return err
	}
	for {
		var in devToolsMessage
		if err := d.conn.ReadJSON(&in); err != nil {
			return err
		}
		d.loaded = d.loaded || in.Method == "Page.loadEventFired"
		if in.ID != d.id {
			continue
		}
		if in.Error != nil {
			return fmt.Errorf("%s: %s", method, in.Error.Message)
		}
		if out == nil {
			return nil
		}
		return json.Unmarshal(in.Result, out)
	}
}

func (d *devTools) capture(url string, shot Shot) ([]byte, error) {
	var target struct {
		TargetID string `json:"targetId"`
	}
	if err := d.call("Target.createTarget", map[string]any{"url": "about:blank"}, &target); err != nil {
		return nil, err
	}
	var attached struct {
		SessionID string `json:"sessionId"`
	}
	if err := d.call("Target.attachToTarget", map[string]any{"targetId": target.TargetID, "flatten": true}, &attached); err != nil {
		return nil, err
	}
	d.session = attached.SessionID
	if err := d.call("Emulation.setDeviceMetricsOverride", map[string]any{
		"width": shot.Width, "height": shot.Height, "deviceScaleFactor": 1, "mobile": false,
	}, nil); err != nil {
		return nil, err
	}
	if err := d.call("Page.enable", map[string]any{}, nil); err != nil {
		return nil, err
	}
	var nav struct {
		ErrorText string `json:"errorText"`
	}
	if err := d.call("Page.navigate", map[string]any{"url": url}, &nav); err != nil {
		return nil, err
	}
	if nav.ErrorText != "" {
		return nil, fmt.Errorf("the page did not open: %s", nav.ErrorText)
	}
	// Asking for something trivial reads the events that arrived meanwhile.
	for deadline := time.Now().Add(shotLoadWait); !d.loaded && time.Now().Before(deadline); {
		time.Sleep(150 * time.Millisecond)
		if err := d.call("Page.getNavigationHistory", map[string]any{}, nil); err != nil {
			return nil, err
		}
	}
	time.Sleep(shotSettle)
	var picture struct {
		Data string `json:"data"`
	}
	if err := d.call("Page.captureScreenshot", map[string]any{
		"format": "jpeg", "quality": 72,
		"clip": map[string]any{"x": 0, "y": 0, "width": shot.Width, "height": shot.Height, "scale": shot.Scale},
	}, &picture); err != nil {
		return nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(picture.Data)
	if err != nil {
		return nil, err
	}
	if len(raw) > maxShotBytes {
		return nil, errors.New("the picture is too large")
	}
	return raw, nil
}

// removeAll deletes a scratch folder. Windows lets go of the files of a process
// a moment after it ended.
func removeAll(dir string) {
	for n := range 20 {
		if os.RemoveAll(dir) == nil {
			return
		}
		if n == 0 {
			// Some tools leave read-only folders, such as Go's module cache.
			// WalkDir does not follow links, so only folders in dir change.
			_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
				if err == nil && d.IsDir() {
					_ = os.Chmod(path, 0o700)
				}
				return nil
			})
		}
		time.Sleep(100 * time.Millisecond)
	}
}
