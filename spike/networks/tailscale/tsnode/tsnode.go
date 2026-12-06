// Package tsnode is a tailnet node in the page, as cmd/tsconnect's wasm builds
// one (tailscale.com/cmd/tsconnect/wasm, BSD-3; this follows its newIPN):
// a userspace WireGuard engine, gVisor's netstack and an ipnlocal backend,
// with no TUN, no LocalAPI socket and no log upload. Its one job for the
// app is Dial: a net.Conn to a tailnet address, which go/sshlink takes as it
// takes a Direct Sockets connection.
//
// The same code builds natively (the e2e test's native case) and for
// js/wasm (../wasm).
package tsnode

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"time"

	"tailscale.com/control/controlclient"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/net/netns"
	"tailscale.com/net/tsdial"
	"tailscale.com/tsd"
	"tailscale.com/types/logger"
	"tailscale.com/types/logid"
	"tailscale.com/wgengine"
	"tailscale.com/wgengine/netstack"
)

// Config is one node.
type Config struct {
	ControlURL string         // the coordination server; "" is Tailscale's
	AuthKey    string         // only needed while the store holds no node
	Hostname   string         // the device's name in the tailnet
	Store      ipn.StateStore // the node's keys and prefs, kept by the caller
	Ephemeral  bool           // the device leaves the tailnet when it goes offline
	Logf       logger.Logf    // nil: discard
}

// Node is a running tailnet node.
type Node struct {
	lb     *ipnlocal.LocalBackend
	dialer *tsdial.Dialer
	ns     *netstack.Impl
	eng    wgengine.Engine
}

// ErrNeedsLogin is returned by WaitRunning when the coordination server
// wants an interactive login: no auth key, or one it refused.
var ErrNeedsLogin = errors.New("tsnode: the node needs a login (an auth key)")

// Start brings the node up; WaitRunning tells when it has joined.
func Start(cfg Config) (*Node, error) {
	logf := cfg.Logf
	if logf == nil {
		logf = logger.Discard
	}
	if cfg.Store == nil {
		return nil, errors.New("tsnode: no state store")
	}
	netns.SetEnabled(false)

	sys := tsd.NewSystem()
	sys.Set(cfg.Store)
	dialer := &tsdial.Dialer{Logf: logf}
	dialer.SetBus(sys.Bus.Get())
	eng, err := wgengine.NewUserspaceEngine(logf, wgengine.Config{
		Dialer:        dialer,
		SetSubsystem:  sys.Set,
		ControlKnobs:  sys.ControlKnobs(),
		HealthTracker: sys.HealthTracker.Get(),
		ExtraRootCAs:  sys.ExtraRootCAs,
		Metrics:       sys.UserMetricsRegistry(),
		EventBus:      sys.Bus.Get(),
	})
	if err != nil {
		return nil, fmt.Errorf("tsnode: engine: %w", err)
	}
	sys.Set(eng)

	ns, err := netstack.Create(logf, sys.Tun.Get(), eng, sys.MagicSock.Get(), dialer, sys.DNSManager.Get(), sys.ProxyMapper())
	if err != nil {
		eng.Close()
		return nil, fmt.Errorf("tsnode: netstack: %w", err)
	}
	ns.SetMetricsRegistry(sys.UserMetricsRegistry())
	sys.Set(ns)
	ns.ProcessLocalIPs = true
	ns.ProcessSubnets = true
	// Every tailnet address goes through netstack: the page has no TUN.
	dialer.UseNetstackForIP = func(netip.Addr) bool { return true }
	dialer.NetstackDialTCP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextTCP(ctx, dst)
		if err != nil {
			return nil, err // not a typed nil
		}
		return c, nil
	}
	dialer.NetstackDialUDP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextUDP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return c, nil
	}
	sys.NetstackRouter.Set(true)
	sys.Tun.Get().Start()

	priv, err := logid.NewPrivateID()
	if err != nil {
		return nil, err
	}
	flags := controlclient.LoginDefault
	if cfg.Ephemeral {
		flags = controlclient.LoginEphemeral
	}
	lb, err := ipnlocal.NewLocalBackend(logf, priv.Public(), sys, flags)
	if err != nil {
		ns.Close()
		eng.Close()
		return nil, fmt.Errorf("tsnode: backend: %w", err)
	}
	if err := ns.Start(lb); err != nil {
		lb.Shutdown()
		return nil, fmt.Errorf("tsnode: netstack start: %w", err)
	}
	err = lb.Start(ipn.Options{
		UpdatePrefs: &ipn.Prefs{
			ControlURL:  cfg.ControlURL,
			WantRunning: true,
			Hostname:    cfg.Hostname,
		},
		AuthKey: cfg.AuthKey,
	})
	if err != nil {
		lb.Shutdown()
		return nil, fmt.Errorf("tsnode: start: %w", err)
	}
	// As tsnet does: a node with no state starts in NeedsLogin, and the auth
	// key is used by a login. With no key, a login would give a URL to sign
	// in at (BrowseToURL); the spike stops at NeedsLogin instead.
	if lb.State() == ipn.NeedsLogin && cfg.AuthKey != "" {
		if err := lb.StartLoginInteractive(context.Background()); err != nil {
			lb.Shutdown()
			return nil, fmt.Errorf("tsnode: login: %w", err)
		}
	}
	return &Node{lb: lb, dialer: dialer, ns: ns, eng: eng}, nil
}

// State is the backend's state, such as Running or NeedsLogin.
func (n *Node) State() ipn.State { return n.lb.State() }

// Addresses are the node's own tailnet addresses, once Running.
func (n *Node) Addresses() []netip.Prefix {
	nm := n.lb.NetMapWithPeers()
	if nm == nil {
		return nil
	}
	return nm.GetAddresses().AsSlice()
}

// WaitRunning waits until the node has joined the tailnet. needsLoginAfter
// is how long NeedsLogin may last before it counts as final (it shows
// briefly while an auth key is being used).
func (n *Node) WaitRunning(ctx context.Context, needsLoginAfter time.Duration) error {
	var since time.Time
	t := time.NewTicker(50 * time.Millisecond)
	defer t.Stop()
	for {
		switch s := n.lb.State(); s {
		case ipn.Running:
			return nil
		case ipn.NeedsLogin, ipn.NeedsMachineAuth:
			if since.IsZero() {
				since = time.Now()
			} else if time.Since(since) > needsLoginAfter {
				if s == ipn.NeedsMachineAuth {
					return errors.New("tsnode: the device waits for an admin's approval")
				}
				return ErrNeedsLogin
			}
		default:
			since = time.Time{}
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("tsnode: still %v: %w", n.lb.State(), ctx.Err())
		case <-t.C:
		}
	}
}

// Dial opens a TCP connection to a tailnet address (an IP or a MagicDNS
// name, with a port) through netstack. The conn is what go/sshlink.Open
// takes.
func (n *Node) Dial(ctx context.Context, address string) (net.Conn, error) {
	return n.dialer.UserDial(ctx, "tcp", address)
}

// Close takes the node offline. Its state stays in the store.
func (n *Node) Close() {
	n.lb.Shutdown()
}
