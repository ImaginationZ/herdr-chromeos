//go:build js && wasm && !herdr_wireguard

package main

// A build without WireGuard (scripts/variants.mjs): herdrSsh.wireguard is
// undefined, so the page dials every host as before (app/wireguard.ts),
// and This computer's shell has no wg-quick or wg command.

import (
	"syscall/js"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
)

func wireguardObject() js.Value { return js.Undefined() }

func (h *jsHost) WireGuard() shell.WireGuard { return nil }
