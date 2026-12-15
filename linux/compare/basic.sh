# Cases run the same way in the in-app Linux and in Debian 13 (linux/compare/run.ts):
# each prints "## case", its output with stderr folded in, then "-> status".
# Only the agreed programs and bash's builtins; no dates, owners or sizes
# that differ between the two by nature.
t() { echo "## $*"; "$@" 2>&1; echo "-> $?"; }
s() { echo "## $1"; bash -c "$1" 2>&1; echo "-> $?"; }
export LC_ALL=C.UTF-8 GIT_PAGER=cat PAGER=cat
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
W=$HOME/cmp; rm -rf "$W"; mkdir -p "$W"; cd "$W" || exit 1

echo "# bash"
s 'echo ${BASH_VERSINFO[0]}; echo "$BASH_VERSION" | cut -c1'
s 'bash --version | head -1 | cut -d" " -f1-3'
s 'bash -c "echo \"\$1\"" _ "$(printf "a\nb")"'
s 'printf "%s|" "$(printf "x\ny")"; echo'
s 'false | true; echo "${PIPESTATUS[@]}"'
s 'true | false; echo $?'
s 'set -o pipefail; true | false | true; echo $?'
s 'false; echo $?'
s '[ -t 1 ] && echo tty || echo not-tty'
s 'ls / | cat >/dev/null; [ -t 0 ] && echo in-tty || echo in-not-tty'
s 'a=(x y z); echo ${#a[@]} ${a[1]} "${a[@]:1}"'
s '[[ abc == a* ]] && echo glob-ok; [[ 10 -gt 9 ]] && echo num-ok'
s 'echo {1..3} {a,b}c $((7*6)) $(( 1<<4 ))'
s 'set -o pipefail; false | true; echo $?'
s '( exit 3 ); echo $?'
s 'bash -c "exit 78"; echo $?'
s 'bash -c "exit 100"; echo $?'
s 'bash -c "exit 130"; echo $?'
s 'nosuchcmd; echo $?'
s 'printf "%05.1f|%-4s|%x\n" 3.14159 ab 255'
s 'read -r x y <<< "one two three"; echo "$x/$y"'
s 'cat <<X
here $((1+1))
X'
s 'f() { local v=in; echo $v; }; v=out; f; echo $v'
s 'shopt -s extglob nullglob; echo +(a|b)c none*'
s 'echo $- | grep -c i'
s 'trap "echo trapped" EXIT; true'
s 'x=$(echo sub); echo "$x"; echo `echo back`'
s 'type cd; type -t ls grep git'
s 'echo start; sleep 0 & wait; echo bg-done'
s 'IFS=: read -ra p <<< "a:b:c"; echo ${p[2]}'
s 'case foo in f*) echo matched;; esac'
s 'for i in 1 2; do while false; do :; done; echo $i; done'

echo "# files"
printf 'alpha\nBeta\ngamma delta\n\nalpha again\n' > f.txt
mkdir -p d/e && printf 'inner\n' > d/e/g.txt && printf 'hidden\n' > d/.h
t ls
t ls -a
s 'ls | cat'
s 'chmod 600 f.txt; ls -l f.txt | cut -c1-10; chmod 644 f.txt'
t ls -1 d
t ls -A d
t ls -R d
t ls -F
t ls nosuch
s 'ls -l f.txt | cut -c1-10'
s 'ls -ld d | cut -c1'
t cat f.txt
t cat -n f.txt
t cat -A f.txt
t cat nosuch
t cp f.txt f2.txt
t cp d d2
t cp -r d d2
t ls -A d2/e
t cp nosuch x
t mv f2.txt f3.txt
t mv f3.txt d/
t ls d
t mv nosuch x
t rm d/f3.txt
t rm nosuch
t rm -f nosuch
t rm d2
t rm -r d2
t mkdir d
t mkdir -p d/x/y
t mkdir a/b
t ls -R d
s 'mkdir -m 700 m && ls -ld m | cut -c1-10'

echo "# grep"
t grep alpha f.txt
t grep -n alpha f.txt
t grep -i beta f.txt
t grep -c a f.txt
t grep -v a f.txt
t grep -o 'al[a-z]*' f.txt
t grep -E 'ga(mm|xx)a' f.txt
t grep -w delta f.txt
t grep -r inner d
t grep -rl inner .
t grep -x alpha f.txt
t grep -e Beta -e gamma f.txt
t grep -A1 Beta f.txt
t grep -B1 Beta f.txt
t grep nomatch f.txt
t grep x nosuch
t grep --color=always alpha f.txt
s 'printf "a\nb\n" | grep b'
s 'grep -P "a\d" f.txt; echo pcre $?'

echo "# less (not a terminal: it copies)"
t less -F f.txt
s 'printf "piped\n" | less -F'
t less -F nosuch

echo "# nano"
t nano --version
s 'nano --version | head -1 | grep -c "GNU nano"'

echo "# git"
s 'git --version | cut -d" " -f1-2'
t git init -q -b main repo
cd repo || exit 1
printf 'one\n' > a.txt
t git add a.txt
t git commit -q -m first
t git log --oneline
printf 'two\n' >> a.txt
t git status --short
t git diff
t git commit -qam second
t git log --format='%h %s %an %ad' --date=iso
t git checkout -q -b topic
printf 'b\n' > b.txt
t git add b.txt
t git commit -q -m third
t git checkout -q main
t git merge -q --no-edit topic
t git log --oneline --graph
t git branch
t git tag v1
t git describe --tags
t git show --stat HEAD~1
t git rev-parse HEAD
t git ls-files
t git rm -q b.txt
t git stash list
s 'git config user.name X && git config --get user.name'
t git grep -n two
t git blame a.txt
t git nosuchcmd
cd .. || exit 1
t git clone -q repo clone
t git -C clone log --oneline
t git -C clone remote -v
