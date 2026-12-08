package wgquick

import (
	"bufio"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

// Key is a WireGuard key: 32 bytes, base64 in a config file.
type Key [32]byte

// ParseKey reads a base64 key, as wg-quick's files and `wg genkey` write it.
func ParseKey(s string) (Key, error) {
	var k Key
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil || len(b) != len(k) {
		return k, errors.New("not a WireGuard key (44 characters of base64)")
	}
	copy(k[:], b)
	return k, nil
}

func (k Key) String() string { return base64.StdEncoding.EncodeToString(k[:]) }

// Config is one wg-quick file: its [Interface] and its [Peer] sections.
type Config struct {
	PrivateKey Key
	Addresses  []netip.Prefix // Address: this end's tunnel addresses
	DNS        []netip.Addr   // DNS: servers inside the tunnel
	Search     []string       // DNS entries that are not addresses: search domains
	MTU        int            // 0: DefaultMTU
	ListenPort int            // read and ignored: the app's sockets are connected to each peer
	Peers      []Peer
}

// Peer is one [Peer] section.
type Peer struct {
	PublicKey    Key
	PresharedKey *Key
	Endpoint     string // host:port, "" for none
	AllowedIPs   []netip.Prefix
	Keepalive    int // PersistentKeepalive in seconds; 0: off
}

// DefaultMTU is wg-quick's MTU for an endpoint over IPv4 with an
// ordinary 1500-byte link: 1500 minus 80.
const DefaultMTU = 1420

// Ignored are the [Interface] keys wg-quick reads that change only the
// laptop's own routing tables and hooks: the app has none of those, so
// they are read and left out, with a warning.
var Ignored = []string{"Table", "FwMark", "SaveConfig", "PreUp", "PostUp", "PreDown", "PostDown"}

// nameRE is wg-quick's rule for an interface name.
var nameRE = regexp.MustCompile(`^[a-zA-Z0-9_=+.-]{1,15}$`)

// ValidName tells whether name is a name wg-quick takes for an interface.
func ValidName(name string) bool { return nameRE.MatchString(name) }

// Parse reads a wg-quick file. warn gets each key it reads but does not use.
func Parse(text string, warn func(string)) (*Config, error) {
	if warn == nil {
		warn = func(string) {}
	}
	c := &Config{}
	var peer *Peer
	section := ""
	sc := bufio.NewScanner(strings.NewReader(text))
	line := 0
	seen := map[string]bool{}
	for sc.Scan() {
		line++
		s := sc.Text()
		if i := strings.IndexByte(s, '#'); i >= 0 {
			s = s[:i]
		}
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		fail := func(format string, a ...any) error {
			return fmt.Errorf("line %d: %s", line, fmt.Sprintf(format, a...))
		}
		if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
			switch strings.ToLower(strings.TrimSpace(s[1 : len(s)-1])) {
			case "interface":
				if seen["interface"] {
					return nil, fail("a second [Interface]")
				}
				seen["interface"] = true
				section, peer = "interface", nil
			case "peer":
				section = "peer"
				c.Peers = append(c.Peers, Peer{})
				peer = &c.Peers[len(c.Peers)-1]
			default:
				return nil, fail("unknown section %s", s)
			}
			continue
		}
		k, v, ok := strings.Cut(s, "=")
		if !ok {
			return nil, fail("not key = value: %q", s)
		}
		key, value := strings.ToLower(strings.TrimSpace(k)), strings.TrimSpace(v)
		switch section {
		case "":
			return nil, fail("%s before [Interface] or [Peer]", strings.TrimSpace(k))
		case "interface":
			switch key {
			case "privatekey":
				pk, err := ParseKey(value)
				if err != nil {
					return nil, fail("PrivateKey: %v", err)
				}
				c.PrivateKey = pk
				seen["privatekey"] = true
			case "address":
				for _, a := range list(value) {
					p, err := parsePrefix(a, false)
					if err != nil {
						return nil, fail("Address %q: %v", a, err)
					}
					c.Addresses = append(c.Addresses, p)
				}
			case "dns":
				for _, a := range list(value) {
					if ip, err := netip.ParseAddr(a); err == nil {
						c.DNS = append(c.DNS, ip.Unmap())
					} else {
						c.Search = append(c.Search, strings.TrimSuffix(a, "."))
					}
				}
			case "mtu":
				n, err := strconv.Atoi(value)
				if err != nil || n < 576 || n > 65535 {
					return nil, fail("MTU %q is not a number from 576 to 65535", value)
				}
				c.MTU = n
			case "listenport":
				n, err := strconv.Atoi(value)
				if err != nil || n < 0 || n > 65535 {
					return nil, fail("ListenPort %q is not a port", value)
				}
				c.ListenPort = n
			default:
				if ignored(key) {
					warn(fmt.Sprintf("line %d: %s is ignored here: the app has no routing tables or hooks of its own", line, strings.TrimSpace(k)))
					continue
				}
				return nil, fail("unknown key %s in [Interface]", strings.TrimSpace(k))
			}
		case "peer":
			switch key {
			case "publickey":
				pk, err := ParseKey(value)
				if err != nil {
					return nil, fail("PublicKey: %v", err)
				}
				peer.PublicKey = pk
			case "presharedkey":
				pk, err := ParseKey(value)
				if err != nil {
					return nil, fail("PresharedKey: %v", err)
				}
				peer.PresharedKey = &pk
			case "endpoint":
				host, port, err := net.SplitHostPort(value)
				if err != nil || host == "" {
					return nil, fail("Endpoint %q is not host:port", value)
				}
				if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
					return nil, fail("Endpoint %q has no port", value)
				}
				peer.Endpoint = net.JoinHostPort(host, port)
			case "allowedips":
				for _, a := range list(value) {
					p, err := parsePrefix(a, true)
					if err != nil {
						return nil, fail("AllowedIPs %q: %v", a, err)
					}
					peer.AllowedIPs = append(peer.AllowedIPs, p)
				}
			case "persistentkeepalive":
				if strings.EqualFold(value, "off") {
					peer.Keepalive = 0
					continue
				}
				n, err := strconv.Atoi(value)
				if err != nil || n < 0 || n > 65535 {
					return nil, fail("PersistentKeepalive %q is not a number of seconds", value)
				}
				peer.Keepalive = n
			default:
				return nil, fail("unknown key %s in [Peer]", strings.TrimSpace(k))
			}
		}
	}
	if !seen["interface"] {
		return nil, errors.New("no [Interface] section")
	}
	if !seen["privatekey"] {
		return nil, errors.New("[Interface] has no PrivateKey")
	}
	if len(c.Addresses) == 0 {
		return nil, errors.New("[Interface] has no Address")
	}
	for i, p := range c.Peers {
		if p.PublicKey == (Key{}) {
			return nil, fmt.Errorf("[Peer] %d has no PublicKey", i+1)
		}
	}
	return c, nil
}

func ignored(key string) bool {
	for _, k := range Ignored {
		if strings.EqualFold(k, key) {
			return true
		}
	}
	return false
}

func list(v string) []string {
	var out []string
	for _, s := range strings.Split(v, ",") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// parsePrefix takes an address with or without a prefix length; without
// one it is a single address (/32 or /128), as wg-quick takes it. For
// AllowedIPs the address is masked to its prefix, as wg shows it.
func parsePrefix(s string, mask bool) (netip.Prefix, error) {
	if !strings.Contains(s, "/") {
		ip, err := netip.ParseAddr(s)
		if err != nil {
			return netip.Prefix{}, errors.New("not an IP address")
		}
		ip = ip.Unmap()
		return netip.PrefixFrom(ip, ip.BitLen()), nil
	}
	p, err := netip.ParsePrefix(s)
	if err != nil {
		return netip.Prefix{}, errors.New("not an address with a prefix length")
	}
	if mask {
		p = p.Masked()
	}
	return p, nil
}
