#define _GNU_SOURCE
#define NAPI_VERSION 8
#include "linux-fs.h"
#include <node_api.h>
#include <string.h>

enum operation : uint8_t { GET, LIST, EXCHANGE, NO_REPLACE };

struct job {
    napi_async_work work;
    napi_deferred promise;
    enum operation operation;
    int fd;
    char path[PATH_MAX];
    char argument[PATH_MAX];
    struct attribute attribute;
    int error;
};

static void execute(napi_env, void *data) {
    struct job *job = data;
    switch (job->operation) {
    case GET:
    case LIST:
        job->error = read_attribute(
            job->path, job->fd, job->operation == GET ? job->argument : nullptr, &job->attribute);
        break;
    case EXCHANGE:
    case NO_REPLACE:
        job->error = rename_entry(job->path, job->argument,
                                  job->operation == EXCHANGE ? RENAME_EXCHANGE : RENAME_NOREPLACE);
        break;
    default:
        job->error = EINVAL;
        break;
    }
}

// Zero denotes a successful rename. A present xattr (including an empty
// value) is always a Buffer, distinct from every syscall error number.
static void complete(napi_env env, napi_status status, void *data) {
    struct job *job = data;
    napi_value result = nullptr;
    if (status != napi_ok)
        job->error = ECANCELED;
    const napi_status created = job->error == 0 && job->attribute.data != nullptr
                                    ? napi_create_buffer_copy(env, job->attribute.length,
                                                              job->attribute.data, nullptr, &result)
                                    : napi_create_int32(env, job->error, &result);
    // A pending exception must be cleared before rejecting the deferred.
    if (created != napi_ok) {
        if (napi_get_and_clear_last_exception(env, &result) != napi_ok ||
            napi_reject_deferred(env, job->promise, result) != napi_ok)
            napi_throw_error(env, nullptr, "Could not reject Linux filesystem work");
    } else if (napi_resolve_deferred(env, job->promise, result) != napi_ok) {
        napi_throw_error(env, nullptr, "Could not deliver Linux filesystem result");
    }
    napi_delete_async_work(env, job->work);
    free(job->attribute.data);
    free(job);
}

[[nodiscard]] static bool read_string(napi_env env, napi_value value, char *buffer) {
    size_t length = 0u;
    size_t size = 0u;
    size_t copied = 0u;
    if (napi_get_value_string_utf8(env, value, nullptr, 0u, &length) != napi_ok ||
        !fits_path(length, &size) ||
        napi_get_value_string_utf8(env, value, buffer, size, &copied) != napi_ok ||
        copied != length)
        return false;
    if (copied > 0u)
        return memchr(buffer, '\0', copied) == nullptr;
    return false;
}

[[nodiscard]] static bool read_source(napi_env env, napi_value value, struct job *job) {
    double fd = 0;
    if ((job->operation == GET || job->operation == LIST) &&
        napi_get_value_double(env, value, &fd) == napi_ok) {
        if (!(fd >= 0 && fd <= INT32_MAX))
            return false;
        job->fd = (int)fd;
        return job->fd == fd;
    }
    job->fd = -1;
    return read_string(env, value, job->path);
}

static napi_value submit(napi_env env, napi_callback_info info) {
    napi_value args[2] = {};
    napi_value name = nullptr;
    napi_value promise = nullptr;
    size_t count = 2u;
    void *operation = nullptr;
    if (napi_get_cb_info(env, info, &count, args, nullptr, &operation) != napi_ok ||
        operation == nullptr)
        return nullptr;
    struct job *job = malloc(sizeof(*job));
    if (job == nullptr) {
        napi_throw_error(env, "ENOMEM", "Could not allocate Linux filesystem work");
        return nullptr;
    }
    *job = (struct job){.operation = *(const enum operation *)operation};
    if (count != (job->operation == LIST ? 1u : 2u) || !read_source(env, args[0], job) ||
        (count == 2u && !read_string(env, args[1], job->argument))) {
        napi_throw_type_error(env, nullptr, "Invalid Linux filesystem arguments");
        goto cleanup;
    }
    if (napi_create_string_utf8(env, "pi-apply-edits:linux-fs", NAPI_AUTO_LENGTH, &name) !=
            napi_ok ||
        napi_create_async_work(env, nullptr, name, execute, complete, job, &job->work) != napi_ok ||
        napi_create_promise(env, &job->promise, &promise) != napi_ok) {
        napi_throw_error(env, nullptr, "Could not create Linux filesystem work");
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
#if defined(__clang__)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wmissing-prototypes"
#elif defined(__GNUC__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wmissing-prototypes"
#endif
NAPI_MODULE_INIT() {
    napi_value digest = nullptr;
    if (napi_create_string_utf8(env, PI_APPLY_EDITS_SOURCE_DIGEST, NAPI_AUTO_LENGTH, &digest) !=
            napi_ok ||
        napi_set_named_property(env, exports, "sourceDigest", digest) != napi_ok)
        goto failed;
    static const enum operation operations[] = {GET, LIST, EXCHANGE, NO_REPLACE};
    static const char *const names[] = {"getXattr", "listXattrs", "exchange", "noReplace"};
    static_assert(sizeof(operations) / sizeof(operations[0]) == sizeof(names) / sizeof(names[0]));
    for (size_t i = 0u; i < sizeof(operations) / sizeof(operations[0]); ++i) {
        napi_value function = nullptr;
        if (napi_create_function(env, names[i], NAPI_AUTO_LENGTH, submit, (void *)&operations[i],
                                 &function) != napi_ok ||
            napi_set_named_property(env, exports, names[i], function) != napi_ok)
            goto failed;
    }
    return exports;
failed:
    napi_throw_error(env, nullptr, "Could not initialize Linux filesystem addon");
    return nullptr;
}
#if defined(__clang__)
#pragma clang diagnostic pop
#elif defined(__GNUC__)
#pragma GCC diagnostic pop
#endif
