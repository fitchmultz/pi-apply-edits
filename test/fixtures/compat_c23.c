#include "../../native/compat_c23.h"
#include <assert.h>
#include <stdio.h>

int main(void) {
    int result = 0;
    assert(!compat_ckd_add(&result, -2, 1) && result == -1);
    assert(compat_ckd_add(&result, INT_MAX, 1));
    assert(!compat_ckd_sub(&result, 2, 3) && result == -1);
    assert(compat_ckd_sub(&result, INT_MIN, 1));
    assert(!compat_ckd_mul(&result, -3, 7) && result == -21);
    assert(compat_ckd_mul(&result, INT_MIN, -1));
    unsigned int size = 0;
    assert(compat_ckd_add(&size, UINT_MAX, 1) && size == 0u);
    assert(compat_ckd_sub(&size, 0u, 1u) && size == UINT_MAX);
    assert(compat_ckd_mul(&size, UINT_MAX, 2u) && size == UINT_MAX - 1u);

    assert(compat_leading_zeros((unsigned char)0) == UCHAR_WIDTH);
    assert(compat_leading_zeros((unsigned char)1) == UCHAR_WIDTH - 1);
    assert(compat_leading_zeros((unsigned short)0) == USHRT_WIDTH);
    assert(compat_leading_zeros((unsigned short)2) == USHRT_WIDTH - 2);
    assert(compat_leading_zeros(0u) == UINT_WIDTH);
    assert(compat_leading_zeros(UINT_MAX) == 0u);
    assert(compat_leading_zeros(0ul) == ULONG_WIDTH);
    assert(compat_leading_zeros(1ul) == ULONG_WIDTH - 1);
    assert(compat_leading_zeros(0ull) == ULLONG_WIDTH);
    assert(compat_leading_zeros(7ull) == ULLONG_WIDTH - 3);

    unsigned char buffer[] = {1, 2, 3, 4};
    compat_c23_wipe(nullptr, 0);
    compat_c23_wipe(buffer + 1, 2);
    assert(buffer[0] == 1 && buffer[1] == 0 && buffer[2] == 0 && buffer[3] == 4);
    puts("PASS: checked arithmetic, leading zeros, and bounded wipe");
}
