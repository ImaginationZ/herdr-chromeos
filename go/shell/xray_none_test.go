//go:build !herdr_xray

package shell

import "testing"

// A build without Xray has no xray command; a ProxyCommand to a loopback
// proxy finds nothing there.
func TestXrayNotBuilt(t *testing.T) {
	h := newHost(t)
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("xray status\r")
	r.wait("sh: xray: command not found")
}
