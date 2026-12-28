#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/xattr.h>
#include <unistd.h>

// Inject errors that cannot be requested portably on the current mount.
static int injected = 0;

[[nodiscard]] static ssize_t get_attribute(const char *path, const char *name, void *data,
                                           size_t size) {
    if (injected == 0)
        return lgetxattr(path, name, data, size);
    errno = injected;
    return -1;
}

[[nodiscard]] static long move(long number, int from, const char *source, int to,
                               const char *target, unsigned int flags) {
    if (injected == 0)
        return syscall(number, from, source, to, target, flags);
    errno = injected;
    return -1;
}

#define syscall move
#define lgetxattr get_attribute
#include "../../native/linux-fs.h"
#undef lgetxattr
#undef syscall

static void check_sizes(void) {
    size_t size = 0;
    assert(!fits_path(0, &size));
    assert(fits_path(PATH_MAX - 1, &size) && size == PATH_MAX);
    assert(!fits_path(PATH_MAX, &size));
    assert(!fits_path(SIZE_MAX, &size));
    size = SIZE_MAX;
    assert(grow_attribute(&size) == EOVERFLOW && size == SIZE_MAX);
    size = XATTR_SIZE_MAX;
    assert(grow_attribute(&size) == ERANGE && size == XATTR_SIZE_MAX);
}

static void check_attributes(const char *path, int fd) {
    const char *name = "user.pi-test";
    struct attribute missing = {};
    assert(read_attribute(path, -1, name, &missing) == ENODATA);
    assert(fsetxattr(fd, name, "", 0, 0) == 0);
    struct attribute empty = {};
    assert(read_attribute(path, -1, name, &empty) == 0 && empty.length == 0);
    free(empty.data);
    char bytes[1024] = {[1023] = 'x'};
    assert(fsetxattr(fd, name, bytes, sizeof(bytes), 0) == 0);
    const int sources[] = {-1, fd};
    for (size_t i = 0; i < sizeof(sources) / sizeof(sources[0]); ++i) {
        const int source = sources[i];
        struct attribute value = {};
        assert(read_attribute(path, source, name, &value) == 0);
        assert(value.data != nullptr && value.length == sizeof(bytes) && value.data[1023] == 'x');
        free(value.data);
        struct attribute list = {};
        assert(read_attribute(path, source, nullptr, &list) == 0);
        assert(list.data != nullptr && list.length > 0 && list.data[list.length - 1] == '\0');
        free(list.data);
    }
    injected = EOPNOTSUPP;
    assert(read_attribute(path, -1, name, &missing) == EOPNOTSUPP);
    injected = ERANGE;
    assert(read_attribute(path, -1, name, &missing) == ERANGE);
    injected = 0;
}

static void check_rename(const char *left, const char *right, int fd) {
    struct stat original = {};
    struct stat actual = {};
    assert(fstat(fd, &original) == 0);
    assert(rename_entry(left, right, RENAME_NOREPLACE) == EEXIST);
    assert(rename_entry(left, right, RENAME_NOREPLACE | RENAME_EXCHANGE) == EINVAL);
    injected = ENOSYS;
    assert(rename_entry(left, right, RENAME_EXCHANGE) == ENOSYS);
    injected = EXDEV;
    assert(rename_entry(left, right, RENAME_NOREPLACE) == EXDEV);
    injected = 0;
    assert(rename_entry(left, right, RENAME_EXCHANGE) == 0);
    assert(lstat(right, &actual) == 0 && actual.st_ino == original.st_ino);
    assert(unlink(left) == 0);
    struct attribute value = {};
    assert(read_attribute(left, -1, "user.pi-test", &value) == ENOENT);
    assert(rename_entry(right, left, RENAME_NOREPLACE) == 0);
    assert(lstat(left, &actual) == 0 && actual.st_ino == original.st_ino);
    assert(lstat(right, &actual) == -1 && errno == ENOENT);
}

int main(void) {
    check_sizes();
    char left[] = "left.XXXXXX";
    char right[] = "right.XXXXXX";
    const int fd = mkstemp(left);
    const int other = mkstemp(right);
    assert(fd >= 0 && other >= 0);
    check_attributes(left, fd);
    check_rename(left, right, fd);
    assert(close(other) == 0);
    assert(close(fd) == 0);
    assert(unlink(left) == 0);
    puts("PASS: empty/growing xattrs, ENODATA/EOPNOTSUPP/ENOENT/ERANGE, "
         "overflow, exchange/no-replace, EEXIST/EINVAL/ENOSYS/EXDEV");
}
