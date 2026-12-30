#ifndef PI_APPLY_EDITS_FIXTURE_CHECK_H
#define PI_APPLY_EDITS_FIXTURE_CHECK_H

#include <stdio.h>
#include <stdlib.h>

#define CHECK(expr)                                                                  \
    do {                                                                             \
        if (!(expr)) {                                                               \
            fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__, __LINE__, #expr); \
            exit(1);                                                                 \
        }                                                                            \
    } while (false)

#endif
