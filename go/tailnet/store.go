package tailnet

import (
	"encoding/json"
	"sync"

	"tailscale.com/ipn"
)

// Store is the device's state (its machine key, node key and prefs), in
// memory, with every change handed to save so the caller keeps it (the app's
// IndexedDB: secrets of the device key's kind, kept across updates).
type Store struct {
	mu   sync.Mutex
	data map[ipn.StateKey][]byte
	save func(key string, value []byte) // nil value: removed
}

// NewStore starts from what the caller kept; save may be nil.
func NewStore(kept map[string][]byte, save func(key string, value []byte)) *Store {
	s := &Store{data: map[ipn.StateKey][]byte{}, save: save}
	for k, v := range kept {
		s.data[ipn.StateKey(k)] = append([]byte(nil), v...)
	}
	return s
}

// ReadState is ipn.StateStore's.
func (s *Store) ReadState(id ipn.StateKey) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.data[id]
	if !ok {
		return nil, ipn.ErrStateNotExist
	}
	return append([]byte(nil), v...), nil
}

// WriteState is ipn.StateStore's.
func (s *Store) WriteState(id ipn.StateKey, bs []byte) error {
	s.mu.Lock()
	s.data[id] = append([]byte(nil), bs...)
	save := s.save
	s.mu.Unlock()
	if save != nil {
		save(string(id), append([]byte(nil), bs...))
	}
	return nil
}

func (s *Store) String() string { return "tailnet.Store" }

// clear forgets the device (after a logout): the next Up joins as a new one.
func (s *Store) clear() {
	s.mu.Lock()
	keys := make([]ipn.StateKey, 0, len(s.data))
	for k := range s.data {
		keys = append(keys, k)
	}
	s.data = map[ipn.StateKey][]byte{}
	save := s.save
	s.mu.Unlock()
	if save != nil {
		for _, k := range keys {
			save(string(k), nil)
		}
	}
}

// prefs are the current profile's, as ipnlocal writes them.
func (s *Store) prefs() (p struct {
	WantRunning bool
	Hostname    string
	ControlURL  string
}, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.data[ipn.CurrentProfileStateKey]
	if len(cur) == 0 {
		return p, false
	}
	raw, found := s.data[ipn.StateKey(cur)]
	if !found {
		return p, false
	}
	if json.Unmarshal(raw, &p) != nil {
		return p, false
	}
	return p, true
}

func (s *Store) hasProfile() bool {
	_, ok := s.prefs()
	return ok
}

func (s *Store) wantRunning() bool {
	p, ok := s.prefs()
	return ok && p.WantRunning
}

func (s *Store) hostname() string {
	p, _ := s.prefs()
	return p.Hostname
}

// setWantRunning marks a device not running as down, so it does not start
// again by itself (Down before its node started this session).
func (s *Store) setWantRunning(want bool) {
	s.mu.Lock()
	cur := s.data[ipn.CurrentProfileStateKey]
	raw, ok := s.data[ipn.StateKey(cur)]
	s.mu.Unlock()
	if len(cur) == 0 || !ok {
		return
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return
	}
	m["WantRunning"] = want
	b, err := json.Marshal(m)
	if err != nil {
		return
	}
	s.WriteState(ipn.StateKey(cur), b)
}
