//go:build !herdr_tailscale

package shell

import "testing"

// A build without Tailscale has no tailscale command.
func TestTailscaleNotBuilt(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("tailscale status\r")
	r.wait("sh: tailscale: command not found")
}
