#include <assert.h>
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
    FALLBACK,
    REPLACE_SOURCE,
    FAIL_CLOSE,
    REPLACE_ON_CLOSE,
    FAIL_OPEN,
    FAIL_STAT,
};
static enum scenario scenario;
static int copy_source = -1;

static void replace(const char *path) {
    assert(rename(path, "original") == 0);
    const int fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0600);
    assert(fd >= 0 && write(fd, "new", 3) == 3 && close(fd) == 0);
}

static int clone_source(int fd, int dir, const char *path, uint32_t flags) {
    assert(scenario != REJECT_SOURCE);
    copy_source = fd;
    if (scenario == FAIL_OPEN || scenario == FAIL_STAT) {
        assert(fclonefileat(fd, dir, path, flags) == 0);
        if (scenario == FAIL_OPEN) {
            assert(rename(path, "original") == 0);
            assert(symlink("source", path) == 0);
        }
        return 0;
    }
    errno = EXDEV;
    return -1;
}

static int stat_file(int fd, struct stat *info) {
    if (scenario == FAIL_STAT && copy_source >= 0 && fd != copy_source) {
        replace("target");
        errno = EIO;
        return -1;
    }
    return fstat(fd, info);
}

static int copy_data(int src, int dst, copyfile_state_t state, copyfile_flags_t flags) {
    const int result = fcopyfile(src, dst, state, flags);
    if (result == 0 && scenario == REPLACE_SOURCE)
        replace("source");
    return result;
}

static int close_file(int fd) {
    assert(close(fd) == 0);
    if (fd == copy_source) {
        copy_source = -1;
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
    assert(fd >= 0 && read(fd, bytes, sizeof(bytes)) == (ssize_t)strlen(expected));
    assert(memcmp(bytes, expected, strlen(expected)) == 0);
    assert(close(fd) == 0);
}

static void check_acl(int fd) {
    acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
    acl_entry_t entry = nullptr;
    acl_permset_t permissions = nullptr;
    assert(acl != nullptr && acl_get_entry(acl, ACL_FIRST_ENTRY, &entry) == 0);
    assert(acl_get_permset(entry, &permissions) == 0);
    assert(acl_get_perm_np(permissions, ACL_READ_DATA) == 1);
    assert(acl_get_perm_np(permissions, ACL_WRITE_DATA) == 0);
    assert(acl_get_entry(acl, ACL_NEXT_ENTRY, &entry) == -1 && errno == EINVAL);
    assert(acl_free(acl) == 0);
}

static void set_acl(int fd, const char *text) {
    acl_t acl = acl_from_text(text);
    assert(acl != nullptr && acl_set_fd_np(fd, acl, ACL_TYPE_EXTENDED) == 0);
    assert(acl_free(acl) == 0);
}

int main(void) {
    char directory[] = "macos-acl.XXXXXX";
    assert(mkdtemp(directory) != nullptr && chdir(directory) == 0);
    const int source = open("source", O_CREAT | O_EXCL | O_RDWR, 0600);
    assert(source >= 0 && write(source, "body", 4) == 4);
    set_acl(source, "!#acl 1\nuser::_www:70:allow:read\n");

    // A FIFO substituted before open has no writer. Bound a blocking regression.
    scenario = REJECT_SOURCE;
    assert(mkfifo("fifo", 0600) == 0);
    alarm(5);
    assert(copy_file("fifo", "target") == EINVAL);
    alarm(0);
    assert(access("target", F_OK) == -1 && errno == ENOENT);
    assert(unlink("fifo") == 0);
    assert(symlink("source", "alias") == 0);
    assert(copy_file("alias", "target") == ELOOP);
    assert(unlink("alias") == 0);

    scenario = REPLACE_SOURCE;
    assert(copy_file("source", "target") == 0);
    check_contents("target", "body");
    check_contents("source", "new");
    const int target = open("target", O_RDWR);
    assert(target >= 0);
    check_acl(target);
    set_acl(target, "!#acl 1\nuser::_www:70:allow:write\n");
    assert(copy_acl(nullptr, source, target) == 0);
    check_acl(target);
    assert(copy_acl("source", -1, target) == 0);
    assert(acl_get_fd_np(target, ACL_TYPE_EXTENDED) == nullptr && errno == ENOENT);
    assert(inherit_acl("missing", "target") == ENOENT);
    assert(write(target, "keep", 4) == 4);
    assert(close(target) == 0 && close(source) == 0);
    assert(rename("original", "source") == 0);

    scenario = FALLBACK;
    assert(copy_file("source", "target") == EEXIST);
    check_contents("target", "keep");
    assert(unlink("target") == 0);

    scenario = FAIL_CLOSE;
    assert(copy_file("source", "target") == ENOSPC);
    assert(access("target", F_OK) == -1 && errno == ENOENT);
    scenario = FAIL_OPEN;
    assert(copy_file("source", "target") == ELOOP);
    struct stat link = {};
    assert(lstat("target", &link) == 0 && S_ISLNK(link.st_mode));
    assert(unlink("target") == 0 && unlink("original") == 0);

    const enum scenario races[] = {REPLACE_ON_CLOSE, FAIL_STAT};
    for (size_t i = 0; i < sizeof(races) / sizeof(races[0]); ++i) {
        scenario = races[i];
        assert(copy_file("source", "target") == (scenario == REPLACE_ON_CLOSE ? ENOSPC : EIO));
        check_contents("target", "new");
        check_contents("original", "body");
        assert(unlink("target") == 0 && unlink("original") == 0);
    }
    assert(unlink("source") == 0);
    assert(chdir("..") == 0 && rmdir(directory) == 0);
    puts("PASS: FIFO and symlink rejection, fallback copy, pinned ACL, "
         "replace/clear, collision, close errors and identity-checked cleanup");
}
