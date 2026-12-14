/* The on-board calibration (src/storage/calib.c): its algorithms against
 * tools/make_joint_cal.py and imu-calibration (CALIB_VECTORS, written by
 * tools/gen_calib_vectors.py), the stored record, and CALIBRATE's commands,
 * captures, BUSY rules, saves and what they put in force, on fake I/O. */
#include "attitude.h"
#include "calib.h"
#include "joint_limits.h"
#include "model_store.h"
#include "status.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef CALIB_VECTORS
#define CALIB_VECTORS "../build/generated/calib_vectors.txt"
#endif

static uint16_t u16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static int16_t i16(const uint8_t *p) { return (int16_t)u16(p); }
static uint32_t u32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static float f32(const uint8_t *p) { const uint32_t u = u32(p); float v; memcpy(&v, &u, 4u); return v; }
static double rel(double a, double b) { return a == b ? 0.0 : fabs(a - b) / fmax(fabs(a), fabs(b)); }

static const joint_limit_t *compiled(uint8_t id)
{
    for (size_t k = 0; k < joint_limits_count; ++k) {
        if (joint_limits[k].id == id) { return &joint_limits[k]; }
    }
    return NULL;
}
static const joint_limit_t *active(uint8_t id)
{
    const joint_table_t t = joint_limits_active();
    for (size_t k = 0; k < t.count; ++k) {
        if (t.limits[k].id == id) { return &t.limits[k]; }
    }
    return NULL;
}

/* Vectors ------------------------------------------------------------------------- */

static int16_t level_accel[1100][3], nose_accel[1100][3];

static void test_vectors(void)
{
    FILE *f = fopen(CALIB_VECTORS, "r");
    assert(f != NULL);
    char kind[16];
    unsigned joints = 0u, zeros = 0u, problems = 0u, moved = 0u, clamped = 0u;
    int32_t straight_zero[JOINT_COUNT];
    calib_imu_acc_t acc[2];
    calib_imu_pose_t pose[2];
    calib_imu_reset(&acc[0], level_accel, 1100u);
    calib_imu_reset(&acc[1], nose_accel, 1100u);
    double worst_mean = 0.0, worst_std = 0.0, worst_angle = 0.0, worst_rot = 0.0;
    while (fscanf(f, "%15s", kind) == 1) {
        if (strcmp(kind, "joint") == 0) {
            char set[8];
            int p, index, id, sign, zero, lo, hi, want_zero, want_lo, want_hi, ok, want_moved, want_clamped, n;
            assert(fscanf(f, "%7s %d %d %d %d %d %d %d %d %d %d %d %d %d %d", set, &p, &index, &id, &sign, &zero, &lo, &hi,
                          &want_zero, &want_lo, &want_hi, &ok, &want_moved, &want_clamped, &n) == 15);
            int32_t readings[32];
            assert(n > 0 && n <= 32);
            for (int k = 0; k < n; ++k) { assert(fscanf(f, "%d", &readings[k]) == 1); }
            const joint_limit_t ref = {(uint8_t)id, (int8_t)sign, (uint16_t)zero, (uint16_t)lo, (uint16_t)hi};
            assert(joint_ids[index] == id);
            calib_joint_result_t r;
            calib_joint_compute(readings, (unsigned)n, calib_pose_deg((uint8_t)p, (unsigned)index), &ref, &r);
            assert(r.zero == want_zero && r.lo == want_lo && r.hi == want_hi);
            assert(((r.flags & (CALIB_J_ZERO_RANGE | CALIB_J_WINDOW)) == 0u) == (ok != 0));
            assert(((r.flags & CALIB_J_MOVED) != 0u) == (want_moved != 0));
            assert(((r.flags & CALIB_J_CLAMPED) != 0u) == (want_clamped != 0));
            problems += ok == 0;
            moved += want_moved != 0;
            clamped += (r.flags & CALIB_J_CLAMPED) != 0u;
            if (set[0] == 'a' && p == 1) { straight_zero[index] = r.zero; }
            ++joints;
        } else if (strcmp(kind, "zero27") == 0) {
            int index, zero;
            assert(fscanf(f, "%d %d", &index, &zero) == 2);
            assert(straight_zero[index] == zero); /* calibration/joint-calibration-20261027.json */
            ++zeros;
        } else if (strcmp(kind, "pose") == 0) {
            char name[16];
            unsigned n;
            assert(fscanf(f, "%15s %u", name, &n) == 2);
            const unsigned which = strcmp(name, "level") == 0 ? 0u : 1u;
            for (unsigned i = 0; i < n; ++i) {
                int v[6];
                char s[4];
                assert(fscanf(f, "%3s %d %d %d %d %d %d", s, &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) == 7);
                const int16_t a[3] = {(int16_t)v[0], (int16_t)v[1], (int16_t)v[2]}, g[3] = {(int16_t)v[3], (int16_t)v[4], (int16_t)v[5]};
                assert(calib_imu_add(&acc[which], a, g));
            }
            calib_imu_assess(&acc[which], &pose[which]);
            assert(pose[which].result == CALIB_OK && pose[which].state == 1u && pose[which].samples == n);
        } else if (strcmp(kind, "summary") == 0) {
            char name[16];
            double v[13];
            assert(fscanf(f, "%15s", name) == 1);
            for (unsigned k = 0; k < 13u; ++k) { assert(fscanf(f, "%lf", &v[k]) == 1); }
            const calib_imu_pose_t *q = &pose[strcmp(name, "level") == 0 ? 0u : 1u];
            double std_a = 0.0, std_g = 0.0;
            for (unsigned k = 0; k < 3u; ++k) {
                worst_mean = fmax(worst_mean, fmax(rel(q->mean_accel_g[k], v[k]), rel(q->mean_gyro_dps[k], v[3 + k])));
                std_a = fmax(std_a, v[6 + k]);
                std_g = fmax(std_g, v[9 + k]);
            }
            worst_std = fmax(worst_std, fmax(rel(q->max_std_accel_g, std_a), rel(q->max_std_gyro_dps, std_g)));
            worst_angle = fmax(worst_angle, fabs(q->max_angle_deg - v[12]));
        } else if (strcmp(kind, "imu") == 0) {
            double want[12];
            for (unsigned k = 0; k < 12u; ++k) { assert(fscanf(f, "%lf", &want[k]) == 1); }
            calib_imu_solution_t s;
            calib_imu_solve(&pose[0], &pose[1], &s);
            assert(s.result == CALIB_OK && s.state == 1u);
            for (unsigned k = 0; k < 9u; ++k) { worst_rot = fmax(worst_rot, fabs(s.rotation[k / 3u][k % 3u] - want[k])); }
            for (unsigned k = 0; k < 3u; ++k) { assert(s.gyro_bias_dps[k] == want[9 + k]); }
            assert(fabs(s.tilt_deg - 31.47239345483798) < 1e-9); /* the calibration file's quality.nose_down */
            assert(calib_rotation_ok((const double (*)[3])s.rotation));
        } else {
            assert(!"unknown vector line");
        }
    }
    fclose(f);
    assert(joints == 44u * JOINT_COUNT && zeros == JOINT_COUNT && problems >= 4u && moved == 4u && clamped > 8u);
    assert(worst_mean == 0.0);    /* the same correctly rounded means */
    assert(worst_std < 1e-14);    /* pstdev: exact sums, then a 1-ulp square root */
    assert(worst_angle < 1e-9);   /* acos of the cosine there, atan2 of cross and dot here */
    assert(worst_rot < 1e-12);    /* hypot there, sqrt of the sum here */
    printf("calib vectors: %u joints (%u PROBLEM, %u moved, %u clamped) equal make_joint_cal.py; IMU means equal, "
           "std %.1e, angle %.1e deg, rotation %.1e\n", joints, problems, moved, clamped, worst_std, worst_angle, worst_rot);
}

static void test_rounding_and_poses(void)
{
    const joint_limit_t ref = {12u, -1, 2000u, 1000u, 3000u};
    calib_joint_result_t r;
    const int32_t a[] = {2500, 2500, 2501};
    calib_joint_compute(a, 3u, 0.0, &ref, &r);
    assert(r.median == 2500 && r.spread == 1 && r.zero == 2500 && r.lo == 1500 && r.hi == 3500 && r.flags == CALIB_J_SELECTED);
    /* straight legs, sign -1: 2500 - 58.3897 * 11.375 = 1835.82 -> 1836 */
    calib_joint_compute(a, 3u, calib_pose_deg(CALIB_POSE_STRAIGHT_LEGS, 2u), &ref, &r);
    assert(r.zero == 1836);
    assert(calib_pose_deg(CALIB_POSE_STRAIGHT_LEGS, 2u) == -58.3897 && calib_pose_deg(CALIB_POSE_STRAIGHT_LEGS, 8u) == 58.3897);
    assert(calib_pose_deg(CALIB_POSE_STRAIGHT_LEGS, 4u) == 0.0 && calib_pose_deg(CALIB_POSE_MODEL_ZERO, 2u) == 0.0);
    /* the median is the upper middle for an even count, as sorted(s)[len(s) // 2] */
    const int32_t even[] = {10, 13, 11, 12};
    calib_joint_compute(even, 4u, 0.0, &ref, &r);
    assert(r.median == 12 && r.spread == 3);
    /* spread 12 is still, 13 moved (head_zero.py) */
    const int32_t s12[] = {100, 112}, s13[] = {100, 113};
    calib_joint_compute(s12, 2u, 0.0, &ref, &r);
    assert((r.flags & CALIB_J_MOVED) == 0u);
    calib_joint_compute(s13, 2u, 0.0, &ref, &r);
    assert((r.flags & CALIB_J_MOVED) != 0u);
    /* no reference: never a usable window */
    calib_joint_compute(a, 3u, 0.0, NULL, &r);
    assert((r.flags & CALIB_J_WINDOW) != 0u);
}

/* Record --------------------------------------------------------------------------- */

static const double ROT[3][3] = {{0.0, 1.0, 0.0}, {-1.0, 0.0, 0.0}, {0.0, 0.0, 1.0}};

/* Joint id at a zero of its own: the compiled window moved with it and cut to 0..4095. */
static joint_limit_t at_zero(uint8_t id, int32_t zero)
{
    const joint_limit_t *c = compiled(id);
    const int32_t lo = zero + (int32_t)c->min_raw - (int32_t)c->zero_raw;
    const int32_t hi = zero + (int32_t)c->max_raw - (int32_t)c->zero_raw;
    return (joint_limit_t){id, c->sign, (uint16_t)zero, (uint16_t)(lo > 0 ? lo : 0), (uint16_t)(hi < 4095 ? hi : 4095)};
}

static calib_record_t sample_record(void)
{
    calib_record_t r;
    memset(&r, 0, sizeof(r));
    r.joints_mask = 0x0005u; /* 20, and 22 whose window reaches 4095 */
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if ((r.joints_mask >> i & 1u) != 0u) { r.joints[i] = at_zero(joint_ids[i], compiled(joint_ids[i])->zero_raw + 7); }
    }
    r.joints_date = 20261111u;
    r.imu = true;
    memcpy(r.rotation, ROT, sizeof(ROT));
    r.gyro_bias_dps[0] = -0.5;
    r.gyro_bias_dps[1] = 0.25;
    r.gyro_bias_dps[2] = 0.125;
    r.imu_date = 20261110u;
    return r;
}

static void repack(uint8_t *page)
{
    const uint32_t crc = model_crc32(0u, page, 248u);
    for (unsigned i = 0; i < 4u; ++i) { page[248u + i] = (uint8_t)(crc >> (8u * i)); }
}

static void test_record(void)
{
    const calib_record_t want = sample_record();
    uint8_t page[EXT_FLASH_PAGE];
    memset(page, 0xff, sizeof(page));
    assert(calib_record_pack(&want, page) == CALIB_RECORD_BYTES);
    assert(memcmp(page, "DOCL", 4u) == 0 && u16(page + 4) == 252u && u16(page + 6) == 1u && page[8] == 3u);
    assert(page[252] == 0xffu && model_calib_framed(page));
    /* where the stand bias was in older calibration records (the third date, 240..247): zero */
    assert(u32(page + 20) == 0u && u32(page + 240) == 0u && u32(page + 244) == 0u);
    calib_record_t got;
    uint8_t source[2];
    assert(calib_record_parse(page, &got, source) == CALIB_STORAGE_OK);
    assert(source[0] == CALIB_SOURCE_STORED && source[1] == CALIB_SOURCE_STORED);
    assert(got.joints_mask == want.joints_mask && memcmp(got.joints, want.joints, sizeof(got.joints)) == 0);
    assert(got.imu && memcmp(got.rotation, want.rotation, sizeof(ROT)) == 0 && got.gyro_bias_dps[2] == 0.125);
    assert(got.joints_date == 20261111u && got.imu_date == 20261110u);

    uint8_t bad[EXT_FLASH_PAGE];
    memcpy(bad, page, sizeof(bad));
    bad[100] ^= 1u; /* any changed byte fails the CRC */
    assert(!model_calib_framed(bad));
    memcpy(bad, page, sizeof(bad));
    bad[6] = 2u; /* another version */
    repack(bad);
    assert(model_calib_framed(bad) && calib_record_parse(bad, &got, source) == CALIB_STORAGE_VERSION);
    assert(!got.imu && got.joints_mask == 0u && source[1] == CALIB_SOURCE_COMPILED);
    /* each kind checked on its own */
    memcpy(bad, page, sizeof(bad));
    bad[24u + 8u * 2u + 1u] = 1u; /* joint 22's direction flipped */
    repack(bad);
    assert(calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK);
    assert(source[0] == CALIB_SOURCE_REJECTED && got.joints_mask == 0u && source[1] == CALIB_SOURCE_STORED && got.imu);
    memcpy(bad, page, sizeof(bad));
    bad[24u + 2u] = 0x00u; /* joint 20's zero past 4095 */
    bad[24u + 3u] = 0x10u;
    repack(bad);
    assert(calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK && source[0] == CALIB_SOURCE_REJECTED);
    /* a stored window is never read. Joint 20's window bytes made nonsense (above its zero),
     * and joint 22's made what an older firmware may have saved, wider than the compiled one: both
     * still stored, each window the compiled one moved with the stored zero. */
    memcpy(bad, page, sizeof(bad));
    bad[24u + 4u] = 0xffu;
    bad[24u + 5u] = 0x0fu;
    bad[24u + 16u + 4u] = 0x00u;
    bad[24u + 16u + 5u] = 0x00u;
    repack(bad);
    assert(calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK && source[0] == CALIB_SOURCE_STORED);
    assert(got.joints_mask == want.joints_mask && memcmp(got.joints, want.joints, sizeof(got.joints)) == 0);
    assert(got.joints[2].max_raw == 4095u && got.joints[2].min_raw == compiled(22u)->min_raw + 7u);
    calib_record_t odd = want;
    odd.rotation[0][0] = 0.9; /* not orthonormal */
    calib_record_pack(&odd, bad);
    assert(calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK && source[1] == CALIB_SOURCE_REJECTED && !got.imu);
    assert(source[0] == CALIB_SOURCE_STORED);
    odd = want;
    odd.gyro_bias_dps[0] = 2.5; /* more than a static capture allows */
    calib_record_pack(&odd, bad);
    assert(calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK && source[1] == CALIB_SOURCE_REJECTED);
    odd = want;
    odd.joints_mask = 0u;
    odd.imu = false;
    calib_record_pack(&odd, bad);
    assert(bad[8] == 0u && calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK);
    assert(source[0] == CALIB_SOURCE_COMPILED && source[1] == CALIB_SOURCE_COMPILED);
    /* A record saved with the old calibration format with a stand bias in it (kinds bit 2, the third date, roll and
     * pitch at 240): the joints and the IMU are read as before, the stand bias is not, whatever it says. */
    const float old_stand[2] = {1.5f, 25.0f};
    memcpy(bad, page, sizeof(bad));
    bad[8] = 7u;
    bad[20] = 0x35u;
    memcpy(bad + 240, old_stand, 8u);
    repack(bad);
    assert(model_calib_framed(bad) && calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK);
    assert(source[0] == CALIB_SOURCE_STORED && source[1] == CALIB_SOURCE_STORED);
    assert(got.joints_mask == want.joints_mask && memcmp(got.joints, want.joints, sizeof(got.joints)) == 0);
    assert(got.imu && memcmp(got.rotation, want.rotation, sizeof(ROT)) == 0 && got.imu_date == 20261110u);
    /* one that held nothing but a stand bias: nothing stored */
    calib_record_pack(&odd, bad);
    bad[8] = 4u;
    memcpy(bad + 240, old_stand, 8u);
    repack(bad);
    assert(calib_record_parse(bad, &got, source) == CALIB_STORAGE_OK && got.joints_mask == 0u && !got.imu);
    assert(source[0] == CALIB_SOURCE_COMPILED && source[1] == CALIB_SOURCE_COMPILED);
    /* identity: the CRC-32 of what is stored */
    assert(calib_imu_id(ROT, want.gyro_bias_dps) == model_crc32(0u, page + 144, 96u));
}

/* Commands --------------------------------------------------------------------------- */

typedef struct {
    bool busy, joints_fail, imu_fail;
    int32_t joints[JOINT_COUNT];
    int jitter;                 /* added to joint 0 on every other read */
    unsigned joint_reads;
    int16_t accel[3], gyro[3];
    uint32_t sequence;
    int save_result;
    unsigned saves, saves_left, applied;
    uint8_t saved[EXT_FLASH_PAGE];
    size_t saved_len;
} fake_t;
static fake_t fake;
static calib_t calib;
static uint32_t now;

static bridge_reason_t f_busy(void *u) { (void)u; return fake.busy ? BRIDGE_WHY_WALKING : BRIDGE_DONE; }
static bool f_joints(void *u, int32_t p[JOINT_COUNT])
{
    (void)u;
    ++fake.joint_reads;
    memcpy(p, fake.joints, sizeof(fake.joints));
    if ((fake.joint_reads & 1u) != 0u) { p[0] += fake.jitter; }
    return !fake.joints_fail;
}
static bool f_imu(void *u, int16_t a[3], int16_t g[3], uint32_t *sequence)
{
    (void)u;
    memcpy(a, fake.accel, sizeof(fake.accel));
    memcpy(g, fake.gyro, sizeof(fake.gyro));
    *sequence = fake.sequence;
    return !fake.imu_fail;
}
static int f_save(void *u, const uint8_t *record, size_t len)
{
    (void)u;
    if (fake.save_result != MODEL_OK) { return fake.save_result; }
    assert(len <= EXT_FLASH_PAGE && fake.saves_left > 0u);
    uint8_t page[EXT_FLASH_PAGE];
    memset(page, 0xff, sizeof(page));
    memcpy(page, record, len);
    assert(model_calib_framed(page));
    memcpy(fake.saved, page, sizeof(page));
    fake.saved_len = len;
    ++fake.saves;
    --fake.saves_left;
    return MODEL_OK;
}
static void f_applied(void *u) { (void)u; ++fake.applied; }

static void setup(void)
{
    memset(&fake, 0, sizeof(fake));
    fake.saves_left = 15u;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { fake.joints[i] = compiled(joint_ids[i])->zero_raw; }
    fake.accel[2] = 4096; /* 1 g up */
    const calib_io_t io = {.user = NULL, .busy = f_busy, .read_joints = f_joints, .read_imu = f_imu,
                           .save = f_save, .applied = f_applied};
    calib_init(&calib, &io);
    calib_boot(&calib, MODEL_OK, MODEL_CALIB_NONE, NULL);
    now = 1000u;
}

static uint8_t reply[BRIDGE_CALIBRATE_MAX_SIZE];
static size_t reply_len;

static bridge_reason_t cmd(const uint8_t *request, size_t len)
{
    memset(reply, 0xaa, sizeof(reply));
    return calib_command(&calib, request, len, reply, sizeof(reply), &reply_len, now);
}
static bridge_reason_t read_block(uint8_t which)
{
    const uint8_t r[] = {CALIB_READ, which};
    return cmd(r, sizeof(r));
}
static void run(uint32_t ms, uint32_t step)
{
    for (uint32_t t = 0; t < ms; t += step) {
        now += step;
        calib_poll(&calib, now);
    }
}
/* One IMU sample per 10 ms, as the board's 100 Hz, for a whole capture. */
static void run_imu(void)
{
    for (unsigned t = 0; t < CALIB_IMU_MS / 10u + 2u && calib.state == CALIB_CAPTURE_RUNNING; ++t) {
        now += 10u;
        ++fake.sequence;
        fake.accel[0] = (int16_t)(fake.accel[0] + ((t & 1u) != 0u ? 1 : -1)); /* a little noise */
        calib_poll(&calib, now);
    }
}
static const uint8_t *header(void) { return reply; }
static const uint8_t *block(void) { return reply + CALIB_HEADER_SIZE; }
/* The reply (docs/protocol.md CALIBRATE): the progress head, the calibration's state;
 * then a set or the capture report. */
enum {
    H_STATE = 1, H_REASON = 2, H_KIND = 3, H_ELAPSED = 4, H_TOTAL = 8, H_STORAGE = 12, H_SRC_JOINTS = 13,
    H_SRC_IMU = 14, H_PREVIEW = 15, H_POSES = 16, H_SAMPLES = 17, H_STORED = 19
};
enum { SET_KINDS = 0, SET_DATE = 1, SET_IMU = 5, SET_JOINT = 9, SET_ROTATION = 129, SET_BIAS = 165 };
enum {
    REP_STATE = 0, REP_RESULT = 1, REP_POSE = 2, REP_MASK = 3, REP_JOINT = 5, REP_JOINT_SIZE = 11, REP_LEVEL = 170,
    REP_NOSE = 210, REP_SOLVE = 250
};

static void test_arguments(void)
{
    setup();
    static const uint8_t bad[][9] = {
        {0}, {CALIB_READ, 4}, {CALIB_SAMPLE_JOINTS, 0, 0, 0}, {CALIB_SAMPLE_JOINTS, 0, 0x80, 0},
        {CALIB_SAMPLE_JOINTS, 1, 0, 2}, {CALIB_SAVE, 0, 0, 0, 0, 0}, {CALIB_SAVE, 4, 0, 0, 0, 0},
        {CALIB_RESET, 0}, {CALIB_RESET, 4}, {CALIB_RESET, 7}, {CALIB_SET_JOINT}, {255},
    };
    static const size_t bad_len[] = {1u, 2u, 4u, 4u, 4u, 6u, 6u, 2u, 2u, 2u, 1u, 1u};
    /* which of the three a wrong request is: its length, a value, a sub-command there is not */
    static const bridge_reason_t why[] = {
        BRIDGE_WHY_MALFORMED, BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE,
        BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE, BRIDGE_WHY_MALFORMED, BRIDGE_WHY_MALFORMED,
    };
    for (size_t k = 0; k < sizeof(bad_len) / sizeof(bad_len[0]); ++k) {
        assert(cmd(bad[k], bad_len[k]) == why[k] && reply_len == 0u);
    }
    assert(cmd(NULL, 0u) == BRIDGE_WHY_MALFORMED);
    /* the results a reply or a failure carries are bridge.h's reasons, by these numbers */
    _Static_assert(CALIB_OK == 0 && CALIB_TORQUE == 103 && CALIB_NO_REPLY == 104 && CALIB_MOVED == 105 &&
                   CALIB_BAD_JOINT == 106 && CALIB_IMU_UNUSABLE == 107 && CALIB_TOO_FEW == 108 &&
                   CALIB_NOT_GRAVITY == 109 && CALIB_BODY_MOVED == 110 && CALIB_ROTATING == 111 && CALIB_TILT == 112 &&
                   CALIB_GYRO_DIFFERS == 113 && CALIB_BAD_ROTATION == 114 && CALIB_CANCELLED == 115 &&
                   CALIB_NO_PREVIEW == 34 && CALIB_FLASH == 102,
                   "CALIBRATE's results on the wire");
    /* lengths, one byte short or long */
    const uint8_t r[10] = {CALIB_READ, 0};
    assert(cmd(r, 1u) == BRIDGE_WHY_MALFORMED && cmd(r, 3u) == BRIDGE_WHY_MALFORMED);
    const uint8_t level[2] = {CALIB_SAMPLE_LEVEL, 0};
    assert(cmd(level, 2u) == BRIDGE_WHY_MALFORMED);
    /* the sub-commands are 0..7 without a gap: setting a joint is 4, no longer 8; nothing
     * past 7, at any length */
    _Static_assert(CALIB_READ == 0 && CALIB_SAMPLE_JOINTS == 1 && CALIB_SAMPLE_LEVEL == 2 && CALIB_SAMPLE_NOSE == 3 &&
                       CALIB_SET_JOINT == 4 && CALIB_SAVE == 5 && CALIB_RESET == 6 && CALIB_CANCEL == 7,
                   "CALIBRATE's sub-commands on the wire");
    for (uint8_t sub = 8u; sub < 12u; ++sub) {
        uint8_t past[10] = {sub, 14u, 0xffu, 0x07u};
        for (size_t len = 1u; len <= sizeof(past); ++len) { assert(cmd(past, len) == BRIDGE_WHY_MALFORMED && reply_len == 0u); }
    }
    /* a reply that does not fit */
    size_t n = 1u;
    uint8_t small[CALIB_HEADER_SIZE + CALIB_SET_SIZE - 1u];
    assert(calib_command(&calib, r, 2u, small, sizeof(small), &n, now) == BRIDGE_WHY_INTERNAL && n == 0u);
    const uint8_t report[2] = {CALIB_READ, 3u};
    uint8_t mid[CALIB_HEADER_SIZE + CALIB_SET_SIZE];
    assert(calib_command(&calib, report, 2u, mid, sizeof(mid), &n, now) == BRIDGE_WHY_INTERNAL);
    assert(calib_command(&calib, r, 2u, mid, sizeof(mid), &n, now) == BRIDGE_DONE && n == sizeof(mid));
}

static void test_read(void)
{
    setup();
    assert(read_block(0u) == BRIDGE_DONE && reply_len == CALIB_HEADER_SIZE + CALIB_SET_SIZE);
    const uint8_t *h = header(), *b = block();
    /* 4: the progress head, no capture yet; nothing stored */
    assert(BRIDGE_CALIBRATE_VERSION == 1u && h[0] == 1u && h[H_STATE] == BRIDGE_PROGRESS_NONE && h[H_REASON] == 0u);
    assert(h[H_KIND] == 0u && u32(h + H_ELAPSED) == 0u && u32(h + H_TOTAL) == 0u && h[H_STORAGE] == CALIB_STORAGE_NONE);
    assert(h[H_SRC_JOINTS] == 0u && h[H_SRC_IMU] == 0u && h[H_PREVIEW] == 0u && h[H_POSES] == 0u);
    assert(u16(h + H_SAMPLES) == 0u && u16(h + H_STORED) == 0u && H_STORED + 2 == CALIB_HEADER_SIZE);
    assert(b[SET_KINDS] == 3u && u32(b + SET_DATE) == joint_limits_date);
    assert(u32(b + SET_IMU) == attitude_calibration.imu_sha_prefix);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const uint8_t *e = b + SET_JOINT + 8u * i;
        const joint_limit_t *c = compiled(joint_ids[i]);
        assert(e[0] == c->id && (int8_t)e[1] == c->sign && u16(e + 2) == c->zero_raw && u16(e + 4) == c->min_raw &&
               u16(e + 6) == c->max_raw);
    }
    for (unsigned k = 0; k < 9u; ++k) { assert(f32(b + SET_ROTATION + 4 * k) == (float)attitude_calibration.rotation[k / 3][k % 3]); }
    for (unsigned k = 0; k < 3u; ++k) { assert(f32(b + SET_BIAS + 4 * k) == (float)attitude_calibration.gyro_bias_dps[k]); }
    _Static_assert(CALIB_SET_SIZE == SET_BIAS + 12u && SET_JOINT + 8u * JOINT_COUNT == SET_ROTATION, "the set, no gaps");
    uint8_t in_force[CALIB_SET_SIZE];
    memcpy(in_force, b, sizeof(in_force));
    assert(read_block(1u) == BRIDGE_DONE && memcmp(block(), in_force, sizeof(in_force)) == 0);
    assert(read_block(2u) == BRIDGE_DONE && block()[SET_KINDS] == 0u && u16(block() + SET_JOINT) == 0u);
    assert(read_block(3u) == BRIDGE_DONE && reply_len == CALIB_HEADER_SIZE + CALIB_REPORT_SIZE && block()[REP_STATE] == 0u);
    _Static_assert(CALIB_REPORT_SIZE == REP_SOLVE + 10u && REP_JOINT + REP_JOINT_SIZE * JOINT_COUNT == REP_LEVEL,
                   "the report, no gaps");
    /* reads, like cancel, are never busy */
    fake.busy = true;
    assert(read_block(0u) == BRIDGE_DONE);
    const uint8_t cancel[] = {CALIB_CANCEL};
    assert(cmd(cancel, 1u) == BRIDGE_DONE && reply_len == CALIB_HEADER_SIZE && header()[H_STATE] == BRIDGE_PROGRESS_NONE);
}

static const uint8_t ALL_JOINTS[] = {CALIB_SAMPLE_JOINTS, 0xff, 0x7f, CALIB_POSE_MODEL_ZERO};

/* That the writes want the servo bus free is host.c's needs (test_host.c); here, a running capture
 * blocks every other write, and one that sees the bus taken ends. */
static void test_busy(void)
{
    setup();
    const uint8_t level[] = {CALIB_SAMPLE_LEVEL}, save[] = {CALIB_SAVE, 1, 0, 0, 0, 0},
                  reset[] = {CALIB_RESET, CALIB_KINDS};
    const uint8_t set[4] = {CALIB_SET_JOINT, 14u, 0xff, 0x07}; /* zero 2047 */
    assert(cmd(ALL_JOINTS, sizeof(ALL_JOINTS)) == BRIDGE_DONE && header()[H_STATE] == CALIB_CAPTURE_RUNNING);
    assert(cmd(ALL_JOINTS, sizeof(ALL_JOINTS)) == BRIDGE_WHY_SAMPLING && cmd(level, 1u) == BRIDGE_WHY_SAMPLING);
    assert(cmd(set, sizeof(set)) == BRIDGE_WHY_SAMPLING && cmd(save, sizeof(save)) == BRIDGE_WHY_SAMPLING &&
           cmd(reset, sizeof(reset)) == BRIDGE_WHY_SAMPLING);
    /* torque on during the capture: it is void */
    run(200u, 10u);
    assert(fake.joint_reads == 5u && calib.samples == 5u);
    fake.busy = true;
    run(10u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_TORQUE && fake.joint_reads == 5u);
    assert(read_block(3u) == BRIDGE_DONE && header()[H_STATE] == CALIB_CAPTURE_FAILED && header()[H_REASON] == CALIB_TORQUE);
    assert(block()[REP_STATE] == 2u && block()[REP_RESULT] == CALIB_TORQUE && header()[H_PREVIEW] == 0u);
    /* the flash busy: FLASH_BUSY, nothing changes */
    fake.busy = false;
    assert(cmd(set, sizeof(set)) == BRIDGE_DONE);
    fake.save_result = MODEL_BUSY;
    assert(cmd(save, sizeof(save)) == BRIDGE_WHY_FLASH_BUSY && reply_len == 0u);
    assert(calib.preview.joints_mask != 0u && calib.stored.joints_mask == 0u && fake.applied == 0u);
}

static void test_joint_capture(void)
{
    setup();
    const uint32_t before = joint_limits_active().date;
    fake.joints[0] += 10; /* joint 20 reads 10 counts past its compiled zero */
    fake.joints[13] -= 5;
    fake.jitter = 2;
    assert(cmd(ALL_JOINTS, sizeof(ALL_JOINTS)) == BRIDGE_DONE && reply_len == CALIB_HEADER_SIZE);
    assert(header()[H_KIND] == 1u && header()[H_STATE] == CALIB_CAPTURE_RUNNING);
    assert(u32(header() + H_TOTAL) == 950u);
    calib_poll(&calib, now); /* the first read at once */
    assert(fake.joint_reads == 1u);
    run(490u, 10u);
    assert(fake.joint_reads == 10u && calib.state == CALIB_CAPTURE_RUNNING);
    assert(read_block(3u) == BRIDGE_DONE && u16(header() + H_SAMPLES) == 10u && u32(header() + H_ELAPSED) == 490u);
    run(460u, 10u);
    assert(fake.joint_reads == 20u && calib.state == CALIB_CAPTURE_DONE && calib.result == CALIB_OK);
    run(200u, 10u);
    assert(fake.joint_reads == 20u);
    assert(read_block(3u) == BRIDGE_DONE && header()[H_STATE] == CALIB_CAPTURE_DONE && header()[H_REASON] == 0u &&
           header()[H_PREVIEW] == 1u);
    assert(u16(header() + H_SAMPLES) == 20u && u32(header() + H_ELAPSED) == 950u);
    const uint8_t *b = block();
    assert(b[REP_STATE] == 1u && b[REP_RESULT] == 0u && b[REP_POSE] == CALIB_POSE_MODEL_ZERO && u16(b + REP_MASK) == 0x7fffu);
    const joint_limit_t *c0 = compiled(20u);
    const uint8_t *e = b + REP_JOINT;
    assert(i16(e) == c0->zero_raw + 12 && u16(e + 2) == 2u); /* median of 10 reads +12 and 10 reads +10: upper */
    assert(i16(e + 4) == c0->zero_raw + 12 && i16(e + 6) == c0->min_raw + 12 && i16(e + 8) == c0->max_raw + 12);
    assert(e[10] == CALIB_J_SELECTED && e[REP_JOINT_SIZE + 10] == CALIB_J_SELECTED);
    /* the preview changes nothing in force */
    assert(active(20u)->zero_raw == c0->zero_raw && joint_limits_active().date == before && fake.applied == 0u);
    assert(read_block(2u) == BRIDGE_DONE && block()[SET_KINDS] == CALIB_KIND_JOINTS);
    assert(u16(block() + SET_JOINT + 2) == c0->zero_raw + 12 &&
           u16(block() + SET_JOINT + 8 * 13 + 2) == compiled(33u)->zero_raw - 5);
    assert(u32(block() + SET_DATE) == 0u);
    /* saved: in force at once */
    uint8_t save[] = {CALIB_SAVE, CALIB_KIND_JOINTS, 0, 0, 0, 0};
    for (unsigned k = 0; k < 4u; ++k) { save[2 + k] = (uint8_t)(20261103u >> (8u * k)); }
    assert(cmd(save, sizeof(save)) == BRIDGE_DONE && reply_len == CALIB_HEADER_SIZE && fake.saves == 1u && fake.applied == 1u);
    assert(header()[H_STORAGE] == CALIB_STORAGE_OK && header()[H_SRC_JOINTS] == CALIB_SOURCE_STORED &&
           header()[H_SRC_IMU] == 0u);
    assert(header()[H_PREVIEW] == 0u && u16(header() + H_STORED) == 0x7fffu);
    assert(active(20u)->zero_raw == c0->zero_raw + 12 && active(20u)->min_raw == c0->min_raw + 12);
    assert(active(20u)->sign == c0->sign && joint_limits_active().date == 20261103u);
    assert(calib_status_flags(&calib) == STATUS_CALIBRATION_STORED);
    joint_cal_t cal[JOINT_COUNT];
    assert(joints_load(cal) && cal[0].zero == c0->zero_raw + 12 && cal[13].zero == compiled(33u)->zero_raw - 5);
    assert(read_block(0u) == BRIDGE_DONE && u16(block() + SET_JOINT + 2) == c0->zero_raw + 12 &&
           u32(block() + SET_DATE) == 20261103u);
    /* what was written is what boot reads back */
    calib_record_t rec;
    uint8_t source[2];
    assert(calib_record_parse(fake.saved, &rec, source) == CALIB_STORAGE_OK && rec.joints_mask == 0x7fffu);
    assert(rec.joints[0].zero_raw == c0->zero_raw + 12 && source[1] == CALIB_SOURCE_COMPILED && !rec.imu);
    /* nothing left to save */
    assert(cmd(save, sizeof(save)) == BRIDGE_WHY_ORDER && reply_len == 0u && fake.saves == 1u);
    /* the head again, alone: the legs keep the stored values */
    fake.joints[14] += 30;
    fake.jitter = 0;
    const uint8_t head[] = {CALIB_SAMPLE_JOINTS, 0x00, 0x7c, CALIB_POSE_STRAIGHT_LEGS};
    assert(cmd(head, sizeof(head)) == BRIDGE_DONE);
    run(1000u, 10u);
    assert(calib.state == CALIB_CAPTURE_DONE);
    assert(read_block(2u) == BRIDGE_DONE && u16(block() + SET_JOINT + 2) == c0->zero_raw + 12); /* leg: in force */
    assert(u16(block() + SET_JOINT + 8 * 14 + 2) == compiled(34u)->zero_raw + 30);
    assert(read_block(3u) == BRIDGE_DONE && block()[REP_POSE] == CALIB_POSE_STRAIGHT_LEGS && block()[REP_JOINT + 10] == 0u);
    assert(cmd(save, sizeof(save)) == BRIDGE_DONE && active(34u)->zero_raw == compiled(34u)->zero_raw + 30);
    assert(active(20u)->zero_raw == c0->zero_raw + 12 && u16(header() + H_STORED) == 0x7fffu);
    /* back to the compiled joints */
    const uint8_t reset[] = {CALIB_RESET, CALIB_KIND_JOINTS};
    assert(cmd(reset, sizeof(reset)) == BRIDGE_DONE && fake.saves == 3u && fake.applied == 3u);
    assert(header()[H_SRC_JOINTS] == CALIB_SOURCE_COMPILED && active(20u)->zero_raw == c0->zero_raw &&
           joint_limits_active().date == before);
    assert(joint_limits_active().limits == joint_limits && calib_status_flags(&calib) == 0u);
    /* nothing stored: a reset writes nothing */
    assert(cmd(reset, sizeof(reset)) == BRIDGE_DONE && fake.saves == 3u);
}

static void test_joint_failures(void)
{
    setup();
    fake.joints_fail = true;
    assert(cmd(ALL_JOINTS, sizeof(ALL_JOINTS)) == BRIDGE_DONE);
    run(10u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_NO_REPLY);
    fake.joints_fail = false;
    fake.jitter = 13; /* joint 20 moved */
    assert(cmd(ALL_JOINTS, sizeof(ALL_JOINTS)) == BRIDGE_DONE);
    run(1000u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_MOVED && calib.preview.joints_mask == 0u);
    assert(read_block(3u) == BRIDGE_DONE && block()[REP_STATE] == 2u && block()[REP_RESULT] == CALIB_MOVED);
    assert(block()[REP_JOINT + 10] == (CALIB_J_SELECTED | CALIB_J_MOVED) &&
           block()[REP_JOINT + REP_JOINT_SIZE + 10] == CALIB_J_SELECTED);
    /* only the selected joints count */
    const uint8_t others[] = {CALIB_SAMPLE_JOINTS, 0xfe, 0x7f, 0};
    assert(cmd(others, sizeof(others)) == BRIDGE_DONE);
    run(1000u, 10u);
    assert(calib.state == CALIB_CAPTURE_DONE && calib.preview.joints_mask == 0x7ffeu);
    assert(read_block(3u) == BRIDGE_DONE && block()[REP_JOINT + 10] == 0u && u16(block() + REP_JOINT) == 0u);
    /* a zero past 4095 */
    fake.jitter = 0;
    fake.joints[4] = 4200;
    assert(cmd(ALL_JOINTS, sizeof(ALL_JOINTS)) == BRIDGE_DONE);
    run(1000u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_BAD_JOINT && calib.preview.joints_mask == 0u);
    const uint8_t *j4 = block() + REP_JOINT + REP_JOINT_SIZE * 4;
    assert(read_block(3u) == BRIDGE_DONE && (j4[10] & (CALIB_J_ZERO_RANGE | CALIB_J_WINDOW)) != 0u);
    assert(i16(j4 + 4) == 4200);
    /* cancelled */
    fake.joints[4] = compiled(24u)->zero_raw;
    assert(cmd(ALL_JOINTS, sizeof(ALL_JOINTS)) == BRIDGE_DONE);
    run(100u, 10u);
    const uint8_t cancel[] = {CALIB_CANCEL};
    assert(cmd(cancel, 1u) == BRIDGE_DONE && header()[H_STATE] == CALIB_CAPTURE_FAILED && header()[H_REASON] == CALIB_CANCELLED);
    assert(u32(header() + H_ELAPSED) == 100u && header()[H_KIND] == 1u);
    run(1000u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.samples == 3u);
}

/* nose down by 30 degrees about the sensor's y axis */
static void tilt_nose(void)
{
    fake.accel[0] = (int16_t)(-4096.0 * sin(30.0 * M_PI / 180.0));
    fake.accel[1] = 0;
    fake.accel[2] = (int16_t)(4096.0 * cos(30.0 * M_PI / 180.0));
}

static void test_imu_capture(void)
{
    setup();
    fake.gyro[0] = 16; /* 0.49 dps */
    const uint8_t level[] = {CALIB_SAMPLE_LEVEL}, nose[] = {CALIB_SAMPLE_NOSE};
    assert(cmd(level, 1u) == BRIDGE_DONE && header()[H_KIND] == 2u && u32(header() + H_TOTAL) == 10000u);
    calib_poll(&calib, now);
    assert(calib.samples == 0u); /* the sample from before the start does not count */
    run_imu();
    assert(calib.state == CALIB_CAPTURE_DONE && calib.level.state == 1u && calib.samples >= 999u);
    assert(read_block(3u) == BRIDGE_DONE && header()[H_POSES] == 1u && header()[H_PREVIEW] == 0u);
    /* over: the time it took, which no longer grows */
    assert(u32(header() + H_ELAPSED) == calib.elapsed_ms && calib.elapsed_ms >= CALIB_IMU_MS);
    const uint8_t *p = block() + REP_LEVEL;
    assert(u16(p) == calib.samples && p[2] == 1u && p[3] == 0u && fabs(f32(p + 12) - 1.0f) < 1e-6f);
    assert(fabs(f32(p + 16) - 16.0f * 1000.0f / 32768.0f) < 1e-6f && f32(p + 28) > 0.0f && f32(p + 36) < 0.1f);
    assert(block()[REP_SOLVE] == 0u);
    tilt_nose();
    assert(cmd(nose, 1u) == BRIDGE_DONE);
    run_imu();
    assert(calib.state == CALIB_CAPTURE_DONE && calib.nose.state == 1u && calib.preview.imu);
    assert(read_block(3u) == BRIDGE_DONE && header()[H_POSES] == 3u && header()[H_PREVIEW] == CALIB_KIND_IMU);
    assert(u16(block() + REP_NOSE) == calib.samples && block()[REP_NOSE + 2] == 1u);
    assert(block()[REP_SOLVE] == 1u && block()[REP_SOLVE + 1] == 0u && fabs(f32(block() + REP_SOLVE + 2) - 30.0f) < 0.05f);
    assert(f32(block() + REP_SOLVE + 6) < 1e-6f);
    /* nose down along the sensor's -x: the sensor is mounted as the body, the identity */
    assert(read_block(2u) == BRIDGE_DONE && block()[SET_KINDS] == CALIB_KIND_IMU);
    assert(fabs(f32(block() + SET_ROTATION) - 1.0f) < 1e-3f && fabs(f32(block() + SET_ROTATION + 16) - 1.0f) < 1e-3f);
    assert(fabs(f32(block() + SET_ROTATION + 32) - 1.0f) < 1e-3f && fabs(f32(block() + SET_ROTATION + 4)) < 1e-3f);
    assert(u32(block() + SET_IMU) == calib_imu_id((const double (*)[3])calib.preview.rotation, calib.preview.gyro_bias_dps));
    const uint32_t compiled_id = attitude_imu_id();
    assert(compiled_id == attitude_calibration.imu_sha_prefix);
    /* saved: the attitude uses it at once */
    const uint8_t save[] = {CALIB_SAVE, CALIB_KIND_IMU, 0, 0, 0, 0};
    assert(cmd(save, sizeof(save)) == BRIDGE_DONE && header()[H_SRC_IMU] == CALIB_SOURCE_STORED);
    assert(attitude_imu_id() == calib_imu_id((const double (*)[3])calib.stored.rotation, calib.stored.gyro_bias_dps));
    const int16_t a[3] = {0, 0, 4096}, g[3] = {16, 0, 0};
    double acc_n[3], gyro_n[3];
    /* Level, so gravity straight down (the saved rotation is the identity to 1e-3, about 0.06 deg). */
    attitude_imu_input(a, g, acc_n, gyro_n);
    assert(fabs(acc_n[2] + 9.80665) < 1e-2 && fabs(acc_n[0]) < 2e-2 && fabs(acc_n[1]) < 2e-2);
    assert(fabs(sqrt(acc_n[0] * acc_n[0] + acc_n[1] * acc_n[1] + acc_n[2] * acc_n[2]) - 9.80665) < 1e-9);
    assert(fabs(gyro_n[0]) < 1e-9 && fabs(gyro_n[1]) < 1e-9 && fabs(gyro_n[2]) < 1e-9);
    const uint8_t reset[] = {CALIB_RESET, CALIB_KIND_IMU};
    assert(cmd(reset, sizeof(reset)) == BRIDGE_DONE && attitude_imu_id() == compiled_id && header()[H_SRC_IMU] == 0u);
}

static void test_imu_failures(void)
{
    setup();
    const uint8_t level[] = {CALIB_SAMPLE_LEVEL}, nose[] = {CALIB_SAMPLE_NOSE};
    fake.imu_fail = true;
    assert(cmd(level, 1u) == BRIDGE_DONE);
    run(10u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_IMU_UNUSABLE && calib.level.state == 2u);
    fake.imu_fail = false;
    /* too few: the sequence stands still */
    assert(cmd(level, 1u) == BRIDGE_DONE);
    run(CALIB_IMU_MS + 20u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_TOO_FEW);
    /* not gravity */
    fake.accel[2] = 3000;
    assert(cmd(level, 1u) == BRIDGE_DONE);
    run_imu();
    assert(calib.result == CALIB_NOT_GRAVITY);
    /* rotating */
    fake.accel[2] = 4096;
    fake.gyro[2] = 80; /* 2.4 dps */
    assert(cmd(level, 1u) == BRIDGE_DONE);
    run_imu();
    assert(calib.result == CALIB_ROTATING);
    fake.gyro[2] = 0;
    assert(cmd(level, 1u) == BRIDGE_DONE);
    run_imu();
    assert(calib.state == CALIB_CAPTURE_DONE);
    /* a nose-down of 5 degrees: the nose capture is to be taken again */
    fake.accel[0] = (int16_t)(-4096.0 * sin(5.0 * M_PI / 180.0));
    fake.accel[2] = (int16_t)(4096.0 * cos(5.0 * M_PI / 180.0));
    assert(cmd(nose, 1u) == BRIDGE_DONE);
    run_imu();
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_TILT && calib.nose.state == 2u && !calib.preview.imu);
    assert(read_block(3u) == BRIDGE_DONE && header()[H_POSES] == 1u && block()[REP_SOLVE] == 2u &&
           block()[REP_SOLVE + 1] == CALIB_TILT);
    assert(fabs(f32(block() + REP_SOLVE + 2) - 5.0f) < 0.1f);
    /* the gyro differs between the two */
    tilt_nose();
    fake.gyro[1] = 15; /* 0.46 dps */
    assert(cmd(nose, 1u) == BRIDGE_DONE);
    run_imu();
    assert(calib.result == CALIB_GYRO_DIFFERS && !calib.preview.imu);
    /* torque on halfway */
    fake.gyro[1] = 0;
    assert(cmd(nose, 1u) == BRIDGE_DONE);
    run(3000u, 10u);
    fake.busy = true;
    run(10u, 10u);
    assert(calib.state == CALIB_CAPTURE_FAILED && calib.result == CALIB_TORQUE && calib.nose.state == 2u);
}

/* Saving and resetting, with one joint given outright as the preview. */
static void test_saving(void)
{
    setup();
    const uint16_t before = active(14u)->zero_raw;
    const uint8_t set[4] = {CALIB_SET_JOINT, 14u, 0xff, 0x07}; /* zero 2047 */
    assert(before != 2047u);
    assert(cmd(set, sizeof(set)) == BRIDGE_DONE && header()[H_PREVIEW] == CALIB_KIND_JOINTS && fake.saves == 0u);
    assert(active(14u)->zero_raw == before);
    /* a preview not ready refuses the whole save */
    const uint8_t both[] = {CALIB_SAVE, CALIB_KIND_JOINTS | CALIB_KIND_IMU, 0, 0, 0, 0};
    assert(cmd(both, sizeof(both)) == BRIDGE_WHY_ORDER && reply_len == 0u && fake.saves == 0u);
    /* flash failures change nothing, and are failures: no reply that says "done" with a result in it; each
     * is the flash's */
    const uint8_t save[] = {CALIB_SAVE, CALIB_KIND_JOINTS, 0, 0, 0, 0};
    const int failures[] = {MODEL_TOO_LARGE, MODEL_CRC_MISMATCH, MODEL_SPI_ERROR, MODEL_NO_CHIP, MODEL_BAD_STEP};
    for (unsigned k = 0; k < 5u; ++k) {
        fake.save_result = failures[k];
        assert(cmd(save, sizeof(save)) == CALIB_FLASH && reply_len == 0u);
        assert(calib.stored.joints_mask == 0u && calib.preview.joints_mask != 0u && active(14u)->zero_raw == before &&
               fake.applied == 0u);
    }
    fake.save_result = MODEL_OK;
    assert(cmd(save, sizeof(save)) == BRIDGE_DONE && header()[H_SRC_JOINTS] == CALIB_SOURCE_STORED);
    assert(active(14u)->zero_raw == 2047u && calib.preview.joints_mask == 0u && fake.applied == 1u);
    /* reset all */
    const uint8_t reset[] = {CALIB_RESET, CALIB_KINDS};
    assert(cmd(reset, sizeof(reset)) == BRIDGE_DONE && active(14u)->zero_raw == before);
    assert(fake.saved[8] == 0u && calib_status_flags(&calib) == 0u && fake.applied == 2u);
}

/* SET_JOINT: a joint's zero given outright goes into the preview with the compiled window moved to it,
 * passes the boot check and saves like a capture. No window is taken. */
static void test_set_joint(void)
{
    setup();
    const unsigned ankle_r = 9u, ankle_l = 4u; /* joint indices of 14 and 24 */
    assert(joint_ids[ankle_r] == 14u && joint_ids[ankle_l] == 24u);
    uint8_t r[8] = {CALIB_SET_JOINT, 14u, 0x00, 0x10}; /* zero 4096: past 4095 */
    assert(cmd(r, 4u) == BRIDGE_WHY_VALUE && reply_len == 0u);
    r[2] = 0xff;
    r[3] = 0x07; /* zero 2047 */
    /* the form with a window (8 bytes, in the previous calibration format) and any other length: refused */
    for (size_t len = 1u; len <= sizeof(r); ++len) {
        if (len != 4u) { assert(cmd(r, len) == BRIDGE_WHY_MALFORMED && reply_len == 0u); }
    }
    r[1] = 15u; /* not a joint */
    assert(cmd(r, 4u) == BRIDGE_WHY_VALUE);
    assert(calib.preview.joints_mask == 0u);
    r[1] = 14u;
    assert(cmd(r, 4u) == BRIDGE_DONE && header()[H_PREVIEW] == CALIB_KIND_JOINTS && fake.saves == 0u);
    r[1] = 24u;
    assert(cmd(r, 4u) == BRIDGE_DONE && calib.preview.joints_mask == ((1u << ankle_r) | (1u << ankle_l)));
    const joint_limit_t *c = compiled(14u);
    assert(calib.preview.joints[ankle_r].sign == c->sign && calib.preview.joints[ankle_r].zero_raw == 2047u);
    /* the preview block shows them; the others stay what is in use */
    assert(read_block(2u) == BRIDGE_DONE);
    const uint8_t *j = block() + SET_JOINT + 8u * ankle_r;
    assert(j[0] == 14u && (int8_t)j[1] == c->sign && u16(j + 2) == 2047u && u16(j + 4) == 1160u && u16(j + 6) == 2934u);
    j = block() + SET_JOINT;
    assert(j[0] == 20u && u16(j + 2) == compiled(20u)->zero_raw);
    /* saved and in force, only those two */
    const uint8_t save[] = {CALIB_SAVE, CALIB_KIND_JOINTS, 0x18, 0x0d, 0x35, 0x01};
    assert(cmd(save, sizeof(save)) == BRIDGE_DONE && fake.applied == 1u);
    assert(calib.stored.joints_mask == ((1u << ankle_r) | (1u << ankle_l)) && calib.preview.joints_mask == 0u);
    assert(calib.stored.joints[ankle_l].min_raw == 1160u && calib.stored.joints[ankle_l].max_raw == 2934u);
    /* a zero near 0 or 4095 is fine: the window is cut there, the zero stays inside it */
    const joint_limit_t low = at_zero(14u, 0), high = at_zero(14u, 4095);
    assert(low.min_raw == 0u && low.max_raw > 0u && high.max_raw == 4095u && high.min_raw < 4095u);
    r[1] = 14u;
    r[2] = 0x00;
    r[3] = 0x00;
    assert(cmd(r, 4u) == BRIDGE_DONE && memcmp(&calib.preview.joints[ankle_r], &low, sizeof(low)) == 0);
    r[2] = 0xff;
    r[3] = 0x0f;
    assert(cmd(r, 4u) == BRIDGE_DONE && memcmp(&calib.preview.joints[ankle_r], &high, sizeof(high)) == 0);
}

static void test_boot(void)
{
    setup();
    calib_record_t rec = sample_record();
    uint8_t page[EXT_FLASH_PAGE];
    memset(page, 0xff, sizeof(page));
    calib_record_pack(&rec, page);
    calib_boot(&calib, MODEL_OK, MODEL_CALIB_NEWEST, page);
    assert(calib.storage == CALIB_STORAGE_OK && calib_status_flags(&calib) == STATUS_CALIBRATION_STORED);
    assert(active(20u)->zero_raw == compiled(20u)->zero_raw + 7u && active(21u)->zero_raw == compiled(21u)->zero_raw);
    assert(active(22u)->zero_raw == compiled(22u)->zero_raw + 7u && joint_limits_active().date == 20261111u);
    assert(attitude_imu_id() == calib_imu_id(ROT, rec.gyro_bias_dps));
    assert(read_block(0u) == BRIDGE_DONE && header()[H_STORAGE] == 1u && header()[H_SRC_JOINTS] == 1u &&
           header()[H_SRC_IMU] == 1u);
    assert(u16(header() + H_STORED) == 0x0005u && f32(block() + SET_ROTATION + 4) == 1.0f && f32(block() + SET_BIAS) == -0.5f);
    calib_boot(&calib, MODEL_OK, MODEL_CALIB_OLDER, page);
    assert(calib.storage == CALIB_STORAGE_OLDER);
    assert(calib_status_flags(&calib) == (STATUS_CALIBRATION_STORED | STATUS_CALIBRATION_PROBLEM));
    /* a kind rejected: the rest in force, a problem reported */
    page[24u + 1u] = 1u;
    repack(page);
    calib_boot(&calib, MODEL_OK, MODEL_CALIB_NEWEST, page);
    assert(calib.source[0] == CALIB_SOURCE_REJECTED && active(20u)->zero_raw == compiled(20u)->zero_raw);
    assert(joint_limits_active().limits == joint_limits && calib.stored.imu);
    assert(calib_status_flags(&calib) == (STATUS_CALIBRATION_STORED | STATUS_CALIBRATION_PROBLEM));
    /* a reset of the rejected kind writes a clean record */
    const uint8_t reset[] = {CALIB_RESET, CALIB_KIND_JOINTS};
    assert(cmd(reset, sizeof(reset)) == BRIDGE_DONE && fake.saves == 1u && calib.source[0] == CALIB_SOURCE_COMPILED);
    assert(calib.stored.imu && fake.saved[8] == CALIB_KIND_IMU && calib_status_flags(&calib) == STATUS_CALIBRATION_STORED);
    /* nothing in force from damaged, unknown or unreadable storage */
    const int load[] = {MODEL_OK, MODEL_OK, MODEL_SPI_ERROR, MODEL_NO_CHIP};
    const uint8_t found[] = {MODEL_CALIB_DAMAGED, MODEL_CALIB_NEWEST, MODEL_CALIB_NEWEST, MODEL_CALIB_NONE};
    const uint8_t want[] = {CALIB_STORAGE_DAMAGED, CALIB_STORAGE_VERSION, CALIB_STORAGE_NO_FLASH, CALIB_STORAGE_NO_FLASH};
    calib_record_pack(&rec, page);
    page[6] = 9u;
    repack(page);
    for (unsigned k = 0; k < 4u; ++k) {
        calib_boot(&calib, load[k], found[k], page);
        assert(calib.storage == want[k] && calib_status_flags(&calib) == STATUS_CALIBRATION_PROBLEM);
        assert(joint_limits_active().limits == joint_limits && attitude_imu_id() == attitude_calibration.imu_sha_prefix);
    }
    calib_boot(&calib, MODEL_OK, MODEL_CALIB_NONE, NULL);
    assert(calib.storage == CALIB_STORAGE_NONE && calib_status_flags(&calib) == 0u);
    /* a reset after damage clears it, even with nothing stored */
    calib_boot(&calib, MODEL_OK, MODEL_CALIB_DAMAGED, NULL);
    const uint8_t all[] = {CALIB_RESET, CALIB_KINDS};
    const unsigned saves = fake.saves;
    assert(cmd(all, sizeof(all)) == BRIDGE_DONE && fake.saves == saves + 1u && header()[H_STORAGE] == CALIB_STORAGE_OK);
    assert(calib_status_flags(&calib) == 0u);
}

int main(void)
{
    test_vectors();
    test_rounding_and_poses();
    test_record();
    test_arguments();
    test_read();
    test_busy();
    test_joint_capture();
    test_joint_failures();
    test_imu_capture();
    test_imu_failures();
    test_saving();
    test_set_joint();
    test_boot();
    puts("calib: all tests passed");
    return 0;
}
