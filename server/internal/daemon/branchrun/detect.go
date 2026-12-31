package branchrun

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"

	"github.com/multica-ai/multica/server/internal/daemon/localenv"
)

// What a plan was read from.
const (
	SourceDeclared = "declared" // .multica/environments.toml
	SourcePackage  = "package"  // package.json
	SourceStatic   = "static"   // a folder with an index.html, served as files
	SourceEdited   = "edited"   // a command the person wrote
	SourceNative   = "native"   // the [native] table of .multica/environments.toml
	SourceNone     = "none"     // nothing found; the person has to say
)

// Plan is what would run for a checkout, as the person is shown it.
type Plan struct {
	Source string `json:"source"`
	// Install and Start are shell commands run in the checkout's root. Both are
	// empty for a static folder, which the daemon serves itself.
	Install string `json:"install"`
	Start   string `json:"start"`
	// StaticDir is the folder a static plan serves, relative to the root.
	StaticDir string `json:"static_dir"`
	// Picture is how a native program draws its picture, as it is shown. Install
	// is its build and Start what opens its window.
	Picture string `json:"picture,omitempty"`
	// Scripts are the project's own named scripts, which Install and Start may
	// call. "npm run dev" says nothing about what runs; these do.
	Scripts map[string]string `json:"scripts"`
	// ScriptsHash changes when any part of the plan does, so an approval given
	// for one does not cover another.
	ScriptsHash string `json:"scripts_hash"`

	native nativeProgram
	// problem is why the plan cannot be used.
	problem error
}

type packageJSON struct {
	Scripts         map[string]string `json:"scripts"`
	Dependencies    map[string]any    `json:"dependencies"`
	DevDependencies map[string]any    `json:"devDependencies"`
}

const maxManifestBytes = 1 << 20

// Detect reads how the project in root is started. It runs nothing.
func Detect(root string) Plan {
	pkg, hasPackage := readPackage(root)
	plan := Plan{Source: SourceNone, Scripts: map[string]string{}}
	if hasPackage && pkg.Scripts != nil {
		plan.Scripts = pkg.Scripts
	}
	switch {
	case detectNative(root, &plan):
	case detectDeclared(root, &plan):
	case hasPackage && detectPackage(root, pkg, &plan):
	case detectStatic(root, &plan):
	}
	parts := map[string]string{"source": plan.Source, "install": plan.Install, "start": plan.Start, "dir": plan.StaticDir}
	for name, script := range plan.Scripts {
		parts["script "+name] = script
	}
	if plan.Source == SourceNative {
		parts["native"] = plan.native.hashPart()
	}
	plan.ScriptsHash = hashParts(parts)
	return plan
}

func hashParts(parts map[string]string) string {
	raw, _ := json.Marshal(parts) // object keys are written in order
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// detectDeclared uses the repository's own environments file. Its commands are
// written for a POSIX shell, so Windows goes on to the other ways.
func detectDeclared(root string, plan *Plan) bool {
	if runtime.GOOS == "windows" {
		return false
	}
	data, ok := readInside(root, localenv.ConfigPath)
	if !ok {
		return false
	}
	cfg, err := localenv.ParseConfig(data)
	if err != nil {
		return false
	}
	names := cfg.Names()
	sort.SliceStable(names, func(i, j int) bool { return names[i] == "web" && names[j] != "web" })
	for _, name := range names {
		if def := cfg.Environments[name]; def.URL != "" {
			plan.Source, plan.Start = SourceDeclared, def.Start
			return true
		}
	}
	return false
}

func detectPackage(root string, pkg packageJSON, plan *Plan) bool {
	script := ""
	for _, name := range []string{"dev", "start", "serve", "preview"} {
		if strings.TrimSpace(pkg.Scripts[name]) != "" {
			script = name
			break
		}
	}
	if script == "" {
		return false
	}
	manager, install := packageManager(root)
	plan.Source = SourcePackage
	if len(pkg.Dependencies)+len(pkg.DevDependencies) > 0 {
		plan.Install = install
	}
	plan.Start = manager + " run " + script
	if args := portArgs(pkg.Scripts[script]); args != "" {
		if manager == "npm" {
			plan.Start += " --"
		}
		plan.Start += " " + args
	}
	return true
}

func packageManager(root string) (name, install string) {
	has := func(file string) bool {
		_, err := os.Lstat(filepath.Join(root, file))
		return err == nil
	}
	switch {
	case has("pnpm-lock.yaml"):
		return "pnpm", "pnpm install --frozen-lockfile"
	case has("yarn.lock"):
		return "yarn", "yarn install"
	case has("bun.lock"), has("bun.lockb"):
		return "bun", "bun install --frozen-lockfile"
	case has("package-lock.json"):
		return "npm", "npm ci"
	}
	return "npm", "npm install"
}

var wordRE = regexp.MustCompile(`[A-Za-z0-9@/_-]+`)

// portArgs returns the arguments that put a known dev server on the given port
// of this computer only. Extra arguments land on the script's last command, so
// that one decides. Others are expected to follow PORT and HOST.
func portArgs(script string) string {
	last := script
	for _, sep := range []string{"&&", "||", ";", "|", "&"} {
		if i := strings.LastIndex(last, sep); i >= 0 {
			last = last[i+len(sep):]
		}
	}
	words := wordRE.FindAllString(last, -1)
	if slices.Contains(words, "--port") || slices.Contains(words, "-p") {
		// Two ports would confuse most of these; the person can edit the command.
		return ""
	}
	for i, word := range words {
		switch filepath.Base(word) {
		case "vite":
			if i+1 < len(words) && words[i+1] == "build" {
				return ""
			}
			return "--host 127.0.0.1 --port $PORT --strictPort"
		case "next":
			return "-H 127.0.0.1 -p $PORT"
		case "webpack":
			if i+1 >= len(words) || words[i+1] != "serve" {
				return ""
			}
			return "--host 127.0.0.1 --port $PORT"
		case "astro", "webpack-dev-server", "nuxt", "nuxi", "ng":
			return "--host 127.0.0.1 --port $PORT"
		}
	}
	return ""
}

func detectStatic(root string, plan *Plan) bool {
	checkout, err := os.OpenRoot(root)
	if err != nil {
		return false
	}
	defer checkout.Close()
	for _, dir := range []string{"", "public", "site", "docs", "dist"} {
		info, err := checkout.Lstat(filepath.Join(dir, "index.html"))
		if err == nil && info.Mode().IsRegular() {
			plan.Source, plan.StaticDir = SourceStatic, dir
			return true
		}
	}
	return false
}

func readPackage(root string) (packageJSON, bool) {
	data, ok := readInside(root, "package.json")
	if !ok {
		return packageJSON{}, false
	}
	var pkg packageJSON
	if json.Unmarshal(data, &pkg) != nil {
		return packageJSON{}, false
	}
	return pkg, true
}

// readInside reads a file of the checkout, never one a symlink in it points at
// outside.
func readInside(root, name string) ([]byte, bool) {
	dir, err := os.OpenRoot(root)
	if err != nil {
		return nil, false
	}
	defer dir.Close()
	info, err := dir.Stat(filepath.FromSlash(name))
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxManifestBytes {
		return nil, false
	}
	data, err := dir.ReadFile(filepath.FromSlash(name))
	return data, err == nil
}
