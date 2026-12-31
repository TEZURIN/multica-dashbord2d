//go:build !windows

package branchrun

import "bytes"

func containsMarker(env []byte, token string) bool {
	return token != "" && bytes.Contains(env, []byte("\x00"+runMarkerEnv+"="+token+"\x00")) ||
		token != "" && bytes.HasPrefix(env, []byte(runMarkerEnv+"="+token+"\x00"))
}
