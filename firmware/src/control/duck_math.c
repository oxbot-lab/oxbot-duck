#include "duck_math.h"
#include <stdint.h>

float duck_expf(float x)
{
    /* ELU 只会传进 x <= 0；上限让 2^k 保持是规格化的 float。 */
    if (x < -87.3f) { return 0.0f; }
    if (x > 88.0f) { x = 88.0f; }
    /* x = k ln2 + r，|r| <= ln2/2；ln2 拆成两段，这样 k*LN2_HI 是精确的。 */
    const float k = (float)(int32_t)(x * 1.44269504f + (x < 0.0f ? -0.5f : 0.5f));
    const float r = (x - k * 0.693145751953125f) - k * 1.428606765330187e-06f;
    /* 泰勒级数取到 r^7：|r| <= 0.347 时截断的相对误差小于 1e-8。 */
    float p = 1.0f / 5040.0f;
    p = p * r + 1.0f / 720.0f;
    p = p * r + 1.0f / 120.0f;
    p = p * r + 1.0f / 24.0f;
    p = p * r + 1.0f / 6.0f;
    p = p * r + 0.5f;
    p = p * r + 1.0f;
    p = p * r + 1.0f;
    union { uint32_t u; float f; } scale = {.u = (uint32_t)((int32_t)k + 127) << 23};
    return p * scale.f;
}

double duck_sqrt(double x)
{
    if (!(x > 0.0)) { return 0.0; }
    /* 硬件单精度的初值（约 2^-24），再做两步牛顿迭代。 */
    double y = (double)__builtin_sqrtf((float)x);
    y = 0.5 * (y + x / y);
    y = 0.5 * (y + x / y);
    return y;
}

#define PI_2 1.57079632679489661923
#define PI_6 0.52359877559829887308
#define SQRT3 1.73205080756887729353
#define TAN_PI_12 0.26794919243112270647

/* 0 <= t <= 1 时的 atan(t)：t 大于 tan(pi/12) 时用
 * atan t = pi/6 + atan((t sqrt3 - 1) / (sqrt3 + t))，然后对 |u| <= tan(pi/12) 用泰勒级数的
 * 奇次项，取到 u^31。 */
static double atan_unit(double t)
{
    double offset = 0.0;
    if (t > TAN_PI_12) {
        t = (t * SQRT3 - 1.0) / (SQRT3 + t);
        offset = PI_6;
    }
    const double t2 = t * t;
    double p = 0.0;
    for (int n = 15; n >= 1; --n) { p = p * t2 + ((n & 1) ? -1.0 : 1.0) / (double)(2 * n + 1); }
    return offset + (t + t * t2 * p);
}

double duck_atan2(double y, double x)
{
    const double ax = x < 0.0 ? -x : x, ay = y < 0.0 ? -y : y;
    if (ax == 0.0 && ay == 0.0) { return 0.0; }
    double a = ay <= ax ? atan_unit(ay / ax) : PI_2 - atan_unit(ax / ay);
    if (x < 0.0) { a = 2.0 * PI_2 - a; }
    return y < 0.0 ? -a : a;
}
