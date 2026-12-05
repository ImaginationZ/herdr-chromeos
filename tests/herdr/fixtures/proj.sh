#!/bin/sh
# A small project with uncommitted changes, for the Files and Changes panels
# and the worktree dialog (tests/herdr/panels.test.ts), and for the same view
# in the Herdr app (docs/reference.md), whose image has no git:
#   proj.sh <dir>        the files as they end up
#   proj.sh <dir> git    a git repository: a first commit, then the same
#                        files with one change, one deletion and one new file
set -eu
dir=$1
mkdir -p "$dir/src" "$dir/docs"
cd "$dir"
printf '# Project\n\nSome *text* here.\n' > README.md
printf '{ "name": "proj", "version": 1 }\n' > package.json
printf 'notes\n' > docs/notes.txt
cat > src/main.js <<'EOF'
// A small module.
import { readFile } from "fs/promises";
export async function load(path) {
  const text = await readFile(path, "utf8");
  return JSON.parse(text).items;
}

const NAME = "herdr";
EOF
if [ "${2-}" = git ]; then
  printf 'old\nlines\n' > old.txt
  git init -q -b main
  git -c user.name=test -c user.email=test@example.invalid add -A
  git -c user.name=test -c user.email=test@example.invalid commit -q -m first
  rm old.txt
fi
cat > src/main.js <<'EOF'
// A small module.
import { readFile } from "node:fs/promises";

export async function load(path) {
  const text = await readFile(path, "utf8"); /* inline */
  return JSON.parse(text).items.map((x) => x * 2 + 1);
}

const NAME = "herdr";
class Thing extends Base {
  constructor() { super(); this.n = 42; this.ok = true; }
}
EOF
printf '# New\n\nA new file.\n' > docs/new.md
