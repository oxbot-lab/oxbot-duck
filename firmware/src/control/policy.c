#include "policy.h"
#include "duck_math.h"
#include <stddef.h>

float policy_half_to_float(uint16_t half)
{
#if defined(__ARM_FP16_FORMAT_IEEE)
    /* 在 Cortex-M4F（和 AArch64 的主机）上是一条 VCVTB。 */
    union { uint16_t u; __fp16 h; } v = {.u = half};
    return (float)v.h;
#else
    const uint32_t sign = (uint32_t)(half & 0x8000u) << 16;
    uint32_t exponent = (half >> 10) & 0x1fu, mantissa = half & 0x3ffu, bits;
    if (exponent == 0x1fu) {
        bits = sign | 0x7f800000u | (mantissa << 13);
    } else if (exponent != 0u) {
        bits = sign | ((exponent + 112u) << 23) | (mantissa << 13);
    } else if (mantissa == 0u) {
        bits = sign;
    } else { /* 非规格化的半精度数：规格化 */
        exponent = 113u;
        while (!(mantissa & 0x400u)) { mantissa <<= 1; --exponent; }
        bits = sign | (exponent << 23) | ((mantissa & 0x3ffu) << 13);
    }
    union { uint32_t u; float f; } out = {.u = bits};
    return out.f;
#endif
}

/* r0、r1 两行乘同一组输入，一次八个，这样每个输入读一次就算两个输出。n 是补齐后的行长。
 * 求和：偶数位的输入加到 a0/b0，奇数位的加到 a1/b1，按输入的顺序；下面两个版本都照这个来。 */
#if defined(__ARM_ARCH_7EM__) && defined(__ARM_FP16_FORMAT_IEEE)
/* Cortex-M4F：每行的 16 字节用一次 VLDM 连着读进来，VCVTB/VCVTT 直接转换 FPU 寄存器的
 * 低/高半边。144 MHz 下一次推理 8.4 ms；同一个循环用 C 编出来（一次读一个）是 10.0 ms，
 * 最早那个一次算一行、每个权重用 LDRH + VMOV 的内核是 15.8 ms。权重放在 SRAM 里而不是
 * 零等待区里没有差别（2026-10-20 测的），所以剩下的就是 FPU 本身。寄存器：s0-s3 是第 0 行的
 * 权重对，s4-s7 是第 1 行的权重对，s8-s15 是输入，s16-s19 是 a0 a1 b0 b1，s20-s21 是乘积。 */
#define MAC2(PAIR0, PAIR1, CVT, X, A, B)          \
    CVT ".f32.f16 s20, " PAIR0 "\n\t"             \
    CVT ".f32.f16 s21, " PAIR1 "\n\t"             \
    "vmul.f32 s20, s20, " X "\n\t"                \
    "vmul.f32 s21, s21, " X "\n\t"                \
    "vadd.f32 " A ", " A ", s20\n\t"              \
    "vadd.f32 " B ", " B ", s21\n\t"

static void dot2(const uint16_t *r0, const uint16_t *r1, const float *x, unsigned n, float out[2])
{
    float sa, sb;
    __asm__ volatile(
        "vmov s16, %[zero]\n\t"
        "vmov s17, %[zero]\n\t"
        "vmov s18, %[zero]\n\t"
        "vmov s19, %[zero]\n\t"
        "1:\n\t"
        "vldmia %[x]!, {s8-s15}\n\t"
        "vldmia %[r0]!, {s0-s3}\n\t"
        "vldmia %[r1]!, {s4-s7}\n\t"
        MAC2("s0", "s4", "vcvtb", "s8", "s16", "s18")
        MAC2("s0", "s4", "vcvtt", "s9", "s17", "s19")
        MAC2("s1", "s5", "vcvtb", "s10", "s16", "s18")
        MAC2("s1", "s5", "vcvtt", "s11", "s17", "s19")
        MAC2("s2", "s6", "vcvtb", "s12", "s16", "s18")
        MAC2("s2", "s6", "vcvtt", "s13", "s17", "s19")
        MAC2("s3", "s7", "vcvtb", "s14", "s16", "s18")
        MAC2("s3", "s7", "vcvtt", "s15", "s17", "s19")
        "subs %[n], %[n], #8\n\t"
        "bne 1b\n\t"
        "vadd.f32 %[sa], s16, s17\n\t"
        "vadd.f32 %[sb], s18, s19\n\t"
        : [sa] "=t"(sa), [sb] "=t"(sb), [r0] "+r"(r0), [r1] "+r"(r1), [x] "+r"(x), [n] "+r"(n)
        : [zero] "r"(0u)
        : "s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "s12", "s13",
          "s14", "s15", "s16", "s17", "s18", "s19", "s20", "s21", "cc", "memory");
    out[0] = sa;
    out[1] = sb;
}
#undef MAC2
#else
static float half_lo(const uint16_t *w) { return policy_half_to_float(w[0]); }
static float half_hi(const uint16_t *w) { return policy_half_to_float(w[1]); }

static void dot2(const uint16_t *r0, const uint16_t *r1, const float *x, unsigned n, float out[2])
{
    float a0 = 0.0f, a1 = 0.0f, b0 = 0.0f, b1 = 0.0f;
    for (unsigned i = 0; i < n; i += 2u) {
        a0 += half_lo(r0 + i) * x[i];
        b0 += half_lo(r1 + i) * x[i];
        a1 += half_hi(r0 + i) * x[i + 1u];
        b1 += half_hi(r1 + i) * x[i + 1u];
    }
    out[0] = a0 + a1;
    out[1] = b0 + b1;
}
#endif

/* ONNX 的 Elu，alpha 为 1：x >= 0 时是 x，否则是 exp(x) - 1。 */
static float activate(float v, bool elu) { return (!elu || v >= 0.0f) ? v : duck_expf(v) - 1.0f; }

/* x 里有 layer->stride 个输入；layer->in 之后的必须是 0。 */
static void dense(const policy_layer_t *layer, const float *x, float *y, bool elu)
{
    const unsigned n = layer->stride;
    float s[2];
    unsigned o = 0;
    for (; o + 2u <= layer->out; o += 2u) {
        const uint16_t *row = layer->weight + (uint32_t)o * n;
        dot2(row, row + n, x, n, s);
        y[o] = activate(s[0] + layer->bias[o], elu);
        y[o + 1u] = activate(s[1] + layer->bias[o + 1u], elu);
    }
    if (o < layer->out) { /* 行数为奇数时的最后一行：把它当两行来算 */
        const uint16_t *row = layer->weight + (uint32_t)o * n;
        dot2(row, row, x, n, s);
        y[o] = activate(s[0] + layer->bias[o], elu);
    }
}

/* INT8 的层。输入每层缩放成 int16 一次（最大的 |值| 变成 32767），每组 `group` 个输入在
 * int32 里精确求和（最多 512 * 32767 * 127 < 2^31），然后在 float 里乘上这一组的权重缩放系数
 * 和输入的步长。 */
#define INPUT_STEPS 32767.0f

/* 四舍五入，正好一半时远离零；NaN 取最负的那一级。 */
static int16_t round_s16(float v)
{
    if (!(v > -INPUT_STEPS)) { return (int16_t)-32767; }
    if (v > INPUT_STEPS) { return (int16_t)32767; }
    return (int16_t)(v >= 0.0f ? (int32_t)(v + 0.5f) : -(int32_t)(0.5f - v));
}

static float quantize_input(const float *x, unsigned n, int16_t *xq)
{
    float peak = 0.0f;
    for (unsigned i = 0; i < n; ++i) {
        const float m = x[i] < 0.0f ? -x[i] : x[i];
        if (m > peak) { peak = m; }
    }
    const float step = peak > 0.0f ? peak / INPUT_STEPS : 1.0f;
    for (unsigned i = 0; i < n; ++i) { xq[i] = round_s16(x[i] / step); }
    return step;
}

#if defined(__ARM_FEATURE_DSP)
#include <arm_acle.h>
typedef uint32_t word_t __attribute__((may_alias));

/* Cortex-M4：一次读四个权重。SXTB16 给第 0、2 字节做符号扩展，ROR 8 之后是第 1、3 字节，
 * 所以按 w0 w2 w1 w3 的顺序存，得到的 int16 对是 (w0, w1) 和 (w2, w3)，SMLAD 拿它们乘
 * (x0, x1) 和 (x2, x3)。 */
static void dot2_q(const int8_t *r0, const int8_t *r1, const int16_t *x, unsigned n, int32_t out[2])
{
    const word_t *p = (const word_t *)r0, *q = (const word_t *)r1, *xp = (const word_t *)x;
    int32_t a = 0, b = 0;
    for (unsigned i = 0; i < n / 4u; ++i) {
        const uint32_t x01 = xp[2u * i], x23 = xp[2u * i + 1u], wp = p[i], wq = q[i];
        a = __smlad(__sxtb16(wp), x01, a);
        a = __smlad(__sxtb16(__ror(wp, 8u)), x23, a);
        b = __smlad(__sxtb16(wq), x01, b);
        b = __smlad(__sxtb16(__ror(wq, 8u)), x23, b);
    }
    out[0] = a;
    out[1] = b;
}
#else
static int32_t dot_q(const int8_t *r, const int16_t *x, unsigned n)
{
    int32_t s = 0;
    for (unsigned i = 0; i < n; i += 4u) { /* 存的顺序是 w0 w2 w1 w3 */
        s += r[i] * x[i] + r[i + 2u] * x[i + 1u] + r[i + 1u] * x[i + 2u] + r[i + 3u] * x[i + 3u];
    }
    return s;
}

static void dot2_q(const int8_t *r0, const int8_t *r1, const int16_t *x, unsigned n, int32_t out[2])
{
    out[0] = dot_q(r0, x, n);
    out[1] = dot_q(r1, x, n);
}
#endif

static void dense_q(const policy_layer_t *layer, const float *x, float *y, bool elu)
{
    static _Alignas(4) int16_t xq[POLICY_MAX_WIDTH];
    const unsigned n = layer->stride, g = layer->group, groups = n / g;
    const float step = quantize_input(x, n, xq);
    int32_t s[2];
    for (unsigned o = 0; o < layer->out; o += 2u) {
        const bool pair = o + 1u < layer->out; /* 行数为奇数时，最后一行当两行算 */
        const int8_t *r0 = layer->weight_q + (uint32_t)o * n, *r1 = pair ? r0 + n : r0;
        const float *c0 = layer->scale + (uint32_t)o * groups, *c1 = pair ? c0 + groups : c0;
        float a0 = 0.0f, a1 = 0.0f;
        for (unsigned k = 0; k < groups; ++k) {
            dot2_q(r0 + k * g, r1 + k * g, xq + k * g, g, s);
            a0 += (float)s[0] * c0[k];
            a1 += (float)s[1] * c1[k];
        }
        y[o] = activate(a0 * step + layer->bias[o], elu);
        if (pair) { y[o + 1u] = activate(a1 * step + layer->bias[o + 1u], elu); }
    }
}

void policy_run(const policy_model_t *model, const float obs[POLICY_OBS],
                float action[POLICY_ACTIONS])
{
    static float a[POLICY_MAX_WIDTH], b[POLICY_MAX_WIDTH];
    for (unsigned i = 0; i < POLICY_OBS; ++i) { a[i] = (obs[i] - model->obs_mean[i]) / model->obs_div[i]; }
    float *x = a, *y = b;
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const policy_layer_t *l = &model->layer[k];
        /* 补齐的输入：缓冲区里可能留着前面某一层的输出。 */
        for (unsigned i = l->in; i < l->stride; ++i) { x[i] = 0.0f; }
        const bool last = k + 1u == POLICY_LAYERS;
        (model->weights == POLICY_FP16 ? dense : dense_q)(l, x, last ? action : y, !last);
        float *t = x; x = y; y = t;
    }
}

/* 权重的格式和各层的大小，不看数组。 */
static bool dims_ok(const policy_model_t *model)
{
    if (model->weights != POLICY_FP16 && model->weights != POLICY_INT8_ROW && model->weights != POLICY_INT8_G32) {
        return false;
    }
    unsigned width = POLICY_OBS;
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const policy_layer_t *l = &model->layer[k];
        if (l->in != width || l->out == 0u || l->out > POLICY_MAX_WIDTH) { return false; }
        if (l->stride < l->in || l->stride % POLICY_ROW_ALIGN != 0u || l->stride > POLICY_MAX_WIDTH) { return false; }
        if (model->weights != POLICY_FP16 && (l->group == 0u || l->group % 4u != 0u || l->stride % l->group != 0u)) {
            return false;
        }
        width = l->out;
    }
    return width == POLICY_ACTIONS;
}

static bool shape_ok(const policy_model_t *model)
{
    if (!dims_ok(model)) { return false; }
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const policy_layer_t *l = &model->layer[k];
        if (model->weights == POLICY_FP16) {
            if (l->weight == NULL || ((uintptr_t)l->weight & 15u) != 0u) { return false; }
        } else if (l->weight_q == NULL || l->scale == NULL || ((uintptr_t)l->weight_q & 3u) != 0u) {
            return false;
        }
    }
    return true;
}

float policy_selftest(const policy_model_t *model, const policy_selftest_t *test)
{
    if (!shape_ok(model) || test->count == 0u) { return -1.0f; }
    float worst = 0.0f;
    for (unsigned n = 0; n < test->count; ++n) {
        float out[POLICY_ACTIONS];
        policy_run(model, test->obs[n], out);
        for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
            float e = out[j] - test->action[n][j];
            e = e < 0.0f ? -e : e;
            if (!(e <= 1e30f)) { return -1.0f; } /* NaN 或 Inf */
            if (e > worst) { worst = e; }
        }
    }
    return worst;
}

/* 模型的复制 ----------------------------------------------------------------- */

typedef uint32_t copy_word_t __attribute__((may_alias));
#define COPY_ALIGN 16u

static size_t align_up(size_t n) { return (n + COPY_ALIGN - 1u) & ~(size_t)(COPY_ALIGN - 1u); }

/* 每个数组都是整数个字：float、成对的半精度数、stride 是 POLICY_ROW_ALIGN 整数倍的 int8 行。
 * src 为 NULL 时只给数组排位置：它已经在原地了。 */
static const void *copy_array(uint8_t **next, const void *src, size_t bytes)
{
    copy_word_t *dst = (copy_word_t *)*next;
    const copy_word_t *from = (const copy_word_t *)src;
    for (size_t i = 0; from != NULL && i < bytes / 4u; ++i) { dst[i] = from[i]; }
    *next += align_up(bytes);
    return dst;
}

static size_t weight_bytes(const policy_model_t *model, const policy_layer_t *l)
{
    return (size_t)l->out * l->stride * (model->weights == POLICY_FP16 ? sizeof(uint16_t) : sizeof(int8_t));
}

static size_t scale_count(const policy_layer_t *l) { return (size_t)l->out * (l->stride / l->group); }

size_t policy_copy_size(const policy_model_t *model)
{
    if (!dims_ok(model)) { return 0u; }
    size_t n = 2u * align_up(POLICY_OBS * sizeof(float));
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const policy_layer_t *l = &model->layer[k];
        n += align_up(weight_bytes(model, l)) + align_up(l->out * sizeof(float));
        if (model->weights != POLICY_FP16) { n += align_up(scale_count(l) * sizeof(float)); }
    }
    return n;
}

/* policy_copy_size 的排法：obs_mean、obs_div，然后是每一层的权重、缩放系数（INT8）和偏置。
 * from 为 NULL：数组已经在原地。 */
static policy_model_t lay_out(const policy_model_t *model, const policy_model_t *from, uint8_t *next)
{
    policy_model_t m = *model;
    m.obs_mean = copy_array(&next, from != NULL ? from->obs_mean : NULL, POLICY_OBS * sizeof(float));
    m.obs_div = copy_array(&next, from != NULL ? from->obs_div : NULL, POLICY_OBS * sizeof(float));
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const policy_layer_t *l = &model->layer[k], *src = from != NULL ? &from->layer[k] : NULL;
        policy_layer_t *c = &m.layer[k];
        if (model->weights == POLICY_FP16) {
            c->weight = copy_array(&next, src != NULL ? src->weight : NULL, weight_bytes(model, l));
        } else {
            c->weight_q = copy_array(&next, src != NULL ? src->weight_q : NULL, weight_bytes(model, l));
            c->scale = copy_array(&next, src != NULL ? src->scale : NULL, scale_count(l) * sizeof(float));
        }
        c->bias = copy_array(&next, src != NULL ? src->bias : NULL, l->out * sizeof(float));
    }
    return m;
}

bool policy_copy(const policy_model_t *model, void *arena, size_t size, policy_model_t *out)
{
    if (!shape_ok(model) || ((uintptr_t)arena & (COPY_ALIGN - 1u)) != 0u || size < policy_copy_size(model)) {
        return false;
    }
    *out = lay_out(model, model, arena);
    return true;
}

bool policy_bind(const policy_model_t *dims, const void *arrays, size_t size, policy_model_t *out)
{
    const size_t need = policy_copy_size(dims);
    if (need == 0u || ((uintptr_t)arrays & (COPY_ALIGN - 1u)) != 0u || size < need) { return false; }
    *out = lay_out(dims, NULL, (uint8_t *)(uintptr_t)arrays);
    return true;
}
