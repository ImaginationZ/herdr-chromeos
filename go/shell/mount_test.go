package shell

import (
	"context"
	"sort"
	"strings"
	"sync"
	"testing"
)

// fakeMount is one picked folder (or file) in memory.
type fakeMount struct {
	label  string
	dir    bool
	access string
	files  map[string]string // relative path → bytes; "" for a file mount
	dirs   map[string]bool   // relative folders
}

// fakeMounts is ChromeOS's picker and File System Access, in memory.
type fakeMounts struct {
	mu      sync.Mutex
	mounts  map[string]*fakeMount
	next    *fakeMount // what the picker gives next; nil: the person cancels
	renames []string
}

func newMounts() *fakeMounts { return &fakeMounts{mounts: map[string]*fakeMount{}} }

func (m *fakeMounts) info(name string, f *fakeMount) Mount {
	return Mount{Name: name, Label: f.label, Dir: f.dir, Access: f.access}
}

func (m *fakeMounts) List() ([]Mount, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []Mount{}
	for n, f := range m.mounts {
		out = append(out, m.info(n, f))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (m *fakeMounts) Pick(name string) (Mount, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.next == nil {
		return Mount{}, ErrCancelled
	}
	f := m.next
	m.next = nil
	if name == "" {
		name = f.label
	}
	m.mounts[name] = f
	return m.info(name, f), nil
}

func (m *fakeMounts) Allow(name string) (Mount, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f := m.mounts[name]
	if f == nil {
		return Mount{}, ErrNoEntry
	}
	if f.access == "prompt" {
		f.access = "granted"
	}
	switch f.access {
	case "denied":
		return Mount{}, ErrRevoked
	case "gone":
		return Mount{}, ErrGone
	}
	return m.info(name, f), nil
}

func (m *fakeMounts) Unmount(name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.mounts[name] == nil {
		return ErrNoEntry
	}
	delete(m.mounts, name)
	return nil
}

// at is the mount p is in and the path in it, checked as File System Access checks a handle's permission.
func (m *fakeMounts) at(p string) (*fakeMount, string, error) {
	name, _ := mountOf(p)
	f := m.mounts[name]
	if f == nil {
		return nil, "", ErrNoEntry
	}
	switch f.access {
	case "granted":
	case "gone":
		return nil, "", ErrGone
	default:
		return nil, "", ErrRevoked
	}
	rel := strings.TrimPrefix(strings.TrimPrefix(p, MountRoot+"/"+name), "/")
	if !f.dir && rel != "" {
		return nil, "", ErrNotDir
	}
	return f, rel, nil
}

func (f *fakeMount) isDir(rel string) bool {
	if rel == "" {
		return f.dir
	}
	return f.dirs[rel]
}

func parentOf(rel string) string {
	if i := strings.LastIndex(rel, "/"); i >= 0 {
		return rel[:i]
	}
	return ""
}

func (m *fakeMounts) Stat(p string) (Entry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, rel, err := m.at(p)
	if err != nil {
		return Entry{}, err
	}
	if f.isDir(rel) {
		return Entry{Name: p[strings.LastIndex(p, "/")+1:], Dir: true}, nil
	}
	if t, ok := f.files[rel]; ok {
		return Entry{Name: p[strings.LastIndex(p, "/")+1:], Size: int64(len(t))}, nil
	}
	return Entry{}, ErrNoEntry
}

func (m *fakeMounts) ReadDir(p string) ([]Entry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, rel, err := m.at(p)
	if err != nil {
		return nil, err
	}
	if !f.isDir(rel) {
		return nil, ErrNotDir
	}
	var out []Entry
	for d := range f.dirs {
		if parentOf(d) == rel {
			out = append(out, Entry{Name: d[strings.LastIndex(d, "/")+1:], Dir: true})
		}
	}
	for file, t := range f.files {
		if parentOf(file) == rel && file != "" {
			out = append(out, Entry{Name: file[strings.LastIndex(file, "/")+1:], Size: int64(len(t))})
		}
	}
	return out, nil
}

func (m *fakeMounts) ReadFile(p string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, rel, err := m.at(p)
	if err != nil {
		return "", err
	}
	if f.isDir(rel) {
		return "", ErrIsDir
	}
	t, ok := f.files[rel]
	if !ok {
		return "", ErrNoEntry
	}
	return t, nil
}

func (m *fakeMounts) WriteFile(p, data string, expected *string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, rel, err := m.at(p)
	if err != nil {
		return err
	}
	if f.isDir(rel) {
		return ErrIsDir
	}
	if parent := parentOf(rel); parent != "" && !f.dirs[parent] {
		return ErrNoEntry
	}
	now, ok := f.files[rel]
	if (expected == nil) != !ok || (expected != nil && *expected != now) {
		return errChanged
	}
	f.files[rel] = data
	return nil
}

var errChanged = osError{"The file changed outside Herdr. Reload before saving; your draft is still here.", nil}

func (m *fakeMounts) Remove(p string, recursive bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, rel, err := m.at(p)
	if err != nil {
		return err
	}
	if _, ok := f.files[rel]; ok {
		delete(f.files, rel)
		return nil
	}
	if !f.dirs[rel] {
		return ErrNoEntry
	}
	inside := false
	for k := range f.files {
		if strings.HasPrefix(k, rel+"/") {
			inside = true
			if recursive {
				delete(f.files, k)
			}
		}
	}
	for k := range f.dirs {
		if strings.HasPrefix(k, rel+"/") {
			inside = true
			if recursive {
				delete(f.dirs, k)
			}
		}
	}
	if inside && !recursive {
		return ErrNotEmpty
	}
	delete(f.dirs, rel)
	return nil
}

func (m *fakeMounts) Mkdir(p string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, rel, err := m.at(p)
	if err != nil {
		return err
	}
	if _, ok := f.files[rel]; ok || f.isDir(rel) {
		return ErrEntryExists
	}
	if parent := parentOf(rel); parent != "" && !f.dirs[parent] {
		return ErrNoEntry
	}
	f.dirs[rel] = true
	return nil
}

func (m *fakeMounts) Rename(from, to string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, a, err := m.at(from)
	if err != nil {
		return err
	}
	_, b, err := m.at(to)
	if err != nil {
		return err
	}
	t, ok := f.files[a]
	if !ok {
		return ErrCrossMount
	}
	delete(f.files, a)
	f.files[b] = t
	m.renames = append(m.renames, a+">"+b)
	return nil
}

func pickedFolder(label string, files map[string]string, dirs ...string) *fakeMount {
	f := &fakeMount{label: label, dir: true, access: "granted", files: files, dirs: map[string]bool{}}
	for _, d := range dirs {
		f.dirs[d] = true
	}
	return f
}

func withMounts(t *testing.T) (*fakeHost, *fakeMounts) {
	h := newHost(t)
	h.mnt = newMounts()
	return h, h.mnt
}

func TestMountPickListReadWrite(t *testing.T) {
	h, m := withMounts(t)
	m.next = pickedFolder("Photos", map[string]string{"a.txt": "alpha\n", "sub/b.bin": "\x00\x01\xff"}, "sub")
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("mount\r")
	r.wait("No folders picked yet.")
	r.typed("mount /mnt/photos && ls /mnt && ls / && ls -l /mnt/photos && cat /mnt/photos/a.txt\r")
	r.wait("Photos on /mnt/photos (ChromeOS folder, rw)\r\n\x1b[1;34mphotos\x1b[0m\r\n")
	r.wait("\x1b[1;34mhome\x1b[0m\r\n\x1b[1;34mmnt\x1b[0m\r\n")
	r.wait("-rw-r--r--      6 a.txt\r\ndrwxr-xr-x      0 \x1b[1;34msub\x1b[0m\r\nalpha\r\n")
	// Write, append, copy in from the home and back, mkdir, touch, rename in place.
	r.typed("cd /mnt/photos && echo one > n.txt && echo two >> n.txt && echo 'Host x' > ~/.ssh/config && cp ~/.ssh/config . && mkdir -p d/x/y && touch d/e && mv n.txt d/ && cp sub/b.bin ~/b.bin && pwd && echo done\r")
	r.wait("/mnt/photos\r\ndone\r\n")
	f := m.mounts["photos"]
	if f.files["d/n.txt"] != "one\ntwo\n" || f.files["config"] != "Host x\n" || f.files["d/e"] != "" {
		t.Fatalf("the mount holds %q", f.files)
	}
	if _, ok := f.files["n.txt"]; ok || len(m.renames) != 1 || m.renames[0] != "n.txt>d/n.txt" {
		t.Fatalf("mv in one mount did not rename in place: %q, files %q", m.renames, f.files)
	}
	if h.files[home+"/b.bin"] != "\x00\x01\xff" {
		t.Fatalf("the bytes copied to the home: %q", h.files[home+"/b.bin"])
	}
	// The terminal's folder, as OSC 7 for the in-app core.
	r.wait("\x1b]7;file://herdr-chromeos/mnt/photos\x1b\\")
	// rm, rm -r, and the mount itself refused.
	r.typed("rm d/e && rm d; rm -r d && ls; rm -r /mnt/photos\r")
	r.wait("rm: cannot remove 'd': Is a directory\r\n")
	r.wait("refusing to remove '/mnt/photos': it is a folder picked in ChromeOS; umount forgets it")
	if len(f.files) != 3 || len(f.dirs) != 1 {
		t.Fatalf("after rm: files %q, dirs %v", f.files, f.dirs)
	}
	// A second pick, by the folder's own name; a cancelled picker; umount.
	r.typed("mount /mnt/gone; umount /mnt/photos && ls /mnt; echo end\r")
	r.wait("mount: /mnt/gone: no folder picked\r\n")
	r.wait("end\r\n")
	if len(m.mounts) != 0 {
		t.Fatalf("umount left %v", m.mounts)
	}
}

func TestMountRevokedAndGone(t *testing.T) {
	h, m := withMounts(t)
	m.mounts["work"] = pickedFolder("Work", map[string]string{"x": "1"})
	m.mounts["work"].access = "denied"
	m.mounts["old"] = pickedFolder("Old", map[string]string{})
	m.mounts["old"].access = "gone"
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("ls /mnt/work; cat /mnt/work/x; echo y > /mnt/work/y; mount\r")
	r.wait("ls: cannot access '/mnt/work': permission to the folder was revoked; type mount /mnt/work to allow it again\r\n")
	r.wait("cat: /mnt/work/x: permission to the folder was revoked; type mount /mnt/work to allow it again\r\n")
	r.wait("open /mnt/work/y: permission to the folder was revoked; type mount /mnt/work to allow it again\r\n")
	r.wait("Old on /mnt/old (ChromeOS folder, the folder is no longer in ChromeOS's files: type umount /mnt/old)\r\n")
	r.wait("Work on /mnt/work (ChromeOS folder, permission to the folder was revoked: type mount /mnt/work)\r\n")
	r.typed("ls /mnt/old; mount /mnt/work\r")
	r.wait("ls: cannot access '/mnt/old': the folder is no longer in ChromeOS's files; type umount /mnt/old, then mount /mnt/old to pick it again\r\n")
	r.wait("mount: /mnt/work: permission to the folder was revoked; type mount /mnt/work to allow it again\r\n")
	// Chrome asks again (a permission that lapsed): mount allows it, and the folder reads.
	m.mounts["work"].access = "prompt"
	r.typed("mount /mnt/work && cat /mnt/work/x && echo\r")
	r.wait("Work on /mnt/work (ChromeOS folder, rw)\r\n1\r\n")
}

func TestExecRunsFilesListing(t *testing.T) {
	h, m := withMounts(t)
	m.mounts["proj"] = pickedFolder("proj", map[string]string{"README.md": "# hi\n", ".env": "x", "src/main.js": "1"}, "src")
	// herdr-app's files mod lists a folder with this script (defaults/mods/files/main.js `directory`).
	script := `n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\0%s\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"`
	code, out, errs, err := Exec(context.Background(), h, []string{"sh", "-c", script, "files", "/mnt/proj"}, "")
	if err != nil || code != 0 {
		t.Fatalf("exec: %v, code %d, stderr %q", err, code, errs)
	}
	if out != "f\x00README.md\x00d\x00src\x00f\x00.env\x00" {
		t.Fatalf("the listing: %q", out)
	}
	code, _, _, _ = Exec(context.Background(), h, []string{"sh", "-c", script, "files", "/mnt/proj/nope"}, "")
	if code != 1 {
		t.Fatalf("a folder that is not there: code %d", code)
	}
	if _, _, _, err := Exec(context.Background(), h, []string{"git", "status"}, "/mnt/proj"); err == nil || !strings.Contains(err.Error(), `cannot start "git"`) {
		t.Fatalf("git: %v", err)
	}
	code, out, _, _ = Exec(context.Background(), h, []string{"cat", "README.md"}, "/mnt/proj")
	if code != 0 || out != "# hi\n" {
		t.Fatalf("cat in the mount: %d %q", code, out)
	}
	m.mounts["proj"].access = "denied"
	code, _, errs, _ = Exec(context.Background(), h, []string{"ls", "/mnt/proj"}, "")
	if code == 0 || !strings.Contains(errs, "permission to the folder was revoked") {
		t.Fatalf("revoked: %d %q", code, errs)
	}
}
