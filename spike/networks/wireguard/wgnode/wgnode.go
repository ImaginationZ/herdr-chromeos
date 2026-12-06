// Package wgnode is a WireGuard tunnel in the page: wireguard-go's device
// with its tun/netstack (gVisor's TCP/IP in Go, no TUN), one peer, and Dial,
// which returns a net.Conn to an address inside the tunnel for go/sshlink.
//
// The UDP socket is the caller's: a Datagrams (one connected socket to the
// peer's endpoint), which the app would back with Direct Sockets' UDPSocket
// and the spike backs with a real UDP socket or a WebSocket relay.
package wgnode

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net"
	"net/netip"
	"strings"

	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// Config is one tunnel with one peer, as a wg-quick file's [Interface] and
// [Peer] would give it.
type Config struct {
	PrivateKey string     // base64, as wg genkey prints it
	Address    netip.Addr // the tunnel address of this end
	PeerKey    string     // the peer's public key, base64
	AllowedIPs []string   // what goes to the peer, such as 10.0.0.0/24
	KeepAlive  int        // PersistentKeepalive in seconds; 0: off
	Socket     Datagrams  // the UDP socket to the peer's endpoint
	MTU        int        // 0: 1420
	Logf       func(string, ...any)
}

// Node is a running tunnel.
type Node struct {
	dev  *device.Device
	tnet *netstack.Net
}

func hexKey(b64 string) (string, error) {
	b, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(b) != 32 {
		return "", fmt.Errorf("wgnode: not a WireGuard key")
	}
	return hex.EncodeToString(b), nil
}

// Start brings the tunnel up. WireGuard has no session to wait for: the
// handshake runs with the first packet.
func Start(cfg Config) (*Node, error) {
	mtu := cfg.MTU
	if mtu == 0 {
		mtu = 1420
	}
	tdev, tnet, err := netstack.CreateNetTUN([]netip.Addr{cfg.Address}, nil, mtu)
	if err != nil {
		return nil, err
	}
	logf := cfg.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	dev := device.NewDevice(tdev, newBind(cfg.Socket), &device.Logger{Verbosef: logf, Errorf: logf})
	priv, err := hexKey(cfg.PrivateKey)
	if err != nil {
		return nil, err
	}
	pub, err := hexKey(cfg.PeerKey)
	if err != nil {
		return nil, err
	}
	var uapi strings.Builder
	fmt.Fprintf(&uapi, "private_key=%s\npublic_key=%s\nendpoint=%s\n", priv, pub, peerEndpoint)
	for _, a := range cfg.AllowedIPs {
		fmt.Fprintf(&uapi, "allowed_ip=%s\n", a)
	}
	if cfg.KeepAlive > 0 {
		fmt.Fprintf(&uapi, "persistent_keepalive_interval=%d\n", cfg.KeepAlive)
	}
	if err := dev.IpcSet(uapi.String()); err != nil {
		dev.Close()
		return nil, fmt.Errorf("wgnode: %w", err)
	}
	if err := dev.Up(); err != nil {
		dev.Close()
		return nil, err
	}
	return &Node{dev: dev, tnet: tnet}, nil
}

// Dial opens a TCP connection to an address inside the tunnel.
func (n *Node) Dial(ctx context.Context, address string) (net.Conn, error) {
	return n.tnet.DialContext(ctx, "tcp", address)
}

// Close takes the tunnel down.
func (n *Node) Close() { n.dev.Close() }
