//go:build !herdr_wireguard

package shell

import "testing"

// A build without WireGuard has no wg-quick or wg command.
func TestWireGuardNotBuilt(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("wg-quick up wg0; wg show\r")
	r.wait("sh: wg-quick: command not found")
	r.wait("sh: wg: command not found")
}
