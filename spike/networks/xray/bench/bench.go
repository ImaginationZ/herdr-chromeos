// Package bench times the ciphers the three transports spend their CPU on,
// in whatever Go runs it (native or js/wasm, single-threaded there):
// AES-128-GCM (TLS), ChaCha20-Poly1305 (WireGuard, Tailscale, TLS without
// AES hardware) on 1400-byte packets, and X25519 (each handshake).
package bench

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"time"

	"golang.org/x/crypto/chacha20poly1305"
)

func seal(a cipher.AEAD, d time.Duration) float64 {
	pkt := make([]byte, 1400)
	nonce := make([]byte, a.NonceSize())
	dst := make([]byte, 0, len(pkt)+a.Overhead())
	n := 0
	start := time.Now()
	for time.Since(start) < d {
		for i := 0; i < 64; i++ {
			a.Seal(dst[:0], nonce, pkt, nil)
		}
		n += 64 * len(pkt)
	}
	return float64(n) / time.Since(start).Seconds() / 1e6
}

// Run returns MB/s for each AEAD and X25519 operations per second.
func Run() map[string]any {
	key := make([]byte, 32)
	block, _ := aes.NewCipher(key[:16])
	gcm, _ := cipher.NewGCM(block)
	cc, _ := chacha20poly1305.New(key)
	priv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	peer, _ := ecdh.X25519().GenerateKey(rand.Reader)
	n := 0
	start := time.Now()
	for time.Since(start) < time.Second {
		priv.ECDH(peer.PublicKey())
		n++
	}
	return map[string]any{
		"aes128gcmMBps":        seal(gcm, time.Second),
		"chacha20poly1305MBps": seal(cc, time.Second),
		"x25519PerSec":         float64(n) / time.Since(start).Seconds(),
	}
}
