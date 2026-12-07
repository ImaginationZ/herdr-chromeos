//go:build js && wasm && !herdr_tailscale

package main

// A build without Tailscale (scripts/variants.mjs): herdrSsh.tailnet is
// undefined, so the page dials every host with its carrier (app/tailnet.ts),
// and This computer's shell has no tailscale command.

import (
	"syscall/js"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
)

func tailnetObject() js.Value { return js.Undefined() }

func (h *jsHost) Tailnet() shell.Tailnet { return nil }
