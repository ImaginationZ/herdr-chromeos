// Command tags prints the build tags cmd/tsconnect builds its wasm with, as
// its build does (wasmbuild.Tags), so build.sh can use the same ones.
package main

import (
	"fmt"

	"tailscale.com/cmd/tsconnect/wasmbuild"
)

func main() { fmt.Println(wasmbuild.Tags()) }
