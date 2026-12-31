#include "../../native/compat_c23.h"
#include "check.h"
#include <stdio.h>
#include <stdlib.h>

int main(void) {
    int result = 0;
    CHECK(!compat_ckd_add(&result, -2, 1) && result == -1);
    CHECK(compat_ckd_add(&result, INT_MAX, 1));
    CHECK(!compat_ckd_sub(&result, 2, 3) && result == -1);
    CHECK(compat_ckd_sub(&result, INT_MIN, 1));
    CHECK(!compat_ckd_mul(&result, -3, 7) && result == -21);
    CHECK(compat_ckd_mul(&result, INT_MIN, -1));
    unsigned int size = 0u;
    CHECK(compat_ckd_add(&size, UINT_MAX, 1u) && size == 0u);
    CHECK(compat_ckd_sub(&size, 0u, 1u) && size == UINT_MAX);
    CHECK(compat_ckd_mul(&size, UINT_MAX, 2u) && size == UINT_MAX - 1u);
    CHECK(!ckd_add(&size, 2u, 3u) && size == 5u);
    CHECK(ckd_sub(&size, 0u, 1u) && size == UINT_MAX);
    CHECK(!ckd_mul(&size, 2u, 3u) && size == 6u);

    CHECK(compat_leading_zeros((unsigned char)0) == UCHAR_WIDTH);
    CHECK(compat_leading_zeros((unsigned char)1) == UCHAR_WIDTH - 1);
    CHECK(compat_leading_zeros((unsigned short)0) == USHRT_WIDTH);
    CHECK(compat_leading_zeros((unsigned short)2) == USHRT_WIDTH - 2);
    CHECK(compat_leading_zeros(0u) == UINT_WIDTH);
    CHECK(compat_leading_zeros(UINT_MAX) == 0u);
    CHECK(compat_leading_zeros(0ul) == ULONG_WIDTH);
    CHECK(compat_leading_zeros(1ul) == ULONG_WIDTH - 1);
    CHECK(compat_leading_zeros(0ull) == ULLONG_WIDTH);
    CHECK(compat_leading_zeros(7ull) == ULLONG_WIDTH - 3);

    unsigned char buffer[] = {1u, 2u, 3u, 4u};
    compat_c23_wipe(nullptr, 0u);
    compat_c23_wipe(nullptr, 4u);
    compat_c23_wipe(buffer + 1, 2u);
    CHECK(buffer[0] == 1u && buffer[1] == 0u && buffer[2] == 0u && buffer[3] == 4u);

    constexpr size_t alignment = 64u;
    constexpr size_t allocation = 128u;
#if defined(__BIONIC__) && __ANDROID_API__ < 28
    // Bionic exposes aligned_alloc starting at API 28. The API 24 fallback calls free.
    void *aligned = nullptr;
    CHECK(posix_memalign(&aligned, alignment, allocation) == 0);
#else
    void *aligned = aligned_alloc(alignment, allocation);
#endif
    CHECK(aligned != nullptr);
    compat_c23_free_aligned(aligned, alignment, allocation);
    compat_c23_free_aligned(nullptr, alignment, allocation);

    constexpr size_t granule = COMPAT_C23_ASAN_GRANULE;
    CHECK(compat_c23_round_up_asan_granule(0u) == 0u);
    CHECK(compat_c23_round_up_asan_granule(granule) == granule);
    CHECK(compat_c23_round_up_asan_granule(granule + 1u) == 2u * granule);
    CHECK(compat_c23_round_up_asan_granule(SIZE_MAX) == 0u);
    alignas(granule) unsigned char region[2u * granule] = {};
    compat_c23_poison_region(region, 1u);
#if COMPAT_C23_HAS_ASAN
    CHECK(__asan_address_is_poisoned(region) != 0);
    CHECK(__asan_address_is_poisoned(region + granule - 1u) != 0);
    CHECK(__asan_address_is_poisoned(region + granule) == 0);
#endif
    compat_c23_unpoison_region(region, granule);
#if COMPAT_C23_HAS_ASAN
    CHECK(__asan_address_is_poisoned(region) == 0);
    CHECK(__asan_address_is_poisoned(region + granule - 1u) == 0);
#endif
    puts("PASS: checked arithmetic, leading zeros, bounded wipe, aligned free, and ASan granules");
}
