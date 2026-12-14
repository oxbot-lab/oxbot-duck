/* The generated walk model on the host: self-test vectors, and the software
 * half-float conversion (used where the FPU has none) against the hardware one. */
#include "policy.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

static float soft_half(uint16_t h)
{
    /* The portable branch of policy_half_to_float, reproduced bit for bit. */
    const uint32_t sign = (uint32_t)(h & 0x8000u) << 16;
    uint32_t exponent = (h >> 10) & 0x1fu, mantissa = h & 0x3ffu, bits;
    if (exponent == 0x1fu) {
        bits = sign | 0x7f800000u | (mantissa << 13);
    } else if (exponent != 0u) {
        bits = sign | ((exponent + 112u) << 23) | (mantissa << 13);
    } else if (mantissa == 0u) {
        bits = sign;
    } else {
        exponent = 113u;
        while (!(mantissa & 0x400u)) { mantissa <<= 1; --exponent; }
        bits = sign | (exponent << 23) | ((mantissa & 0x3ffu) << 13);
    }
    float f;
    memcpy(&f, &bits, sizeof(f));
    return f;
}

int main(void)
{
#if defined(__ARM_FP16_FORMAT_IEEE)
    for (uint32_t h = 0; h <= 0xffffu; ++h) {
        const float a = policy_half_to_float((uint16_t)h), b = soft_half((uint16_t)h);
        assert((isnan(a) && isnan(b)) || memcmp(&a, &b, sizeof(a)) == 0);
    }
    puts("policy: software half conversion matches hardware for all 65536 values");
#endif
    assert(soft_half(0x3c00u) == 1.0f && soft_half(0xc000u) == -2.0f && soft_half(0x0001u) == ldexpf(1.0f, -24));
    const float err = policy_selftest(&walk_model, &walk_selftest);
    assert(err >= 0.0f && err <= 1e-4f);
    float obs[POLICY_OBS] = {0}, a[POLICY_ACTIONS], b[POLICY_ACTIONS];
    policy_run(&walk_model, obs, a);
    policy_run(&walk_model, obs, b);
    assert(memcmp(a, b, sizeof(a)) == 0); /* no state carried between runs */
    printf("policy: %u self-test vectors, max error %.2e rad\n", walk_selftest.count, err);

    /* The SRAM copy runs bit for bit like the stored model. */
    const size_t need = policy_copy_size(&walk_model);
    static _Alignas(16) uint8_t arena[512u * 1024u];
    assert(need <= sizeof(arena));
    memset(arena, 0xa5, sizeof(arena));
    policy_model_t copy;
    assert(!policy_copy(&walk_model, arena, need - 1u, &copy));
    assert(!policy_copy(&walk_model, arena + 4, need, &copy));
    assert(policy_copy(&walk_model, arena, need, &copy));
    assert((const uint8_t *)copy.obs_mean == arena && copy.weights == walk_model.weights);
    for (unsigned n = 0; n < walk_selftest.count; ++n) {
        policy_run(&walk_model, walk_selftest.obs[n], a);
        policy_run(&copy, walk_selftest.obs[n], b);
        assert(memcmp(a, b, sizeof(a)) == 0);
    }
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const void *w = walk_model.weights == POLICY_FP16 ? (const void *)copy.layer[k].weight
                                                          : (const void *)copy.layer[k].weight_q;
        assert((const uint8_t *)w >= arena && (const uint8_t *)w < arena + need && ((uintptr_t)w & 15u) == 0u);
    }
    printf("policy: copy into a %zu-byte arena runs identically\n", need);
    return 0;
}
