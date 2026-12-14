#define NAPI_VERSION 8
#include <copyfile.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <node_api.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <unistd.h>

// Darwin uses NULL/ENOENT for an existing object with no extended ACL.
static int copy_acl(const char *source, int target) {
  acl_t acl = acl_get_file(source, ACL_TYPE_EXTENDED);
  if (!acl) {
    if (errno != ENOENT)
      return errno;
    struct stat info;
    if (stat(source, &info) < 0)
      return errno;
    acl_t existing = acl_get_fd_np(target, ACL_TYPE_EXTENDED);
    if (!existing)
      return errno == ENOENT ? 0 : errno;
    acl_free(existing);
    acl = acl_init(0);
    if (!acl)
      return errno;
  }
  int error = acl_set_fd_np(target, acl, ACL_TYPE_EXTENDED) == 0 ? 0 : errno;
  acl_free(acl);
  return error;
}

static int forward_entries(acl_t acl, const char *target) {
  acl_entry_t entry;
  for (int pos = ACL_FIRST_ENTRY; acl_get_entry(acl, pos, &entry) == 0;
       pos = ACL_NEXT_ENTRY) {
    acl_flagset_t flags;
    if (acl_get_flagset_np(entry, &flags) ||
        acl_add_flag_np(flags, ACL_ENTRY_ONLY_INHERIT))
      return errno;
  }
  // Darwin signals the end of a valid ACL with -1/EINVAL.
  if (errno != EINVAL)
    return errno;
  return acl_set_link_np(target, ACL_TYPE_EXTENDED, acl) == 0 ? 0 : errno;
}

static int inherit_acl(const char *source, const char *target) {
  acl_t acl = acl_get_file(source, ACL_TYPE_EXTENDED);
  if (!acl) {
    if (errno != ENOENT)
      return errno;
    struct stat info;
    return stat(source, &info) == 0 ? 0 : errno;
  }
  int error = forward_entries(acl, target);
  acl_free(acl);
  return error;
}

static void unlink_if_same_inode(const char *path, const struct stat *owned) {
  struct stat current;
  if (lstat(path, &current) == 0 && current.st_dev == owned->st_dev &&
      current.st_ino == owned->st_ino) {
    (void)unlink(path);
  }
}

static int fallback_copy_file(const char *source, const char *target) {
  int src_fd = open(source, O_RDONLY | O_NOFOLLOW);
  if (src_fd < 0)
    return errno;
  int dst_fd = open(target, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0600);
  if (dst_fd < 0) {
    int err = errno;
    close(src_fd);
    return err;
  }
  struct stat created;
  int has_stat = fstat(dst_fd, &created) == 0;
  int err = fcopyfile(src_fd, dst_fd, NULL, COPYFILE_ALL) == 0 ? 0 : errno;
  if (err == 0) {
    err = copy_acl(source, dst_fd);
  }
  close(src_fd);
  close(dst_fd);
  if (err != 0 && has_stat) {
    unlink_if_same_inode(target, &created);
  }
  return err;
}

static int copy_file(const char *source, const char *target) {
  // clonefile(2) is atomic and never creates or modifies target on failure.
  if (clonefile(source, target, CLONE_NOFOLLOW | CLONE_ACL) != 0) {
    int err = errno;
    if (err == EXDEV || err == ENOTSUP || err == ENOSYS) {
      return fallback_copy_file(source, target);
    }
    return err;
  }
  // clonefile(2) still applies target-directory inherited ACLs, so reconcile
  // the target ACL exactly to source using an identity-checked descriptor.
  int fd = open(target, O_EVTONLY | O_NOFOLLOW);
  if (fd < 0)
    return errno;
  struct stat created;
  int has_stat = fstat(fd, &created) == 0;
  int acl_err = copy_acl(source, fd);
  close(fd);
  if (acl_err != 0 && has_stat) {
    unlink_if_same_inode(target, &created);
  }
  return acl_err;
}

enum operation { COPY, INHERIT, LINK, COPY_FILE };
struct job {
  napi_async_work work;
  napi_deferred result;
  enum operation op;
  char source[PATH_MAX], target[PATH_MAX];
  int32_t target_fd;
  int error;
};

static void execute(napi_env env, void *data) {
  (void)env;
  struct job *job = data;
  switch (job->op) {
  case COPY:
    job->error = copy_acl(job->source, job->target_fd);
    break;
  case INHERIT:
    job->error = inherit_acl(job->source, job->target);
    break;
  case LINK:
    job->error = linkat(AT_FDCWD, job->source, AT_FDCWD, job->target, 0) == 0
                     ? 0
                     : errno;
    break;
  case COPY_FILE:
    job->error = copy_file(job->source, job->target);
    break;
  }
}

static void complete(napi_env env, napi_status status, void *data) {
  struct job *job = data;
  napi_value result;
  if (napi_create_int32(env, status == napi_ok ? job->error : ECANCELED,
                        &result) != napi_ok ||
      napi_resolve_deferred(env, job->result, result) != napi_ok)
    napi_throw_error(env, NULL, "Could not deliver macOS filesystem result");
  napi_delete_async_work(env, job->work);
  free(job);
}

static int read_path(napi_env env, napi_value value, char *path) {
  size_t length, copied;
  return napi_get_value_string_utf8(env, value, NULL, 0, &length) == napi_ok &&
         length > 0 && length < PATH_MAX &&
         napi_get_value_string_utf8(env, value, path, PATH_MAX, &copied) ==
             napi_ok &&
         copied == length && memchr(path, '\0', copied) == NULL;
}

static int read_fd(napi_env env, napi_value value, int32_t *fd) {
  double number;
  return napi_get_value_double(env, value, &number) == napi_ok && number >= 0 &&
         number <= INT32_MAX && (*fd = (int32_t)number) == number;
}

static napi_value submit(napi_env env, napi_callback_info info) {
  napi_value args[2], name, promise;
  size_t count = 2;
  void *op;
  if (napi_get_cb_info(env, info, &count, args, NULL, &op) != napi_ok ||
      count != 2) {
    napi_throw_type_error(env, NULL, "Expected a source and destination");
    return NULL;
  }
  struct job *job = calloc(1, sizeof(*job));
  if (!job) {
    napi_throw_error(env, "ENOMEM", "Could not allocate macOS filesystem work");
    return NULL;
  }
  job->op = *(const enum operation *)op;
  if (!read_path(env, args[0], job->source) ||
      !(job->op == COPY ? read_fd(env, args[1], &job->target_fd)
                        : read_path(env, args[1], job->target))) {
    free(job);
    napi_throw_type_error(env, NULL,
                          "Invalid macOS filesystem path or descriptor");
    return NULL;
  }
  if (napi_create_string_utf8(env, "pi-apply-edits:macos-fs", NAPI_AUTO_LENGTH,
                              &name) != napi_ok ||
      napi_create_promise(env, &job->result, &promise) != napi_ok ||
      napi_create_async_work(env, NULL, name, execute, complete, job,
                             &job->work) != napi_ok ||
      napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work)
      napi_delete_async_work(env, job->work);
    free(job);
    napi_throw_error(env, NULL, "Could not queue macOS filesystem work");
    return NULL;
  }
  return promise;
}

NAPI_MODULE_INIT() {
  napi_value digest;
  if (napi_create_string_utf8(env, PI_APPLY_EDITS_SOURCE_DIGEST,
                              NAPI_AUTO_LENGTH, &digest) != napi_ok ||
      napi_set_named_property(env, exports, "sourceDigest", digest) !=
          napi_ok) {
    napi_throw_error(env, NULL, "Could not export macOS addon source digest");
    return NULL;
  }
  static enum operation ops[] = {COPY, INHERIT, LINK, COPY_FILE};
  const char *names[] = {"copyAcl", "inheritAcl", "linkEntry", "copyFile"};
  for (size_t i = 0; i < sizeof(ops) / sizeof(ops[0]); i++) {
    napi_value function;
    if (napi_create_function(env, names[i], NAPI_AUTO_LENGTH, submit, &ops[i],
                             &function) != napi_ok ||
        napi_set_named_property(env, exports, names[i], function) != napi_ok) {
      napi_throw_error(env, NULL,
                       "Could not initialize macOS filesystem addon");
      return NULL;
    }
  }
  return exports;
}
