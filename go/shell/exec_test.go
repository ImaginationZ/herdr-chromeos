package shell

import (
	"context"
	"strings"
	"testing"
)

func TestExecRunsFilesListing(t *testing.T) {
	h := newHost(t)
	h.files[home+"/proj/README.md"] = "# hi\n"
	h.files[home+"/proj/.env"] = "x"
	h.files[home+"/proj/src/main.js"] = "1"
	// herdr-app's files mod lists a folder with this script (defaults/mods/files/main.js `directory`).
	script := `n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\0%s\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"`
	code, out, errs, err := Exec(context.Background(), h, []string{"sh", "-c", script, "files", home + "/proj"}, "")
	if err != nil || code != 0 {
		t.Fatalf("exec: %v, code %d, stderr %q", err, code, errs)
	}
	if out != "f\x00README.md\x00d\x00src\x00f\x00.env\x00" {
		t.Fatalf("the listing: %q", out)
	}
	code, _, _, _ = Exec(context.Background(), h, []string{"sh", "-c", script, "files", home + "/proj/nope"}, "")
	if code != 1 {
		t.Fatalf("a folder that is not there: code %d", code)
	}
	if _, _, _, err := Exec(context.Background(), h, []string{"git", "status"}, home+"/proj"); err == nil || !strings.Contains(err.Error(), `cannot start "git"`) {
		t.Fatalf("git: %v", err)
	}
	code, out, _, _ = Exec(context.Background(), h, []string{"cat", "README.md"}, home+"/proj")
	if code != 0 || out != "# hi\n" {
		t.Fatalf("cat in the folder: %d %q", code, out)
	}
	code, _, errs, _ = Exec(context.Background(), h, []string{"ls", home + "/nope"}, "")
	if code == 0 || !strings.Contains(errs, "No such file or directory") {
		t.Fatalf("a missing folder: %d %q", code, errs)
	}
}
