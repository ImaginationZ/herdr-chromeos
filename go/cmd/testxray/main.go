// Command testxray is an Xray server on loopback for the app's tests
// (go/xray/xraytest, from the same Xray-core the app builds): VLESS over TLS
// with a self-signed certificate, over REALITY, and over REALITY with
// Vision, each with a freedom outbound to loopback. Its user ID and keys are
// made at each start.
//
// It prints one JSON line, the client configs a test writes to the app's
// ~/.config/xray/config.json with a SOCKS inbound on -socks and an HTTP one
// on -http, by kind:
//
//	{"tls": {...}, "reality": {...}, "vision": {...}}
//
// and runs until its stdin closes.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"

	"github.com/ImaginationZ/herdr-chromeos/go/xray/xraytest"
)

func main() {
	socks := flag.Int("socks", 10808, "the SOCKS inbound's port in the client configs")
	http := flag.Int("http", 0, "the HTTP inbound's port in the client configs (0: none)")
	flag.Parse()
	// Xray's own log goes to stderr: stdout is the one JSON line.
	stdout := os.Stdout
	os.Stdout = os.Stderr
	s, err := xraytest.Start()
	if err != nil {
		log.Fatal(err)
	}
	defer s.Close()
	out := map[string]json.RawMessage{}
	for _, kind := range []string{"tls", "reality", "vision"} {
		out[kind] = s.ClientConfig(kind, *socks, *http)
	}
	line, _ := json.Marshal(out)
	fmt.Fprintln(stdout, string(line))
	io.Copy(io.Discard, os.Stdin)
}
