package e2e

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"herdr-chromeos/spike/networks/xray/bench"
)

var (
	wasmPath     = flag.String("wasm", "", "the spike's wasm; empty skips the browser case")
	wasmExecPath = flag.String("wasmexec", "", "wasm_exec.js of the Go that built it")
)

// TestBrowser runs every client in Chromium: Xray-core's (TLS, uTLS,
// REALITY, WebSocket) over the relay that stands in for Direct Sockets, and
// minivless over TLS (relay) and over the browser's own WebSocket.
func TestBrowser(t *testing.T) {
	bin := os.Getenv("CHROME_BIN")
	if *wasmPath == "" || bin == "" {
		t.Skip("needs -wasm, -wasmexec and CHROME_BIN")
	}
	w := newWorld(t)
	base := map[string]any{"relay": w.relay, "uuid": w.uuid, "target": w.sshAddr, "user": "herdr", "hostKey": w.hostKey, "command": "hc connect", "bulkMiB": "16"}
	cases := map[string]map[string]any{}
	add := func(name string, kv map[string]any) {
		c := map[string]any{}
		for k, v := range base {
			c[k] = v
		}
		for k, v := range kv {
			c[k] = v
		}
		cases[name] = c
	}
	for name, cfg := range w.clients(t) {
		add("xray-core "+name, map[string]any{"mode": "xray", "config": base64.StdEncoding.EncodeToString(cfg)})
	}
	add("minivless tls", map[string]any{"mode": "mini-tls", "server": fmt.Sprintf("127.0.0.1:%d", w.tlsPort), "serverName": "vless.test", "pin": w.certSHA256})
	add("minivless ws", map[string]any{"mode": "mini-ws", "wsURL": fmt.Sprintf("ws://127.0.0.1:%d/vl", w.wsPort)})

	mux := http.NewServeMux()
	mux.HandleFunc("/page.html", func(rw http.ResponseWriter, r *http.Request) { http.ServeFile(rw, r, "page.html") })
	mux.HandleFunc("/spike.wasm", func(rw http.ResponseWriter, r *http.Request) { http.ServeFile(rw, r, *wasmPath) })
	mux.HandleFunc("/wasm_exec.js", func(rw http.ResponseWriter, r *http.Request) { http.ServeFile(rw, r, *wasmExecPath) })
	mux.HandleFunc("/client-key", func(rw http.ResponseWriter, r *http.Request) { rw.Write(w.clientPEM) })
	mux.HandleFunc("/cases", func(rw http.ResponseWriter, r *http.Request) { json.NewEncoder(rw).Encode(cases) })
	srv := httptest.NewServer(mux)
	defer srv.Close()

	opts := append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(bin), chromedp.Flag("headless", "new"), chromedp.Flag("no-sandbox", true))
	alloc, cancelAlloc := chromedp.NewExecAllocator(t.Context(), opts...)
	defer cancelAlloc()
	browser, cancelBrowser := chromedp.NewContext(alloc)
	defer cancelBrowser()
	ctx, cancel := context.WithTimeout(browser, 120*time.Second)
	defer cancel()
	var done bool
	var results map[string]map[string]any
	var errs map[string]string
	var b map[string]float64
	var inst, mem float64
	if err := chromedp.Run(ctx,
		chromedp.Navigate(srv.URL+"/page.html"),
		chromedp.Poll("window.spike && window.spike.done", &done, chromedp.WithPollingTimeout(110*time.Second)),
		chromedp.Evaluate("window.spike.results", &results),
		chromedp.Evaluate("window.spike.errors", &errs),
		chromedp.Evaluate("window.spike.bench", &b),
		chromedp.Evaluate("window.spike.instantiateMs || 0", &inst),
		chromedp.Evaluate("window.spike.wasmMemoryMB || 0", &mem),
	); err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(cases))
	for n := range cases {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if e, ok := errs[n]; ok {
			t.Errorf("%s: %s", n, e)
			continue
		}
		r := results[n]
		if !strings.HasPrefix(fmt.Sprint(r["output"]), "ran: hc connect") {
			t.Errorf("%s: %v", n, r)
			continue
		}
		t.Logf("%-22s ok: %v", n, r)
	}
	if e, ok := errs["page"]; ok {
		t.Fatal(e)
	}
	t.Logf("instantiate %v ms, wasm memory %v MB", inst, mem)
	t.Logf("ciphers in Chromium's wasm: %v", b)
	t.Logf("ciphers native, for scale: %v", bench.Run())
}
