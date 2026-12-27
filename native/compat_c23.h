#ifndef COMPAT_C23_H
#define COMPAT_C23_H

#include <limits.h>
#include <stddef.h>
#if __has_include(<string.h>)
#include <string.h>
#endif

#if !defined(COMPAT_C23_FORCE_FALLBACK) && __has_include(<stdckdint.h>)
#include <stdckdint.h>
#define compat_ckd_add(result, a, b) ckd_add((result), (a), (b))
#define compat_ckd_sub(result, a, b) ckd_sub((result), (a), (b))
#define compat_ckd_mul(result, a, b) ckd_mul((result), (a), (b))
#else
#define compat_ckd_add(result, a, b) ((bool)__builtin_add_overflow((a), (b), (result)))
#define compat_ckd_sub(result, a, b) ((bool)__builtin_sub_overflow((a), (b), (result)))
#define compat_ckd_mul(result, a, b) ((bool)__builtin_mul_overflow((a), (b), (result)))
#endif

/* Standard unsigned integer types only. */
#if !defined(COMPAT_C23_FORCE_FALLBACK) && __has_include(<stdbit.h>)
#include <stdbit.h>
#define compat_leading_zeros_uc(value) stdc_leading_zeros_uc(value)
#define compat_leading_zeros_us(value) stdc_leading_zeros_us(value)
#define compat_leading_zeros_ui(value) stdc_leading_zeros_ui(value)
#define compat_leading_zeros_ul(value) stdc_leading_zeros_ul(value)
#define compat_leading_zeros_ull(value) stdc_leading_zeros_ull(value)
#define compat_leading_zeros(value) stdc_leading_zeros(value)
#else
static inline unsigned int compat_leading_zeros_uc(unsigned char value) {
    if (value == 0u) {
        return (unsigned int)UCHAR_WIDTH;
    }
    constexpr unsigned int pad = (unsigned int)(UINT_WIDTH - UCHAR_WIDTH);
    return (unsigned int)__builtin_clz((unsigned int)value) - pad;
}

static inline unsigned int compat_leading_zeros_us(unsigned short value) {
    if (value == 0u) {
        return (unsigned int)USHRT_WIDTH;
    }
    constexpr unsigned int pad = (unsigned int)(UINT_WIDTH - USHRT_WIDTH);
    return (unsigned int)__builtin_clz((unsigned int)value) - pad;
}

static inline unsigned int compat_leading_zeros_ui(unsigned int value) {
    return value == 0u ? (unsigned int)UINT_WIDTH : (unsigned int)__builtin_clz(value);
}

static inline unsigned int compat_leading_zeros_ul(unsigned long value) {
    return value == 0ul ? (unsigned int)ULONG_WIDTH : (unsigned int)__builtin_clzl(value);
}

static inline unsigned int compat_leading_zeros_ull(unsigned long long value) {
    return value == 0ull ? (unsigned int)ULLONG_WIDTH : (unsigned int)__builtin_clzll(value);
}

#define compat_leading_zeros(value)              \
    _Generic((value),                            \
        unsigned char: compat_leading_zeros_uc,  \
        unsigned short: compat_leading_zeros_us, \
        unsigned int: compat_leading_zeros_ui,   \
        unsigned long: compat_leading_zeros_ul,  \
        unsigned long long: compat_leading_zeros_ull)(value)
#endif

#if defined(HAVE_MEMSET_EXPLICIT)
#define COMPAT_C23_USE_MEMSET_EXPLICIT (HAVE_MEMSET_EXPLICIT)
#elif __has_include(<string.h>) &&                                                                 \
    ((defined(__STDC_VERSION_STRING_H__) && (__STDC_VERSION_STRING_H__ >= 202311L)) ||             \
     (defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 43)) &&        \
      (defined(_ISOC23_SOURCE) || defined(_GNU_SOURCE) || __STDC_VERSION__ >= 202311L)) ||         \
     (defined(__BIONIC__) && defined(__ANDROID_API__) && (__ANDROID_API__ >= 34)))
#define COMPAT_C23_USE_MEMSET_EXPLICIT 1
#else
#define COMPAT_C23_USE_MEMSET_EXPLICIT 0
#endif

#if defined(HAVE_EXPLICIT_BZERO)
#define COMPAT_C23_USE_EXPLICIT_BZERO (HAVE_EXPLICIT_BZERO)
#elif __has_include(<string.h>) &&                                                                 \
    ((defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 25)) &&        \
      defined(__USE_MISC)) ||                                                                      \
     ((defined(__OpenBSD__) || defined(__FreeBSD__)) && defined(__BSD_VISIBLE) && __BSD_VISIBLE))
#define COMPAT_C23_USE_EXPLICIT_BZERO 1
#else
#define COMPAT_C23_USE_EXPLICIT_BZERO 0
#endif

static inline void compat_c23_wipe(void *ptr, size_t len) {
    if (len == 0u) {
        return;
    }
#if !defined(COMPAT_C23_FORCE_FALLBACK) && __has_include(<string.h>) &&                            \
    COMPAT_C23_USE_MEMSET_EXPLICIT
    memset_explicit(ptr, 0, len);
#elif !defined(COMPAT_C23_FORCE_FALLBACK) && __has_include(<string.h>) &&                          \
    COMPAT_C23_USE_EXPLICIT_BZERO
    explicit_bzero(ptr, len);
#else
    volatile unsigned char *p = (volatile unsigned char *)ptr;
    for (size_t i = 0u; i < len; ++i) {
        p[i] = 0u;
    }
#if defined(__GNUC__) || defined(__clang__)
    __asm__ __volatile__("" : : "r"(ptr) : "memory");
#endif
#endif
}

#endif
