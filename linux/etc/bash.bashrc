# /etc/bash.bashrc of the in-app Linux, read by /etc/profile for an
# interactive bash: the prompt This computer's shell had (the folder in
# bold blue, then $), and OSC 7 before each prompt, which tells the in-app
# core the terminal's folder (Files follows it), as the shell said it.

[ -z "${PS1-}" ] && return

PS1='\[\e[1;34m\]\w\[\e[0m\] $ '

# OSC 7: file://herdr-chromeos/<folder>, the path's bytes percent-encoded where a URL needs it.
__herdr_osc7() {
  local LC_ALL=C p=$PWD out= c i
  for ((i = 0; i < ${#p}; i++)); do
    c=${p:i:1}
    case $c in
      [A-Za-z0-9/._~-]) out+=$c ;;
      *) printf -v c '%%%02X' "'$c"; out+=$c ;;
    esac
  done
  printf '\e]7;file://herdr-chromeos%s\e\\' "$out"
}
PROMPT_COMMAND=__herdr_osc7

# clear: the in-app Linux has no ncurses; home, erase the screen and the scrollback.
clear() { printf '\e[H\e[2J\e[3J'; }
