// Package xclient is Xray-core as a VLESS client for the app's SSH: an
// instance with one outbound (VLESS over TCP with TLS or REALITY, or over
// WebSocket), and Dial, which returns a net.Conn through it for go/sshlink.
//
// It imports only the features such an outbound needs, not infra/conf (the
// JSON loader, which links every protocol): the instance is made from a
// core.Config in protobuf, which the e2e test builds from JSON natively. The
// app would build that core.Config itself from a vless:// link.
package xclient

import (
	"context"
	"fmt"
	"net"
	"strconv"

	xnet "github.com/xtls/xray-core/common/net"
	"github.com/xtls/xray-core/core"
	"google.golang.org/protobuf/proto"

	// The features a VLESS outbound config refers to.
	_ "github.com/xtls/xray-core/app/dispatcher"
	_ "github.com/xtls/xray-core/app/log"
	_ "github.com/xtls/xray-core/app/policy"
	_ "github.com/xtls/xray-core/app/proxyman/inbound"
	_ "github.com/xtls/xray-core/app/proxyman/outbound"
	_ "github.com/xtls/xray-core/proxy/vless/outbound"
	_ "github.com/xtls/xray-core/transport/internet/reality"
	_ "github.com/xtls/xray-core/transport/internet/tcp"
	_ "github.com/xtls/xray-core/transport/internet/tls"
	_ "github.com/xtls/xray-core/transport/internet/websocket"
)

// Client is a started Xray instance.
type Client struct{ x *core.Instance }

// New starts an instance from a protobuf core.Config.
func New(config []byte) (*Client, error) {
	var c core.Config
	if err := proto.Unmarshal(config, &c); err != nil {
		return nil, fmt.Errorf("xclient: config: %w", err)
	}
	x, err := core.New(&c)
	if err != nil {
		return nil, fmt.Errorf("xclient: %w", err)
	}
	if err := x.Start(); err != nil {
		return nil, fmt.Errorf("xclient: start: %w", err)
	}
	return &Client{x}, nil
}

// Dial opens a TCP stream to address (host:port, as the server resolves it)
// through the outbound.
func (c *Client) Dial(ctx context.Context, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	p, err := strconv.Atoi(port)
	if err != nil {
		return nil, err
	}
	return core.Dial(ctx, c.x, xnet.TCPDestination(xnet.ParseAddress(host), xnet.Port(p)))
}

// Close stops the instance.
func (c *Client) Close() error { return c.x.Close() }
