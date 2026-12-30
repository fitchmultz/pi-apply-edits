#ifndef PI_APPLY_EDITS_LINUX_FS_H
#define PI_APPLY_EDITS_LINUX_FS_H

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <linux/limits.h>
#include "compat_c23.h"
#include <stdint.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/xattr.h>
#include <unistd.h>

struct attribute {
    char *data;
    size_t length;
};

[[nodiscard]] static inline bool fits_path(size_t length, size_t *size) {
    return length > 0u && !compat_ckd_add(size, length, 1u) && *size <= (size_t)PATH_MAX;
}

[[nodiscard]] static inline int grow_attribute(size_t *capacity) {
    static_assert(XATTR_LIST_MAX == XATTR_SIZE_MAX);
    size_t next = 0u;
    if (compat_ckd_mul(&next, *capacity, 2u))
        return EOVERFLOW;
    if (next > (size_t)XATTR_SIZE_MAX)
        return ERANGE;
    *capacity = next;
    return 0;
}

[[nodiscard]] static inline ssize_t query_attribute(const char *path, int fd, const char *name,
                                                    char *data, size_t capacity) {
    if (name == nullptr)
        return fd < 0 ? llistxattr(path, data, capacity) : flistxattr(fd, data, capacity);
    return fd < 0 ? lgetxattr(path, name, data, capacity) : fgetxattr(fd, name, data, capacity);
}

// Both list and value calls can race a growing attribute. A nonzero initial
// buffer also distinguishes an empty value from a size-only query.
[[nodiscard]] static inline int read_attribute(const char *path, int fd, const char *name,
                                               struct attribute *result) {
    constexpr size_t initial = 256u;
    size_t capacity = initial;
    int error = 0;
    char *data = nullptr;
    for (;;) {
        char *next = realloc(data, capacity);
        if (next == nullptr) {
            error = ENOMEM;
            goto cleanup;
        }
        data = next;
        const ssize_t length = query_attribute(path, fd, name, data, capacity);
        if (length >= 0) {
            *result = (struct attribute){.data = data, .length = (size_t)length};
            return 0;
        }
        error = errno;
        if (error != ERANGE)
            goto cleanup;
        error = grow_attribute(&capacity);
        if (error != 0)
            goto cleanup;
    }
cleanup:
    free(data);
    return error;
}

[[nodiscard]] static inline int rename_entry(const char *source, const char *target,
                                             unsigned int flags) {
    return syscall(SYS_renameat2, AT_FDCWD, source, AT_FDCWD, target, flags) == 0 ? 0 : errno;
}

#endif
