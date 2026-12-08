// Command tstags prints the build tags the app builds Tailscale with, for
// build:ssh's -tags: Tailscale's own wasm's (cmd/tsconnect's
// wasmbuild.Tags: about 80 features left out, among them Tailscale SSH and
// Taildrop), but with UDP to peers and NAT traversal kept, for the direct
// paths over the page's UDP (go/tailnet/udp.go, patches/tailscale).
package main

import (
	"fmt"
	"slices"
	"strings"

	"tailscale.com/cmd/tsconnect/wasmbuild"
)

// kept are the features Tailscale's wasm leaves out and the app keeps.
var kept = []string{"ts_omit_udptransport", "ts_omit_nattraversal"}

func main() {
	tags := slices.DeleteFunc(strings.Split(wasmbuild.Tags(), ","), func(t string) bool { return slices.Contains(kept, t) })
	fmt.Println(strings.Join(tags, ","))
}
