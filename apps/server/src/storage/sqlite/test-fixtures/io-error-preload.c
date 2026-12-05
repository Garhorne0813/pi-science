#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>

typedef int (*sync_fn)(int);

static int fail_sync(void) {
  const char *trigger = getenv("PI_SCIENCE_EIO_TRIGGER");
  return trigger != NULL && *trigger != '\0' && access(trigger, F_OK) == 0;
}

static sync_fn resolve(const char *name) {
  return (sync_fn)dlsym(RTLD_NEXT, name);
}

int fsync(int fd) {
  if (fail_sync()) {
    errno = EIO;
    return -1;
  }
  static sync_fn real;
  if (real == NULL) real = resolve("fsync");
  return real != NULL ? real(fd) : (int)syscall(SYS_fsync, fd);
}

int fdatasync(int fd) {
  if (fail_sync()) {
    errno = EIO;
    return -1;
  }
  static sync_fn real;
  if (real == NULL) real = resolve("fdatasync");
  return real != NULL ? real(fd) : (int)syscall(SYS_fdatasync, fd);
}
