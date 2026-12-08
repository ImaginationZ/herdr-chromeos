//go:build js && wasm && !herdr_xray

package main

// A build without Xray (scripts/variants.mjs): herdrSsh.xray is undefined,
// and This computer's shell has no xray command. A ProxyCommand to a
// loopback proxy still dials it (herdrSsh.proxy), and finds nothing there.

import (
	"syscall/js"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
)

func xrayObject() js.Value { return js.Undefined() }

func (h *jsHost) Xray() shell.Xray { return nil }
