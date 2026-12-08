// Command testwireguard is a WireGuard peer on loopback for the app's tests:
// wireguard-go with its own netstack at 10.9.0.1, listening for WireGuard on
// a UDP port of 127.0.0.1, its port 22 forwarded to an SSH server given with
// -ssh (the tests' testsshd), and a DNS server on its port 53 that answers
// -name with 10.9.0.1. Its key is made at start.
//
// It prints one JSON line, {"endpoint", "publicKey", "address", "name"},
// then reads the app's public key from a line of stdin, prints "ready", and
// runs until its stdin closes.
package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"strings"

	"golang.org/x/crypto/curve25519"
	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

func main() {
	sshAddr := flag.String("ssh", "", "the SSH server the peer's port 22 forwards to")
	name := flag.String("name", "wgpeer.wg.test", "the name the peer's DNS server answers with its address")
	verbose := flag.Bool("v", false, "log wireguard-go's own lines to stderr")
	flag.Parse()
	if *sshAddr == "" {
		log.Fatal("testwireguard: -ssh host:port is needed")
	}
	var priv [32]byte
	rand.Read(priv[:])
	priv[0] &= 248
	priv[31] = (priv[31] & 127) | 64
	pub, _ := curve25519.X25519(priv[:], curve25519.Basepoint)

	addr := netip.MustParseAddr("10.9.0.1")
	tdev, tnet, err := netstack.CreateNetTUN([]netip.Addr{addr}, nil, 1420)
	if err != nil {
		log.Fatal(err)
	}
	level := device.LogLevelError
	if *verbose {
		level = device.LogLevelVerbose
	}
	dev := device.NewDevice(tdev, conn.NewDefaultBind(), device.NewLogger(level, "testwireguard: "))
	l, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	port := l.LocalAddr().(*net.UDPAddr).Port
	l.Close()
	if err := dev.IpcSet(fmt.Sprintf("private_key=%x\nlisten_port=%d\n", priv[:], port)); err != nil {
		log.Fatal(err)
	}
	if err := dev.Up(); err != nil {
		log.Fatal(err)
	}
	defer dev.Close()

	ln, err := tnet.ListenTCPAddrPort(netip.AddrPortFrom(addr, 22))
	if err != nil {
		log.Fatal(err)
	}
	go forward(ln, *sshAddr)
	dns, err := tnet.ListenUDPAddrPort(netip.AddrPortFrom(addr, 53))
	if err != nil {
		log.Fatal(err)
	}
	go serveDNS(dns, strings.TrimSuffix(*name, ".")+".", addr)

	world, _ := json.Marshal(map[string]string{
		"endpoint": fmt.Sprintf("127.0.0.1:%d", port), "publicKey": base64.StdEncoding.EncodeToString(pub),
		"address": addr.String(), "name": *name,
	})
	fmt.Printf("%s\n", world)
	in := bufio.NewReader(os.Stdin)
	line, err := in.ReadString('\n')
	if err != nil {
		log.Fatal("testwireguard: no public key on stdin")
	}
	client, err := base64.StdEncoding.DecodeString(strings.TrimSpace(line))
	if err != nil || len(client) != 32 {
		log.Fatalf("testwireguard: %q is not a WireGuard key", strings.TrimSpace(line))
	}
	if err := dev.IpcSet(fmt.Sprintf("public_key=%x\nallowed_ip=10.9.0.0/24\n", client)); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("ready\n")
	io.Copy(io.Discard, in)
}

// forward copies each connection to the tunnel's port 22 to the SSH server.
func forward(ln net.Listener, to string) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			s, err := net.Dial("tcp", to)
			if err != nil {
				return
			}
			defer s.Close()
			go io.Copy(s, c)
			io.Copy(c, s)
		}()
	}
}

// serveDNS answers A queries for name with addr, and any other name with NXDOMAIN.
func serveDNS(c net.PacketConn, name string, addr netip.Addr) {
	buf := make([]byte, 1500)
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return
		}
		var p dnsmessage.Parser
		h, err := p.Start(buf[:n])
		if err != nil {
			continue
		}
		q, err := p.Question()
		if err != nil {
			continue
		}
		known := strings.EqualFold(q.Name.String(), name)
		rcode := dnsmessage.RCodeSuccess
		if !known {
			rcode = dnsmessage.RCodeNameError
		}
		b := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: h.ID, Response: true, Authoritative: true, RCode: rcode})
		b.StartQuestions()
		b.Question(q)
		if known && q.Type == dnsmessage.TypeA {
			b.StartAnswers()
			b.AResource(dnsmessage.ResourceHeader{Name: q.Name, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: addr.As4()})
		}
		out, err := b.Finish()
		if err == nil {
			c.WriteTo(out, from)
		}
	}
}
