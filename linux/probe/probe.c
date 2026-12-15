// Probes WASIX behaviors the comparison found different from Linux:
// isatty on a pipe, an argument with a newline passed to a child, and a
// child's exit status above 78.
// probe.wasm beside it: built 2026-12-13 with `wasixcc -O2` (wasixcc 0.4.7);
// run it with the Wasmer CLI or in the spike page.
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;

static int run(char *const argv[]) {
  pid_t pid;
  int r = posix_spawn(&pid, argv[0], NULL, NULL, argv, environ);
  if (r) { printf("spawn failed: %s\n", strerror(r)); return -1; }
  int st = 0;
  if (waitpid(pid, &st, 0) < 0) { perror("waitpid"); return -1; }
  printf("raw status 0x%x exited=%d code=%d signaled=%d\n", st, WIFEXITED(st), WEXITSTATUS(st), WIFSIGNALED(st));
  return st;
}

int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "ttycheck")) {
    struct stat t; fstat(1, &t);
    printf("isatty(1)=%d S_ISFIFO=%d S_ISCHR=%d\n", isatty(1), S_ISFIFO(t.st_mode), S_ISCHR(t.st_mode));
    return 0;
  }
  if (argc > 1 && !strcmp(argv[1], "child")) {
    for (int i = 2; i < argc; i++) {
      printf("child argv[%d]=", i);
      for (char *c = argv[i]; *c; c++) printf(*c == '\n' ? "\\n" : "%c", *c);
      printf("\n");
    }
    fflush(stdout);
    return argc > 2 ? atoi(argv[argc - 1]) : 0;
  }
  struct stat s;
  for (int fd = 0; fd < 3; fd++) {
    fstat(fd, &s);
    printf("fd %d: isatty=%d S_ISFIFO=%d S_ISCHR=%d S_ISREG=%d\n", fd, isatty(fd), S_ISFIFO(s.st_mode), S_ISCHR(s.st_mode), S_ISREG(s.st_mode));
  }
  int p[2];
  if (pipe(p) == 0) { fstat(p[1], &s); printf("pipe(): isatty=%d S_ISFIFO=%d S_ISCHR=%d\n", isatty(p[1]), S_ISFIFO(s.st_mode), S_ISCHR(s.st_mode)); }
  char *self = access("/p/probe.wasm", F_OK) == 0 ? "/p/probe.wasm" : argv[0];
  // A pipe on the child's stdout, as a shell sets one up for `a | b`.
  {
    int q[2]; pipe(q);
    posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, q[1], 1);
    posix_spawn_file_actions_addclose(&fa, q[0]);
    char *a0[] = {self, "ttycheck", NULL};
    pid_t pid; int r = posix_spawn(&pid, self, &fa, NULL, a0, environ);
    close(q[1]);
    if (r) printf("spawn ttycheck failed: %s\n", strerror(r));
    else { char buf[256]; ssize_t n = read(q[0], buf, sizeof buf - 1); if (n > 0) { buf[n] = 0; printf("child with a pipe on fd 1: %s", buf); } int st; waitpid(pid, &st, 0); }
  }
  char *a1[] = {self, "child", "a\nb", "7", NULL};
  run(a1);
  char *a2[] = {self, "child", "130", NULL};
  run(a2);
  char *a3[] = {self, "child", "255", NULL};
  run(a3);
  return 0;
}
