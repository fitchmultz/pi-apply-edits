#include "check.h"
#include <copyfile.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <unistd.h>

// Use real files and descriptors, intercepting only the failure boundaries.
enum scenario : uint8_t {
    REJECT_SOURCE,
    REPLACE_SOURCE,
    FAIL_CLOSE,
    FAIL_SOURCE_CLOSE,
    REPLACE_ON_CLOSE,
    FAIL_OPEN,
    FAIL_STAT,
};
static enum scenario scenario;
static int copy_source = -1;

static void replace(const char *path) {
    CHECK(rename(path, "original") == 0);
    const int fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0600);
    CHECK(fd >= 0 && write(fd, "new", 3) == 3 && close(fd) == 0);
}

[[nodiscard]] static int clone_source(int fd, int dir, const char *path, uint32_t flags) {
    CHECK(scenario != REJECT_SOURCE);
    copy_source = fd;
    if (scenario == FAIL_OPEN || scenario == FAIL_STAT) {
        CHECK(fclonefileat(fd, dir, path, flags) == 0);
        if (scenario == FAIL_OPEN) {
            CHECK(rename(path, "original") == 0);
            CHECK(symlink("source", path) == 0);
        }
        return 0;
    }
    errno = EXDEV;
    return -1;
}

[[nodiscard]] static int stat_file(int fd, struct stat *info) {
    if (copy_source >= 0 && fd != copy_source) {
        const int flags = fcntl(fd, F_GETFD);
        CHECK(flags >= 0 && (flags & FD_CLOEXEC) != 0);
        if (scenario == FAIL_STAT) {
            replace("target");
            errno = EIO;
            return -1;
        }
    }
    return fstat(fd, info);
}

[[nodiscard]] static int copy_data(int src, int dst, copyfile_state_t state,
                                   copyfile_flags_t flags) {
    const int result = fcopyfile(src, dst, state, flags);
    if (result == 0 && scenario == REPLACE_SOURCE)
        replace("source");
    return result;
}

[[nodiscard]] static int close_file(int fd) {
    CHECK(close(fd) == 0);
    if (fd == copy_source) {
        copy_source = -1;
        if (scenario == FAIL_SOURCE_CLOSE) {
            errno = EIO;
            return -1;
        }
    } else if (copy_source >= 0) {
        if (scenario == REPLACE_ON_CLOSE)
            replace("target");
        if (scenario == FAIL_CLOSE || scenario == REPLACE_ON_CLOSE) {
            errno = ENOSPC;
            return -1;
        }
    }
    return 0;
}

#define PI_APPLY_EDITS_TEST
#define fclonefileat clone_source
#define fstat stat_file
#define fcopyfile copy_data
#define close close_file
#include "../../native/macos-acl.c"
#undef close
#undef fcopyfile
#undef fstat
#undef fclonefileat

static void check_contents(const char *path, const char *expected) {
    const int fd = open(path, O_RDONLY);
    char bytes[16] = {};
    CHECK(fd >= 0 && read(fd, bytes, sizeof(bytes)) == (ssize_t)strlen(expected));
    CHECK(memcmp(bytes, expected, strlen(expected)) == 0);
    CHECK(close(fd) == 0);
}

static void check_acl(int fd) {
    acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
    acl_entry_t entry = nullptr;
    acl_permset_t permissions = nullptr;
    CHECK(acl != nullptr && acl_get_entry(acl, ACL_FIRST_ENTRY, &entry) == 0);
    CHECK(acl_get_permset(entry, &permissions) == 0);
    CHECK(acl_get_perm_np(permissions, ACL_READ_DATA) == 1);
    CHECK(acl_get_perm_np(permissions, ACL_WRITE_DATA) == 0);
    CHECK(acl_get_entry(acl, ACL_NEXT_ENTRY, &entry) == -1 && errno == EINVAL);
    CHECK(acl_free(acl) == 0);
}

static void set_acl(int fd, const char *text) {
    acl_t acl = acl_from_text(text);
    CHECK(acl != nullptr && acl_set_fd_np(fd, acl, ACL_TYPE_EXTENDED) == 0);
    CHECK(acl_free(acl) == 0);
}

int main(void) {
    char directory[] = "macos-acl.XXXXXX";
    CHECK(mkdtemp(directory) != nullptr && chdir(directory) == 0);
    const int source = open("source", O_CREAT | O_EXCL | O_RDWR, 0600);
    CHECK(source >= 0 && write(source, "body", 4) == 4);
    set_acl(source, "!#acl 1\nuser::_www:70:allow:read\n");

    // A FIFO substituted before open has no writer. Bound a blocking regression.
    scenario = REJECT_SOURCE;
    CHECK(mkfifo("fifo", 0600) == 0);
    alarm(5);
    CHECK(copy_file("fifo", "target") == EINVAL);
    alarm(0);
    CHECK(access("target", F_OK) == -1 && errno == ENOENT);
    CHECK(unlink("fifo") == 0);
    CHECK(symlink("source", "alias") == 0);
    CHECK(copy_file("alias", "target") == ELOOP);
    CHECK(unlink("alias") == 0);

    scenario = REPLACE_SOURCE;
    CHECK(copy_file("source", "target") == 0);
    check_contents("target", "body");
    check_contents("source", "new");
    const int target = open("target", O_RDWR);
    CHECK(target >= 0);
    check_acl(target);
    set_acl(target, "!#acl 1\nuser::_www:70:allow:write\n");
    CHECK(copy_acl(nullptr, source, target) == 0);
    CHECK(copy_acl(nullptr, -1, target) == EINVAL);
    check_acl(target);
    CHECK(copy_acl("source", -1, target) == 0);
    CHECK(acl_get_fd_np(target, ACL_TYPE_EXTENDED) == nullptr && errno == ENOENT);
    CHECK(inherit_acl("missing", "target") == ENOENT);
    CHECK(write(target, "keep", 4) == 4);
    CHECK(close(target) == 0 && close(source) == 0);
    CHECK(rename("original", "source") == 0);

    scenario = FAIL_SOURCE_CLOSE;
    CHECK(copy_file("source", "target") == EEXIST);
    check_contents("target", "keep");
    CHECK(unlink("target") == 0);
    CHECK(copy_file("source", "target") == EIO);
    CHECK(access("target", F_OK) == -1 && errno == ENOENT);

    scenario = FAIL_CLOSE;
    CHECK(copy_file("source", "target") == ENOSPC);
    CHECK(access("target", F_OK) == -1 && errno == ENOENT);
    scenario = FAIL_OPEN;
    CHECK(copy_file("source", "target") == ELOOP);
    struct stat link = {};
    CHECK(lstat("target", &link) == 0 && S_ISLNK(link.st_mode));
    CHECK(unlink("target") == 0 && unlink("original") == 0);

    const enum scenario races[] = {REPLACE_ON_CLOSE, FAIL_STAT};
    for (size_t i = 0; i < sizeof(races) / sizeof(races[0]); ++i) {
        scenario = races[i];
        CHECK(copy_file("source", "target") == (scenario == REPLACE_ON_CLOSE ? ENOSPC : EIO));
        check_contents("target", "new");
        check_contents("original", "body");
        CHECK(unlink("target") == 0 && unlink("original") == 0);
    }
    CHECK(unlink("source") == 0);
    CHECK(chdir("..") == 0 && rmdir(directory) == 0);
    puts("PASS: FIFO and symlink rejection, fallback copy, pinned ACL, "
         "replace/clear, collision, close errors and identity-checked cleanup");
}
