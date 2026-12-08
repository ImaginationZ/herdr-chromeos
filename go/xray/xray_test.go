package xray

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
	"github.com/ImaginationZ/herdr-chromeos/go/xray/xraytest"
	xnet "github.com/xtls/xray-core/common/net"
)

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// echo answers each line with "echo: <line>".
func echo(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				s := bufio.NewScanner(c)
				for s.Scan() {
					fmt.Fprintf(c, "echo: %s\n", s.Text())
				}
			}()
		}
	}()
	return l.Addr().(*net.TCPAddr).Port
}

func roundTrip(t *testing.T, c net.Conn, line string) {
	t.Helper()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	fmt.Fprintf(c, "%s\n", line)
	got, err := bufio.NewReader(c).ReadString('\n')
	if err != nil || got != "echo: "+line+"\n" {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestCheckListensOnLoopbackOnly(t *testing.T) {
	cfg := func(listen string) []byte {
		l := ""
		if listen != "-" {
			l = fmt.Sprintf(`"listen": %q, `, listen)
		}
		return []byte(fmt.Sprintf(`{"inbounds": [{"tag": "in", %s"port": 10808, "protocol": "socks"}], "outbounds": [{"protocol": "freedom"}]}`, l))
	}
	for _, listen := range []string{"127.0.0.1"} {
		p, err := Check(cfg(listen))
		if err != nil || len(p.Warnings) != 0 || p.Inbounds[0].Address != "127.0.0.1:10808" {
			t.Fatalf("%s: %+v %v", listen, p, err)
		}
	}
	for _, listen := range []string{"-", "0.0.0.0", "::", "::1", "localhost"} {
		p, err := Check(cfg(listen))
		if err != nil || len(p.Warnings) != 1 || !strings.Contains(p.Warnings[0], "listens on 127.0.0.1 here") || p.Inbounds[0].Address != "127.0.0.1:10808" {
			t.Fatalf("%s: %+v %v", listen, p, err)
		}
	}
	for _, listen := range []string{"192.168.1.2", "10.0.0.1", "/run/xray.sock", "@xray"} {
		if _, err := Check(cfg(listen)); err == nil || !strings.Contains(err.Error(), "this app listens on loopback only") {
			t.Fatalf("%s: %v", listen, err)
		}
	}
	if _, err := Check([]byte(`{"inbounds": [`)); err == nil {
		t.Fatal("a broken config passed")
	}
	// Comments, as Xray's own loader takes them.
	if _, err := Check([]byte("// a client\n{\"outbounds\": [{\"protocol\": \"freedom\"}]}")); err != nil {
		t.Fatal(err)
	}
}

// Xray's outbound reaches the server through Options.Dial, with each
// security a client's config.json may name; the app's ssh reaches the SOCKS
// and HTTP inbounds with nc's ProxyCommand (go/proxydial), and a real
// listener given by Options.Listen is joined to the inbound.
func TestThroughAServer(t *testing.T) {
	srv, err := xraytest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	target := echo(t)

	var dials atomic.Int32
	var listened sync.Map // the inbound's port → the real listener's
	s := New(Options{
		Dial: func(ctx context.Context, host string, port int) (net.Conn, error) {
			dials.Add(1)
			var d net.Dialer
			return d.DialContext(ctx, "tcp", net.JoinHostPort(host, fmt.Sprint(port)))
		},
		Listen: func(port int, accept func(net.Conn)) (io.Closer, error) {
			l, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				return nil, err
			}
			listened.Store(port, l.Addr().(*net.TCPAddr).Port)
			go func() {
				for {
					c, err := l.Accept()
					if err != nil {
						return
					}
					accept(c)
				}
			}()
			return l, nil
		},
	})
	t.Cleanup(func() {
		if t.Failed() {
			t.Log(strings.Join(s.Log(0), "\n"))
		}
	})
	for _, kind := range []string{"tls", "reality", "vision"} {
		t.Run(kind, func(t *testing.T) {
			socks, http := freePort(t), freePort(t)
			st, err := s.Up("/home/herdr-chromeos/.config/xray/config.json", srv.ClientConfig(kind, socks, http))
			if err != nil {
				t.Fatal(err)
			}
			if !st.Running || len(st.Inbounds) != 2 || st.Inbounds[0].Listener != "listening" || st.Inbounds[1].Address != fmt.Sprintf("127.0.0.1:%d", http) {
				t.Fatalf("status %+v", st)
			}
			before := dials.Load()
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			for _, p := range []proxydial.Proxy{{Kind: "socks5", Port: socks}, {Kind: "http", Port: http}} {
				c, err := proxydial.Dial(ctx, p, "127.0.0.1", target)
				if err != nil {
					t.Fatalf("%s: %v", p.Kind, err)
				}
				roundTrip(t, c, kind+" by "+p.Kind)
				c.Close()
			}
			if dials.Load() == before {
				t.Fatal("Xray's outbound did not dial through Options.Dial")
			}
			// What ChromeOS's proxy setting would reach: the real listener.
			real, _ := listened.Load(socks)
			c, err := proxydial.Dial(ctx, proxydial.Proxy{Kind: "socks5", Port: real.(int)}, "localhost", target)
			if err != nil {
				t.Fatal(err)
			}
			roundTrip(t, c, "through the loopback listener")
			c.Close()
		})
	}
	if log := strings.Join(s.Log(0), "\n"); !strings.Contains(log, "app: Xray 26.11.9 started from /home/herdr-chromeos/.config/xray/config.json") {
		t.Fatalf("log:\n%s", log)
	}
	if err := s.Down(); err != nil {
		t.Fatal(err)
	}
	if s.Status().Running || s.Down() != ErrNotUp {
		t.Fatal("still up")
	}
}

// An outbound the server refuses (a wrong user ID) never reaches the target.
func TestWrongUser(t *testing.T) {
	srv, err := xraytest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	target := echo(t)
	s := New(Options{})
	socks := freePort(t)
	cfg := strings.Replace(string(srv.ClientConfig("tls", socks, 0)), srv.UUID, "00000000-0000-4000-8000-000000000000", 1)
	if _, err := s.Up("config.json", []byte(cfg)); err != nil {
		t.Fatal(err)
	}
	defer s.Down()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := proxydial.Dial(ctx, proxydial.Proxy{Kind: "socks5", Port: socks}, "127.0.0.1", target)
	if err == nil {
		c.SetDeadline(time.Now().Add(5 * time.Second))
		fmt.Fprintf(c, "hello\n")
		if b, err := bufio.NewReader(c).ReadString('\n'); err == nil {
			t.Fatalf("reached the target: %q", b)
		}
		c.Close()
	}
}

// TestGeoFilesLeftOut: a geoip: rule needs geoip.dat, which the app has not
// got, so the config does not start (docs/xray.md, What it leaves out).
func TestGeoFilesLeftOut(t *testing.T) {
	t.Setenv("XRAY_LOCATION_ASSET", t.TempDir())
	s := New(Options{})
	_, err := s.Up("geo.json", []byte(`{"outbounds": [{"protocol": "freedom", "tag": "direct"}],
		"routing": {"rules": [{"ip": ["geoip:private"], "outboundTag": "direct"}]}}`))
	if err == nil {
		s.Down()
		t.Fatal("a geoip: rule started without geoip.dat")
	}
	t.Log(err)
}

func TestDialerTCPOnly(t *testing.T) {
	_, err := dialer{func(context.Context, string, int) (net.Conn, error) { return nil, nil }}.Dial(context.Background(), nil, xnet.UDPDestination(xnet.LocalHostIP, xnet.Port(53)), nil)
	if err == nil || !strings.Contains(err.Error(), "no UDP") {
		t.Fatal(err)
	}
}
