/* duck_expf, duck_sqrt and duck_atan2 against the host's libm. */
#include "duck_math.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>

int main(void)
{
    double worst_exp = 0.0;
    for (int i = -900000; i <= 100000; ++i) {
        const float x = (float)i * 1e-4f; /* -90 .. 10, the ELU input range and beyond */
        const double want = exp((double)x), got = duck_expf(x);
        if (x < -87.3f) { assert(got == 0.0); continue; }
        const double rel = fabs(got - want) / want;
        if (rel > worst_exp) { worst_exp = rel; }
    }
    assert(worst_exp < 3e-7); /* about 2.5 float ulp */
    assert(duck_expf(0.0f) == 1.0f);

    double worst_sqrt = 0.0;
    for (int i = 1; i <= 200000; ++i) {
        const double x = (double)i * 1.7e-3 + 1e-9 * i * i;
        const double rel = fabs(duck_sqrt(x) - sqrt(x)) / sqrt(x);
        if (rel > worst_sqrt) { worst_sqrt = rel; }
    }
    assert(worst_sqrt <= 2.3e-16); /* within 1 double ulp */
    assert(duck_sqrt(0.0) == 0.0 && duck_sqrt(-1.0) == 0.0 && duck_sqrt(4.0) == 2.0);
    /* atan2 in ulp of libm's result, for the on-board calibration (calib.c) */
    double worst_atan = 0.0;
    for (int i = -300; i <= 300; ++i) {
        for (int j = -300; j <= 300; ++j) {
            const double y = i * 0.0137, x = j * 0.0119;
            if (i == 0 && j == 0) { continue; }
            const double a = atan2(y, x);
            worst_atan = fmax(worst_atan, fabs(duck_atan2(y, x) - a) / (nextafter(fabs(a), INFINITY) - fabs(a)));
        }
    }
    assert(worst_atan <= 3.0);
    assert(duck_atan2(0.0, 0.0) == 0.0 && duck_atan2(0.0, 1.0) == 0.0);
    printf("math: expf max rel error %.2e, sqrt max rel error %.2e, atan2 %.0f ulp\n", worst_exp, worst_sqrt, worst_atan);
    return 0;
}
