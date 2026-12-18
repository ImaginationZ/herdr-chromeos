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

# Ctrl+L: readline clears with the terminal's description, which it lacks here; erase the screen
# (the scrollback stays, as Ctrl+L leaves it on Linux) and draw the prompt and the line again.
bind -x '"\C-l": printf "\e[H\e[2J"' 2>/dev/null

# ssh: WASIX's tcgetattr reports a terminal with no special characters (Ctrl+C, Ctrl+D, …) and no
# input or output processing, and ssh gives the machine's terminal those modes, where Ctrl+C and
# Ctrl+D then do nothing. So where ssh asks for a terminal, the machine's shell first sets sane
# modes (`stty sane`): a login runs `stty sane; exec $SHELL -l` there, and `-t` with a command runs
# `stty sane;` before it. Left as it is: no terminal (a command without -t, -T, -N, -W), and a host
# whose ssh_config has its own RemoteCommand or RequestTTY no (ssh -G says).
ssh() {
  # Options, the destination, more options (as ssh reads them), then the command from `i` on.
  local -a args=("$@")
  local i=0 j a f c dest=-1 tty=auto
  while ((i < ${#args[@]})); do
    a=${args[i]}
    if [[ $a == -- ]]; then
      ((i++))
      ((dest < 0)) && { dest=$i; ((i++)); }
      break
    fi
    if [[ $a != -?* ]]; then
      ((dest >= 0)) && break
      dest=$i
      ((i++))
      continue
    fi
    f=${a#-}
    for ((j = 0; j < ${#f}; j++)); do
      c=${f:j:1}
      case $c in
        t) tty=yes ;;
        T | N | G | W) tty=no ;;
      esac
      if [[ $c == [BbcDEeFIiJLlmOoPpQRSWw] ]]; then
        ((j == ${#f} - 1)) && ((i++))
        break
      fi
    done
    ((i++))
  done
  local command=$((i < ${#args[@]}))
  if ((dest < 0 || dest >= ${#args[@]})) || [[ $tty == no ]] || { ((!command)) && [[ ! -t 0 ]]; } || { ((command)) && [[ $tty != yes ]]; }; then
    command ssh "$@"
    return
  fi
  local cfg
  cfg=$(command ssh -G "${args[@]:0:i}" 2>/dev/null)
  if [[ $cfg == *$'\nremotecommand '* || $cfg == *$'\nrequesttty no'* ]]; then
    command ssh "$@"
  elif ((command)); then
    command ssh "${args[@]:0:i}" "stty sane 2>/dev/null;" "${args[@]:i}"
  else
    command ssh -t "${args[@]}" 'stty sane 2>/dev/null; exec $SHELL -l'
  fi
}
