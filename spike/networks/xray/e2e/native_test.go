// Package e2e checks the VLESS clients against an Xray server run in-process
// from the same module, with go/sshlink on top: natively here, in Chromium
// in browser_test.go. No real server, no real user ID.
package e2e

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"sort"
	"testing"
	"time"

	"herdr-chromeos/spike/networks/xray/minivless"
	"herdr-chromeos/spike/networks/xray/xclient"
)

func TestNative(t *testing.T) {
	w := newWorld(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	want := "ran: hc connect\n"

	clients := w.clients(t)
	names := make([]string, 0, len(clients))
	for n := range clients {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, name := range names {
		t.Run("xray-core "+name, func(t *testing.T) {
			c, err := xclient.New(clients[name])
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			start := time.Now()
			conn, err := c.Dial(ctx, w.sshAddr)
			if err != nil {
				t.Fatal(err)
			}
			out, err := w.sshExec(ctx, conn)
			if err != nil || out != want {
				t.Fatalf("got %q, %v", out, err)
			}
			t.Logf("ssh exec through VLESS (%s) in %v", name, time.Since(start).Round(time.Millisecond))
		})
	}

	id, _ := minivless.ParseUUID(w.uuid)
	t.Run("minivless tls", func(t *testing.T) {
		tcp, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", w.tlsPort))
		if err != nil {
			t.Fatal(err)
		}
		conn, err := minivless.DialTLS(ctx, tcp, w.pinnedTLS(), id, w.sshAddr)
		if err != nil {
			t.Fatal(err)
		}
		if out, err := w.sshExec(ctx, conn); err != nil || out != want {
			t.Fatalf("got %q, %v", out, err)
		}
	})
	t.Run("minivless ws", func(t *testing.T) {
		conn, err := minivless.DialWebSocket(ctx, fmt.Sprintf("ws://127.0.0.1:%d/vl", w.wsPort), id, w.sshAddr)
		if err != nil {
			t.Fatal(err)
		}
		if out, err := w.sshExec(ctx, conn); err != nil || out != want {
			t.Fatalf("got %q, %v", out, err)
		}
	})
	t.Run("minivless wrong user ID", func(t *testing.T) {
		bad, _ := minivless.ParseUUID("00000000-0000-0000-0000-000000000000")
		conn, err := minivless.DialWebSocket(ctx, fmt.Sprintf("ws://127.0.0.1:%d/vl", w.wsPort), bad, w.sshAddr)
		if err != nil {
			t.Fatal(err)
		}
		_, err = w.sshExec(ctx, conn)
		if err == nil {
			t.Fatal("an unknown user ID reached the SSH server")
		}
		t.Logf("unknown user ID: %v", err)
	})
}

// pinnedTLS checks the server's certificate by its SHA-256, as Xray's
// pinnedPeerCertSha256 does.
func (w *world) pinnedTLS() *tls.Config {
	return &tls.Config{ServerName: "vless.test", InsecureSkipVerify: true, MinVersion: tls.VersionTLS13,
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			if len(raw) == 0 {
				return errors.New("no certificate")
			}
			s := sha256.Sum256(raw[0])
			if hex.EncodeToString(s[:]) != w.certSHA256 {
				return errors.New("certificate not the pinned one")
			}
			return nil
		}}
}
