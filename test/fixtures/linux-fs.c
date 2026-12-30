#define _GNU_SOURCE
#include "check.h"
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
    size_t size = 0u;
    CHECK(!fits_path(0u, &size));
    CHECK(fits_path((size_t)PATH_MAX - 1u, &size) && size == (size_t)PATH_MAX);
    CHECK(!fits_path((size_t)PATH_MAX, &size));
    CHECK(!fits_path(SIZE_MAX, &size));
    size = SIZE_MAX;
    CHECK(grow_attribute(&size) == EOVERFLOW && size == SIZE_MAX);
    size = (size_t)XATTR_SIZE_MAX;
    CHECK(grow_attribute(&size) == ERANGE && size == (size_t)XATTR_SIZE_MAX);
}

static void check_attributes(const char *path, int fd) {
    const char *name = "user.pi-test";
    struct attribute missing = {};
    CHECK(read_attribute(path, -1, name, &missing) == ENODATA);
    CHECK(fsetxattr(fd, name, "", 0u, 0) == 0);
    struct attribute empty = {};
    CHECK(read_attribute(path, -1, name, &empty) == 0 && empty.length == 0u);
    free(empty.data);
    char bytes[1024] = {[1023] = 'x'};
    CHECK(fsetxattr(fd, name, bytes, sizeof(bytes), 0) == 0);
    const int sources[] = {-1, fd};
    for (size_t i = 0u; i < sizeof(sources) / sizeof(sources[0]); ++i) {
        const int source = sources[i];
        struct attribute value = {};
        CHECK(read_attribute(path, source, name, &value) == 0);
        CHECK(value.data != nullptr && value.length == sizeof(bytes) && value.data[1023] == 'x');
        free(value.data);
        struct attribute list = {};
        CHECK(read_attribute(path, source, nullptr, &list) == 0);
        CHECK(list.data != nullptr && list.length > 0u && list.data[list.length - 1u] == '\0');
        free(list.data);
    }
    injected = EOPNOTSUPP;
    CHECK(read_attribute(path, -1, name, &missing) == EOPNOTSUPP);
    injected = ERANGE;
    CHECK(read_attribute(path, -1, name, &missing) == ERANGE);
    injected = 0;
}

static void check_rename(const char *left, const char *right, int fd) {
    struct stat original = {};
    struct stat actual = {};
    CHECK(fstat(fd, &original) == 0);
    CHECK(rename_entry(left, right, RENAME_NOREPLACE) == EEXIST);
    CHECK(rename_entry(left, right, RENAME_NOREPLACE | RENAME_EXCHANGE) == EINVAL);
    injected = ENOSYS;
    CHECK(rename_entry(left, right, RENAME_EXCHANGE) == ENOSYS);
    injected = EXDEV;
    CHECK(rename_entry(left, right, RENAME_NOREPLACE) == EXDEV);
    injected = 0;
    CHECK(rename_entry(left, right, RENAME_EXCHANGE) == 0);
    CHECK(lstat(right, &actual) == 0 && actual.st_ino == original.st_ino);
    CHECK(unlink(left) == 0);
    struct attribute value = {};
    CHECK(read_attribute(left, -1, "user.pi-test", &value) == ENOENT);
    CHECK(rename_entry(right, left, RENAME_NOREPLACE) == 0);
    CHECK(lstat(left, &actual) == 0 && actual.st_ino == original.st_ino);
    CHECK(lstat(right, &actual) == -1 && errno == ENOENT);
}

int main(void) {
    check_sizes();
    char left[] = "left.XXXXXX";
    char right[] = "right.XXXXXX";
    const int fd = mkstemp(left);
    const int other = mkstemp(right);
    CHECK(fd >= 0 && other >= 0);
    check_attributes(left, fd);
    check_rename(left, right, fd);
    CHECK(close(other) == 0);
    CHECK(close(fd) == 0);
    CHECK(unlink(left) == 0);
    puts("PASS: empty/growing xattrs, ENODATA/EOPNOTSUPP/ENOENT/ERANGE, "
         "overflow, exchange/no-replace, EEXIST/EINVAL/ENOSYS/EXDEV");
}
