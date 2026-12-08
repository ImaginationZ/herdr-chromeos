//go:build js && wasm

package main

// Helpers for the network components' calls from Settings > Network
// (app/network.ts): the same tailnet device, tunnels and Xray that This
// computer's shell drives, read and changed through the same methods.

import "syscall/js"

// anyList is a list of strings as js.ValueOf takes it.
func anyList(s []string) []any {
	out := make([]any, len(s))
	for i, v := range s {
		out[i] = v
	}
	return out
}

// jsArg is the i-th argument when it is a string, else "".
func jsArg(a []js.Value, i int) string {
	if i < len(a) && a[i].Type() == js.TypeString {
		return a[i].String()
	}
	return ""
}

// optString is o[key] when it is a string, else "".
func optString(o js.Value, key string) string {
	if o.Type() != js.TypeObject {
		return ""
	}
	if v := o.Get(key); v.Type() == js.TypeString {
		return v.String()
	}
	return ""
}
