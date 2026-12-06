package shell

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"

	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// Exec runs argv on this computer as herdr-app's exec runs a program there
// (herdr.d.ts `exec` without `on`), in this shell with no terminal: `sh -c
// script [name [args...]]` runs the script with those parameters, and one
// of the shell's programs runs that program. stdin is empty. err is for a
// program the shell lacks, worded as herdr-core's holder words it; any
// other failure is the exit code and what went to stderr. The mods' own
// listings (Files' `sh -c` loop over a folder) run this way.
func Exec(ctx context.Context, host Host, argv []string, cwd string) (code int, stdout, stderr string, err error) {
	if len(argv) == 0 || !Program(argv[0]) {
		name := ""
		if len(argv) > 0 {
			name = argv[0]
		}
		return 0, "", "", fmt.Errorf("cannot start %q: No such file or directory (os error 2)", name)
	}
	tty := NewTTY(io.Discard, 80, 24)
	tty.Close()
	s := New(host, tty)
	var out, errs bytes.Buffer
	r, err := s.newRunner(map[string]string{"TERM": "dumb"}, cwd, strings.NewReader(""), &out, &errs, false)
	if err != nil {
		return 0, "", "", err
	}
	s.runner = r
	var line string
	isShell := argv[0] == Name || argv[0] == "/bin/sh"
	switch {
	case isShell && len(argv) >= 3 && argv[1] == "-c":
		line = argv[2]
		if len(argv) > 4 {
			r.Params = append([]string(nil), argv[4:]...)
		}
	case isShell:
		return 2, "", "sh: give a command: sh -c 'command'\n", nil
	default:
		quoted := make([]string, len(argv))
		for i, a := range argv {
			q, qerr := syntax.Quote(a, syntax.LangPOSIX)
			if qerr != nil {
				q = a
			}
			quoted[i] = q
		}
		line = strings.Join(quoted, " ")
	}
	file, perr := syntax.NewParser().Parse(strings.NewReader(line), "")
	if perr != nil {
		return 2, "", fmt.Sprintf("sh: %v\n", perr), nil
	}
	rerr := r.Run(ctx, file)
	code = 0
	if status, ok := interp.IsExitStatus(rerr); ok {
		code = int(status)
	} else if rerr != nil {
		fmt.Fprintf(&errs, "sh: %v\n", rerr)
		code = 1
	}
	return code, out.String(), errs.String(), nil
}
