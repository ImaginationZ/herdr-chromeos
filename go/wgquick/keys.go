package wgquick

import (
	"crypto/rand"

	"golang.org/x/crypto/curve25519"
)

// GenKey is a new private key, as `wg genkey` makes it: 32 random bytes,
// clamped for Curve25519.
func GenKey() (Key, error) {
	var k Key
	if _, err := rand.Read(k[:]); err != nil {
		return k, err
	}
	k[0] &= 248
	k[31] = (k[31] & 127) | 64
	return k, nil
}

// GenPSK is a new preshared key, as `wg genpsk` makes it: 32 random bytes.
func GenPSK() (Key, error) {
	var k Key
	_, err := rand.Read(k[:])
	return k, err
}

// PublicKey is the public key of a private one, as `wg pubkey` prints it.
func (k Key) PublicKey() Key {
	var pub Key
	p, err := curve25519.X25519(k[:], curve25519.Basepoint)
	if err == nil {
		copy(pub[:], p)
	}
	return pub
}
