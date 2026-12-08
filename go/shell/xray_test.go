//go:build herdr_xray

package shell

import (
	"net"
	"strconv"
	"strings"
	"testing"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"github.com/ImaginationZ/herdr-chromeos/go/xray"
	"github.com/ImaginationZ/herdr-chromeos/go/xray/xraytest"
)

// serviceXray is go/xray as the shell sees it, as go/wasm/xray.go has it
// (with nothing kept).
type serviceXray struct{ s *xray.Service }

func (x serviceXray) Up(path string, config []byte) (XrayStatus, error) {
	st, err := x.s.Up(path, config)
	return xrayStatusOf(st), err
}
func (x serviceXray) Down() error                  { return x.s.Down() }
func (x serviceXray) Status() XrayStatus           { return xrayStatusOf(x.s.Status()) }
func (x serviceXray) Log(n int) []string           { return x.s.Log(n) }
func (x serviceXray) Version() []string            { return xray.Version() }
func (x serviceXray) Follow(f func(string)) func() { return x.s.Follow(f) }
func (x serviceXray) Check(config []byte) ([]string, error) {
	p, err := xray.Check(config)
	if err != nil {
		return nil, err
	}
	return p.Warnings, nil
}
func (x serviceXray) Run(path string, config []byte) (func(), error) {
	if _, err := x.s.Up(path, config); err != nil {
		return nil, err
	}
	return func() { x.s.Down() }, nil
}

func xrayStatusOf(st xray.Status) XrayStatus {
	out := XrayStatus{Running: st.Running, Config: st.Config, Since: st.Since, Warnings: st.Warnings}
	for _, in := range st.Inbounds {
		out.Inbounds = append(out.Inbounds, XrayInbound{Tag: in.Tag, Protocol: in.Protocol, Address: in.Address, Listener: in.Listener})
	}
	return out
}

// proxied is the fake host with a ProxyCommand on its one Host.
type proxied struct {
	*fakeHost
	proxy *proxydial.Proxy
}

func (p proxied) Resolve(target string) (Resolved, error) {
	r, err := p.fakeHost.Resolve(target)
	r.Proxy = p.proxy
	return r, err
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// As the owner would: a client's config.json in ~/.config/xray, xray up, and
// ssh to a Host whose ProxyCommand is nc to its SOCKS inbound, through a
// REALITY server.
func TestXray(t *testing.T) {
	srv, err := xraytest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	h := newHost(t)
	h.xr = serviceXray{xray.New(xray.Options{})}
	d := startSshd(t, "", "", h.signer.PublicKey())
	h.addr = d.addr
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = sshlink.Fingerprint(d.hostKey.PublicKey())
	socks, http := freePort(t), freePort(t)
	h.files[home+"/.config/xray/config.json"] = string(srv.ClientConfig("reality", socks, http))
	h.files[home+"/bad.json"] = `{"inbounds": [{"listen": "192.168.1.5", "port": 1080, "protocol": "socks"}]}`
	r := run(t, proxied{h, &proxydial.Proxy{Kind: "socks5", Port: socks}})
	r.wait("\x1b[0m $ ")

	r.typed("xray status; echo status $?\r")
	r.wait("Xray is not running.\r\nstatus 3\r\n")
	r.typed("xray test -c ~/.config/xray/config.json; xray test -c bad.json; xray up -c missing.json\r")
	r.wait("Configuration OK.\r\n")
	r.wait("xray test: ~/bad.json: inbound socks (inbound 1) listens on 192.168.1.5: this app listens on loopback only; set \"listen\": \"127.0.0.1\"\r\n")
	r.wait("xray up: missing.json: No such file or directory\r\n")
	r.typed("xray up\r")
	r.wait("INBOUND   PROTOCOL   LISTENS ON")
	r.wait("socks     socks      127.0.0.1:" + strconv.Itoa(socks) + "   -\r\nhttp      http       127.0.0.1:" + strconv.Itoa(http))
	r.typed("xray status\r")
	r.wait("from ~/.config/xray/config.json.\r\n")

	// ssh through it: nc's ProxyCommand to the SOCKS inbound, then REALITY to the server, then the sshd.
	r.typed("ssh box uptime\r")
	r.wait("ran uptime")
	r.typed("xray log -n 200\r")
	r.wait("proxy/vless/outbound: tunneling request to tcp:127.0.0.1:" + d.addr[strings.LastIndex(d.addr, ":")+1:])
	r.typed("xray version\r")
	r.wait("Xray 26.11.9 (Xray, Penetrates Everything.)")

	r.typed("xray down; xray status; ssh box uptime\r")
	r.wait("Xray is not running.\r\n")
	r.wait("ssh: connect to host 127.0.0.1 port " + d.addr[strings.LastIndex(d.addr, ":")+1:] + " through ProxyCommand's socks5 proxy at 127.0.0.1:" + strconv.Itoa(socks))
	r.typed("xray down; xray bogus\r")
	r.wait("xray down: xray is not running (xray up)\r\nxray: unknown command \"bogus\"\r\n")
}

func TestXrayNone(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("xray status\r")
	r.wait("xray: this app has no Xray here\r\n")
}
