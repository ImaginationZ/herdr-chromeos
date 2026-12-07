// Command tstags prints the build tags Tailscale's own wasm is built with
// (cmd/tsconnect's wasmbuild.Tags: about 80 features left out, among them
// UDP to peers, Tailscale SSH and Taildrop), for build:ssh's -tags.
package main

import (
	"fmt"

	"tailscale.com/cmd/tsconnect/wasmbuild"
)

func main() { fmt.Println(wasmbuild.Tags()) }
