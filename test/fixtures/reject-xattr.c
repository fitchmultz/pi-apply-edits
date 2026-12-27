#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <string.h>
#include <sys/types.h>
#include <sys/xattr.h>

static bool reject(const char *name) {
    if (!strcmp(program_invocation_short_name, "cp") && !strcmp(name, "user.pi-apply-edits-test")) {
        errno = EOPNOTSUPP;
        return true;
    }
    return false;
}

// POSIX dlsym returns the function address as void *. Copy its representation
// into the exact libc prototype without aliasing through a void **.
static bool resolve(const char *symbol, void *destination) {
    void *address = dlsym(RTLD_NEXT, symbol);
    if (address == nullptr) {
        errno = ENOSYS;
        return false;
    }
    memcpy(destination, &address, sizeof(address));
    return true;
}

int fsetxattr(int fd, const char *name, const void *value, size_t size, int flags) {
    typeof(&fsetxattr) next;
    static_assert(sizeof(next) == sizeof(void *));
    if (reject(name) || !resolve("fsetxattr", &next))
        return -1;
    return next(fd, name, value, size, flags);
}

int setxattr(const char *path, const char *name, const void *value, size_t size, int flags) {
    typeof(&setxattr) next;
    static_assert(sizeof(next) == sizeof(void *));
    if (reject(name) || !resolve("setxattr", &next))
        return -1;
    return next(path, name, value, size, flags);
}

int lsetxattr(const char *path, const char *name, const void *value, size_t size, int flags) {
    typeof(&lsetxattr) next;
    static_assert(sizeof(next) == sizeof(void *));
    if (reject(name) || !resolve("lsetxattr", &next))
        return -1;
    return next(path, name, value, size, flags);
}
