#include <copyfile.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <unistd.h>

// Standalone ACL transfers also support write-only paths. During a file copy
// always use the same open descriptor for both the contents and the ACL.
[[nodiscard]] static int copy_acl(const char *path, int source, int target) {
    if (source < 0 && path == nullptr)
        return EINVAL;
    acl_t acl = source < 0 ? acl_get_file(path, ACL_TYPE_EXTENDED)
                           : acl_get_fd_np(source, ACL_TYPE_EXTENDED);
    if (acl == nullptr) {
        if (errno != ENOENT)
            return errno;
        // ENOENT can mean no extended ACL or, for a pathname, a missing file.
        struct stat info = {};
        if (source < 0 && stat(path, &info) != 0)
            return errno;
        acl_t existing = acl_get_fd_np(target, ACL_TYPE_EXTENDED);
        if (existing == nullptr)
            return errno == ENOENT ? 0 : errno;
        acl_free(existing);
        acl = acl_init(0);
        if (acl == nullptr)
            return errno;
    }
    const int error = acl_set_fd_np(target, acl, ACL_TYPE_EXTENDED) == 0 ? 0 : errno;
    acl_free(acl);
    return error;
}

[[nodiscard]] static int forward_entries(acl_t acl, const char *target) {
    acl_entry_t entry = nullptr;
    errno = 0;
    for (int pos = ACL_FIRST_ENTRY; acl_get_entry(acl, pos, &entry) == 0; pos = ACL_NEXT_ENTRY) {
        acl_flagset_t flags = nullptr;
        if (acl_get_flagset_np(entry, &flags) || acl_add_flag_np(flags, ACL_ENTRY_ONLY_INHERIT))
            return errno;
    }
    // Darwin signals the end of a valid ACL with -1/EINVAL.
    if (errno != EINVAL)
        return errno;
    return acl_set_link_np(target, ACL_TYPE_EXTENDED, acl) == 0 ? 0 : errno;
}

[[nodiscard]] static int inherit_acl(const char *source, const char *target) {
    acl_t acl = acl_get_file(source, ACL_TYPE_EXTENDED);
    if (acl == nullptr) {
        if (errno != ENOENT)
            return errno;
        struct stat info = {};
        return stat(source, &info) == 0 ? 0 : errno;
    }
    const int error = forward_entries(acl, target);
    acl_free(acl);
    return error;
}

[[nodiscard]] static int copy_file(const char *source, const char *target) {
    // A FIFO substituted since observation must not block the worker in open.
    constexpr int source_flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW;
    const int src_fd = open(source, source_flags);
    if (src_fd < 0)
        return errno;

    int dst_fd = -1;
    int error = 0;
    struct stat created = {};
    struct stat current = {};
    bool identified = false;
    if (fstat(src_fd, &current) != 0) {
        error = errno;
        goto cleanup;
    }
    if (!S_ISREG(current.st_mode)) {
        error = EINVAL;
        goto cleanup;
    }
    const bool cloned = fclonefileat(src_fd, AT_FDCWD, target, CLONE_ACL) == 0;
    if (cloned) {
        // fclonefileat returns no descriptor. A replacement before this open
        // cannot be distinguished from the clone in the private staging directory.
        dst_fd = open(target, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC);
    } else {
        if (errno != EXDEV && errno != ENOTSUP && errno != ENOSYS) {
            error = errno;
            goto cleanup;
        }
        constexpr int flags = O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW | O_CLOEXEC;
        dst_fd = open(target, flags, 0600);
    }
    if (dst_fd < 0 || fstat(dst_fd, &created) != 0) {
        error = errno;
        goto cleanup;
    }
    identified = true;
    if (!cloned && fcopyfile(src_fd, dst_fd, nullptr, COPYFILE_ALL) != 0) {
        error = errno;
        goto cleanup;
    }
    // Both operations may retain ACLs inherited from the target directory.
    error = copy_acl(nullptr, src_fd, dst_fd);

cleanup:
    if (dst_fd >= 0 && close(dst_fd) != 0 && error == 0)
        error = errno;
    if (close(src_fd) != 0 && error == 0)
        error = errno;
    // Best effort only: never unlink after a failed open or fstat.
    if (error != 0 && identified && lstat(target, &current) == 0 &&
        created.st_dev == current.st_dev && created.st_ino == current.st_ino)
        (void)unlink(target);
    return error;
}

#ifndef PI_APPLY_EDITS_TEST
#define NAPI_VERSION 8
#include <node_api.h>

enum operation : uint8_t { COPY, INHERIT, LINK, COPY_FILE };
struct job {
    napi_async_work work;
    napi_deferred result;
    enum operation op;
    char source[PATH_MAX], target[PATH_MAX];
    int32_t target_fd;
    int error;
};

static void execute(napi_env, void *data) {
    struct job *job = data;
    switch (job->op) {
    case COPY:
        job->error = copy_acl(job->source, -1, job->target_fd);
        break;
    case INHERIT:
        job->error = inherit_acl(job->source, job->target);
        break;
    case LINK:
        job->error = linkat(AT_FDCWD, job->source, AT_FDCWD, job->target, 0) == 0 ? 0 : errno;
        break;
    case COPY_FILE:
        job->error = copy_file(job->source, job->target);
        break;
    default:
        job->error = EINVAL;
        break;
    }
}

static void complete(napi_env env, napi_status status, void *data) {
    struct job *job = data;
    napi_value result = nullptr;
    if (napi_create_int32(env, status == napi_ok ? job->error : ECANCELED, &result) != napi_ok) {
        if (napi_get_and_clear_last_exception(env, &result) != napi_ok ||
            napi_reject_deferred(env, job->result, result) != napi_ok)
            napi_throw_error(env, nullptr, "Could not reject macOS filesystem work");
    } else if (napi_resolve_deferred(env, job->result, result) != napi_ok) {
        napi_throw_error(env, nullptr, "Could not deliver macOS filesystem result");
    }
    napi_delete_async_work(env, job->work);
    free(job);
}

[[nodiscard]] static bool read_path(napi_env env, napi_value value, char *path) {
    size_t length = 0u;
    size_t copied = 0u;
    return napi_get_value_string_utf8(env, value, nullptr, 0u, &length) == napi_ok && length > 0u &&
           length < (size_t)PATH_MAX &&
           napi_get_value_string_utf8(env, value, path, PATH_MAX, &copied) == napi_ok &&
           copied == length && memchr(path, '\0', copied) == nullptr;
}

[[nodiscard]] static bool read_fd(napi_env env, napi_value value, int32_t *fd) {
    double number = 0;
    return napi_get_value_double(env, value, &number) == napi_ok && number >= 0 &&
           number <= INT32_MAX && (*fd = (int32_t)number) == number;
}

static napi_value submit(napi_env env, napi_callback_info info) {
    napi_value args[2] = {};
    napi_value name = nullptr;
    napi_value promise = nullptr;
    size_t count = 2u;
    void *op = nullptr;
    if (napi_get_cb_info(env, info, &count, args, nullptr, &op) != napi_ok || op == nullptr ||
        count != 2u) {
        napi_throw_type_error(env, nullptr, "Expected a source and destination");
        return nullptr;
    }
    struct job *job = malloc(sizeof(*job));
    if (job == nullptr) {
        napi_throw_error(env, "ENOMEM", "Could not allocate macOS filesystem work");
        return nullptr;
    }
    *job = (struct job){.op = *(const enum operation *)op};
    if (!read_path(env, args[0], job->source) ||
        !(job->op == COPY ? read_fd(env, args[1], &job->target_fd)
                          : read_path(env, args[1], job->target))) {
        napi_throw_type_error(env, nullptr, "Invalid macOS filesystem path or descriptor");
        goto cleanup;
    }
    if (napi_create_string_utf8(env, "pi-apply-edits:macos-fs", NAPI_AUTO_LENGTH, &name) !=
            napi_ok ||
        napi_create_async_work(env, nullptr, name, execute, complete, job, &job->work) != napi_ok ||
        napi_create_promise(env, &job->result, &promise) != napi_ok) {
        napi_throw_error(env, nullptr, "Could not create macOS filesystem work");
        goto cleanup;
    }
    if (napi_queue_async_work(env, job->work) != napi_ok)
        complete(env, napi_cancelled, job);
    return promise;

cleanup:
    if (job->work != nullptr)
        napi_delete_async_work(env, job->work);
    free(job);
    return nullptr;
}

// Node-API defines node_api_module_get_api_version_v1 without a prior prototype.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wmissing-prototypes"
NAPI_MODULE_INIT() {
    napi_value digest = nullptr;
    if (napi_create_string_utf8(env, PI_APPLY_EDITS_SOURCE_DIGEST, NAPI_AUTO_LENGTH, &digest) !=
            napi_ok ||
        napi_set_named_property(env, exports, "sourceDigest", digest) != napi_ok) {
        napi_throw_error(env, nullptr, "Could not export macOS addon source digest");
        return nullptr;
    }
    static const enum operation ops[] = {COPY, INHERIT, LINK, COPY_FILE};
    static const char *const names[] = {"copyAcl", "inheritAcl", "linkEntry", "copyFile"};
    static_assert(sizeof(ops) / sizeof(ops[0]) == sizeof(names) / sizeof(names[0]));
    for (size_t i = 0u; i < sizeof(ops) / sizeof(ops[0]); i++) {
        napi_value function = nullptr;
        if (napi_create_function(env, names[i], NAPI_AUTO_LENGTH, submit, (void *)&ops[i],
                                 &function) != napi_ok ||
            napi_set_named_property(env, exports, names[i], function) != napi_ok) {
            napi_throw_error(env, nullptr, "Could not initialize macOS filesystem addon");
            return nullptr;
        }
    }
    return exports;
}
#pragma clang diagnostic pop
#endif
