#ifndef DUCK_POLICY_H
#define DUCK_POLICY_H
/* The vendor policy network: observation normalizer, then dense layers with
 * ELU between them. The weights come in one of two formats (WEIGHTS= in the
 * build option); everything else is float:
 *   FP16  IEEE half floats, float arithmetic.
 *   INT8  int8 with a float scale per `group` inputs of a row. Each layer's
 *         input is scaled to int16 once, each group is summed exactly in
 *         int32, then the scales apply in float. */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define POLICY_OBS 61u
#define POLICY_ACTIONS 14u
#define POLICY_MAX_WIDTH 512u
#define POLICY_LAYERS 4u

/* Rows are padded with zero weights to a multiple of this many inputs, and
 * the weight array is 16-byte aligned, so the kernel reads two halves per
 * 32-bit load. */
#define POLICY_ROW_ALIGN 8u

/* policy_model_t.weights, also reported in STATUS */
typedef enum {
    POLICY_FP16 = 0,
    POLICY_INT8_ROW = 1, /* one scale per row */
    POLICY_INT8_G32 = 2  /* one scale per 32 inputs */
} policy_weights_t;

typedef struct {
    const uint16_t *weight; /* FP16: half floats, row-major [out][stride] (PyTorch layout) */
    const int8_t *weight_q; /* INT8: row-major [out][stride]; each 4 inputs stored as w0 w2 w1 w3 */
    const float *scale;     /* INT8: [out][stride / group] */
    const float *bias;
    uint16_t in, out;
    uint16_t stride;        /* in rounded up to POLICY_ROW_ALIGN, and to group for INT8 */
    uint16_t group;         /* INT8: inputs per scale (stride for one per row) */
} policy_layer_t;

typedef struct {
    const float *obs_mean, *obs_div; /* (obs - mean) / div */
    policy_layer_t layer[POLICY_LAYERS];
    uint32_t onnx_sha_prefix;        /* first 4 bytes of the source ONNX sha256 */
    uint8_t weights;                 /* policy_weights_t */
} policy_model_t;

/* Self-test vectors: inputs and the expected outputs of these weights,
 * computed off-board in float64 (for INT8 with the same int16 input steps). */
typedef struct {
    unsigned count;
    const float (*obs)[POLICY_OBS];
    const float (*action)[POLICY_ACTIONS];
} policy_selftest_t;

/* The walk network as generated C, for the Mac's tests only: the firmware has no model built in,
 * every model comes from the external flash. */
extern const policy_model_t walk_model;
extern const policy_selftest_t walk_selftest;

float policy_half_to_float(uint16_t half);
void policy_run(const policy_model_t *model, const float obs[POLICY_OBS],
                float action[POLICY_ACTIONS]);
/* Largest |error| over the self-test vectors (radians); negative if the
 * model shape is not 61 -> ... -> 14 or an output is not finite. */
float policy_selftest(const policy_model_t *model, const policy_selftest_t *test);
/* The self-test's limit: the vectors' expected outputs use the same weights, so
 * only float32 rounding (about 1e-6 rad) should remain. */
#define POLICY_SELFTEST_MAX_ERROR 1e-4f

/* Bytes policy_copy needs for this model's arrays (each 16-byte aligned); 0
 * if the weight format or a layer size makes no sense. */
size_t policy_copy_size(const policy_model_t *model);
/* Copies the model's arrays into arena (16-byte aligned, size bytes) word by
 * word and fills *out with the same model pointing at the copies: a model
 * stored in slow flash then runs from SRAM. False, *out untouched,
 * if the arena is too small or misaligned. */
bool policy_copy(const policy_model_t *model, void *arena, size_t size, policy_model_t *out);
/* The arrays already laid out as policy_copy writes them (a model file read
 * into SRAM): fills *out with dims's sizes, weight format and sha,
 * pointing into arrays. False, *out untouched, if dims makes no sense, arrays
 * is misaligned or size is short. */
bool policy_bind(const policy_model_t *dims, const void *arrays, size_t size, policy_model_t *out);

#endif
