package branchrun

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// runMarkerEnv is set on everything a run starts. It proves a process belongs
// to the run even after it left the run's session.
const runMarkerEnv = "MULTICA_BRANCH_RUN"

// passedEnv is all that a run gets from the daemon's own environment: how to
// find and start programs, and the language. Everything else stays behind,
// because a person's environment is where tokens live.
var passedEnv = map[string]bool{
	"PATH": true, "LANG": true, "LANGUAGE": true, "LC_ALL": true, "LC_CTYPE": true, "TZ": true,
	"SSL_CERT_FILE": true, "SSL_CERT_DIR": true, "NODE_EXTRA_CA_CERTS": true,
	// Where version managers keep their toolchains.
	"VOLTA_HOME": true, "NVM_DIR": true, "NVM_HOME": true, "NVM_SYMLINK": true, "FNM_DIR": true,
	"PYENV_ROOT": true, "RBENV_ROOT": true, "ASDF_DIR": true, "ASDF_DATA_DIR": true, "MISE_DATA_DIR": true,
	"JAVA_HOME": true, "GOROOT": true, "RUSTUP_HOME": true,
	// Windows needs these to start any program.
	"SYSTEMROOT": true, "SYSTEMDRIVE": true, "WINDIR": true, "COMSPEC": true, "PATHEXT": true, "OS": true,
	"NUMBER_OF_PROCESSORS": true, "PROCESSOR_ARCHITECTURE": true, "PROGRAMFILES": true, "PROGRAMFILES(X86)": true,
	"PROGRAMW6432": true, "PROGRAMDATA": true, "COMMONPROGRAMFILES": true, "ALLUSERSPROFILE": true,
}

// runEnv is the environment of a run's commands. home is a scratch folder that
// stands in for the person's, so tools do not pick up saved logins; cache is
// kept between runs of the same repository.
func runEnv(base []string, home, cache, token string, port int) ([]string, error) {
	tmp := filepath.Join(home, "tmp")
	for _, dir := range []string{tmp, cache} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
	}
	out := make([]string, 0, 48)
	hasRustup := false
	realHome := ""
	for _, kv := range base {
		key, value, ok := strings.Cut(kv, "=")
		if !ok || key == "" {
			continue
		}
		name := key
		if runtime.GOOS == "windows" {
			name = strings.ToUpper(key)
		}
		if name == "HOME" || name == "USERPROFILE" {
			realHome = value
		}
		if passedEnv[name] {
			out = append(out, kv)
			hasRustup = hasRustup || name == "RUSTUP_HOME"
		}
	}
	// rustup looks for its toolchains in the home folder by default.
	if dir := filepath.Join(realHome, ".rustup"); !hasRustup && realHome != "" {
		if _, err := os.Stat(dir); err == nil {
			out = append(out, "RUSTUP_HOME="+dir)
		}
	}
	set := func(key, value string) { out = append(out, key+"="+value) }
	set("HOME", home)
	set("TMPDIR", tmp)
	set("XDG_CACHE_HOME", cache)
	set("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	set("XDG_DATA_HOME", filepath.Join(cache, "share"))
	if runtime.GOOS == "windows" {
		set("USERPROFILE", home)
		set("APPDATA", filepath.Join(home, "AppData", "Roaming"))
		set("LOCALAPPDATA", filepath.Join(cache, "AppData"))
		set("TEMP", tmp)
		set("TMP", tmp)
	}
	set("npm_config_cache", filepath.Join(cache, "npm"))
	set("npm_config_store_dir", filepath.Join(cache, "pnpm"))
	set("YARN_CACHE_FOLDER", filepath.Join(cache, "yarn"))
	set("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
	set("NO_UPDATE_NOTIFIER", "1")
	set("NEXT_TELEMETRY_DISABLED", "1")
	set("BROWSER", "none")
	set("PORT", fmt.Sprint(port))
	set("HOST", "127.0.0.1")
	set("HOSTNAME", "127.0.0.1")
	set("MULTICA_PORT", fmt.Sprint(port))
	set("MULTICA_HOST", "localhost")
	set(runMarkerEnv, token)
	return out, nil
}

// withMarker is env with another run marker in place of its own.
func withMarker(env []string, token string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if !strings.HasPrefix(kv, runMarkerEnv+"=") {
			out = append(out, kv)
		}
	}
	return append(out, runMarkerEnv+"="+token)
}

// expandPort writes the port into a command for a shell that does not know
// $PORT. A POSIX shell expands it itself.
func expandPort(command string, port int) string {
	if runtime.GOOS != "windows" {
		return command
	}
	p := fmt.Sprint(port)
	return strings.NewReplacer("${PORT}", p, "$PORT", p, "%PORT%", p).Replace(command)
}
