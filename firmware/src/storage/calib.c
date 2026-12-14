#include "calib.h"
#include "attitude.h"
#include "duck_math.h"
#include "model_store.h"
#include "status.h"
#include <string.h>

#define CPD 11.375 /* 4095 / 360，精确值 */
#define PI 3.141592653589793
#define DEG (180.0 / PI)
#define G_PER_COUNT (8.0 / 32768.0)
#define DPS_PER_COUNT (1000.0 / 32768.0)
#define STRAIGHT_LEG_DEG 58.3897 /* joint-calibration 的 zero.py 里的 Q_REF */
#define MIN_GRAVITY_G 0.85
#define MAX_GRAVITY_G 1.15
#define MAX_STD_ACCEL_G 0.02
#define MAX_ANGLE_DEG 3.0
#define MAX_STD_GYRO_DPS 0.30
#define MAX_MEAN_GYRO_DPS 2.0
#define MIN_TILT_DEG 10.0
#define MAX_TILT_DEG 50.0
#define MAX_BIAS_DIFFERENCE_DPS 0.35
#define ROTATION_TOLERANCE 1e-6

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { for (unsigned i = 0; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); } }
static void putf(uint8_t *p, float v) { uint32_t u; memcpy(&u, &v, 4u); put32(p, u); }
static void putd(uint8_t *p, double v)
{
    uint64_t u;
    memcpy(&u, &v, 8u);
    for (unsigned i = 0; i < 8u; ++i) { p[i] = (uint8_t)(u >> (8u * i)); }
}
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t get32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static double getd(const uint8_t *p)
{
    uint64_t u = 0u;
    for (unsigned i = 0; i < 8u; ++i) { u |= (uint64_t)p[i] << (8u * i); }
    double v;
    memcpy(&v, &u, 8u);
    return v;
}
static int16_t sat16(int32_t v) { return (int16_t)(v < -32768 ? -32768 : v > 32767 ? 32767 : v); }
static bool finite(double v) { return v - v == 0.0; }
static double dot3(const double a[3], const double b[3]) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
static double norm3(const double v[3]) { return duck_sqrt(dot3(v, v)); }
static void cross3(const double a[3], const double b[3], double out[3])
{
    out[0] = a[1] * b[2] - a[2] * b[1];
    out[1] = a[2] * b[0] - a[0] * b[2];
    out[2] = a[0] * b[1] - a[1] * b[0];
}

/* Python 的 round()：正好一半时取偶数。 */
static int32_t round_even(double x)
{
    int32_t t = (int32_t)x;
    double floor = (double)t;
    if (floor > x) { floor -= 1.0; --t; }
    const double d = x - floor;
    if (d > 0.5 || (d == 0.5 && (t & 1) != 0)) { ++t; }
    return t;
}

static const joint_limit_t *compiled_joint(uint8_t id)
{
    for (size_t k = 0; k < joint_limits_count; ++k) {
        if (joint_limits[k].id == id) { return &joint_limits[k]; }
    }
    return NULL;
}

/* 关节 ------------------------------------------------------------------------ */

double calib_pose_deg(uint8_t pose, unsigned i)
{
    if (pose != CALIB_POSE_STRAIGHT_LEGS || i >= JOINT_COUNT) { return 0.0; }
    switch (joint_ids[i]) {
    case 22: case 23: return -STRAIGHT_LEG_DEG;
    case 12: case 13: return STRAIGHT_LEG_DEG;
    default: return 0.0;
    }
}

void calib_joint_compute(const int32_t *readings, unsigned n, double ref_deg, const joint_limit_t *reference,
                         calib_joint_result_t *out)
{
    memset(out, 0, sizeof(*out));
    out->flags = CALIB_J_SELECTED;
    int32_t s[32];
    n = n < 32u ? n : 32u;
    if (n == 0u) { out->flags |= CALIB_J_WINDOW; return; }
    for (unsigned k = 0; k < n; ++k) {
        unsigned j = k;
        for (; j > 0u && s[j - 1u] > readings[k]; --j) { s[j] = s[j - 1u]; }
        s[j] = readings[k];
    }
    out->median = s[n / 2u];
    out->spread = s[n - 1u] - s[0];
    if (out->spread > CALIB_STILL_COUNTS) { out->flags |= CALIB_J_MOVED; }
    if (reference == NULL) {
        out->zero = out->median;
        out->flags |= CALIB_J_WINDOW;
        return;
    }
    /* make_joint_cal.py：round(raw - Q_REF * sign * CPD)，参考的窗口跟着零点一起平移 */
    const int32_t zero = round_even((double)out->median - (ref_deg * (double)reference->sign) * CPD);
    const int32_t lo = zero + (int32_t)reference->min_raw - (int32_t)reference->zero_raw;
    const int32_t hi = zero + (int32_t)reference->max_raw - (int32_t)reference->zero_raw;
    if (lo < 0 || hi > 4095) { out->flags |= CALIB_J_CLAMPED; }
    out->zero = zero;
    out->lo = lo > 0 ? lo : 0;
    out->hi = hi < 4095 ? hi : 4095;
    if (zero < 0 || zero > 4095) { out->flags |= CALIB_J_ZERO_RANGE; }
    if (!(out->lo < out->hi && out->lo <= zero && zero <= out->hi)) { out->flags |= CALIB_J_WINDOW; }
}

/* 关节 i 用它自己的零点：窗口从不存储、也不由外面给，总是编译期默认的那个跟着
 * 零点平移、再截到 0..4095；方向也是编译期默认的。零点在 0..4095 之外或者在这个窗口之外时
 * 返回 false。 */
static bool joint_at_zero(unsigned i, int32_t zero, joint_limit_t *out)
{
    const joint_limit_t *c = i < JOINT_COUNT ? compiled_joint(joint_ids[i]) : NULL;
    if (c == NULL || zero < 0 || zero > 4095) { return false; }
    int32_t lo = zero + (int32_t)c->min_raw - (int32_t)c->zero_raw;
    int32_t hi = zero + (int32_t)c->max_raw - (int32_t)c->zero_raw;
    lo = lo > 0 ? lo : 0;
    hi = hi < 4095 ? hi : 4095;
    *out = (joint_limit_t){c->id, c->sign, (uint16_t)zero, (uint16_t)lo, (uint16_t)hi};
    return lo < hi && lo <= zero && zero <= hi;
}

/* IMU --------------------------------------------------------------------------- */

void calib_imu_reset(calib_imu_acc_t *acc, int16_t (*buffer)[3], unsigned capacity)
{
    memset(acc, 0, sizeof(*acc));
    acc->accel = buffer;
    acc->capacity = buffer != NULL ? capacity : 0u;
}

bool calib_imu_add(calib_imu_acc_t *acc, const int16_t accel[3], const int16_t gyro[3])
{
    if (acc->n >= acc->capacity) { return false; }
    for (unsigned k = 0; k < 3u; ++k) {
        acc->accel[acc->n][k] = accel[k];
        acc->accel_sum[k] += accel[k];
        acc->accel_sq[k] += (int64_t)accel[k] * accel[k];
        acc->gyro_sum[k] += gyro[k];
        acc->gyro_sq[k] += (int64_t)gyro[k] * gyro[k];
    }
    ++acc->n;
    return true;
}

void calib_imu_assess(const calib_imu_acc_t *acc, calib_imu_pose_t *out)
{
    memset(out, 0, sizeof(*out));
    const unsigned n = acc->n;
    out->samples = (uint16_t)(n < 0xffffu ? n : 0xffffu);
    out->state = 2u;
    if (n == 0u) { out->result = CALIB_TOO_FEW; return; }
    /* 样本的均值，单位是 g 和 dps，和 statistics.mean 对 raw * 8 / 32768、raw * 1000 / 32768
     * 算的一样：和是精确的，按 2 的幂缩放也是精确的。 */
    double mean[3], gyro[3];
    for (unsigned k = 0; k < 3u; ++k) {
        mean[k] = (double)acc->accel_sum[k] / (double)n * G_PER_COUNT;
        gyro[k] = (double)(acc->gyro_sum[k] * 1000) / (double)n / 32768.0;
        out->mean_accel_g[k] = mean[k];
        out->mean_gyro_dps[k] = gyro[k];
        /* statistics.pstdev：n * sum(x^2) - sum(x)^2 用原始计数算是精确的 */
        const double sa = duck_sqrt((double)((int64_t)n * acc->accel_sq[k] - acc->accel_sum[k] * acc->accel_sum[k])) /
                          (double)n * G_PER_COUNT;
        const double sg = duck_sqrt((double)((int64_t)n * acc->gyro_sq[k] - acc->gyro_sum[k] * acc->gyro_sum[k])) /
                          (double)n * DPS_PER_COUNT;
        out->max_std_accel_g = sa > out->max_std_accel_g ? sa : out->max_std_accel_g;
        out->max_std_gyro_dps = sg > out->max_std_gyro_dps ? sg : out->max_std_gyro_dps;
    }
    const double norm = norm3(mean);
    bool spike = false;
    for (unsigned i = 0; i < n; ++i) {
        const double a[3] = {acc->accel[i][0] * G_PER_COUNT, acc->accel[i][1] * G_PER_COUNT, acc->accel[i][2] * G_PER_COUNT};
        const double length = norm3(a);
        spike = spike || length < MIN_GRAVITY_G || length > MAX_GRAVITY_G;
        double c[3];
        cross3(mean, a, c);
        const double angle = duck_atan2(norm3(c), dot3(mean, a)) * DEG;
        out->max_angle_deg = angle > out->max_angle_deg ? angle : out->max_angle_deg;
    }
    if (n < CALIB_IMU_MIN_SAMPLES) {
        out->result = CALIB_TOO_FEW;
    } else if (norm < MIN_GRAVITY_G || norm > MAX_GRAVITY_G || spike) {
        out->result = CALIB_NOT_GRAVITY;
    } else if (out->max_std_accel_g > MAX_STD_ACCEL_G || out->max_angle_deg > MAX_ANGLE_DEG) {
        out->result = CALIB_BODY_MOVED;
    } else if (out->max_std_gyro_dps > MAX_STD_GYRO_DPS || norm3(gyro) > MAX_MEAN_GYRO_DPS) {
        out->result = CALIB_ROTATING;
    } else {
        out->result = CALIB_OK;
        out->state = 1u;
    }
}

bool calib_rotation_ok(const double r[3][3])
{
    for (unsigned i = 0; i < 3u; ++i) {
        for (unsigned j = 0; j < 3u; ++j) {
            if (!finite(r[i][j])) { return false; }
        }
    }
    double c[3];
    cross3(r[1], r[2], c);
    const double det = dot3(r[0], c) - 1.0;
    if (det > ROTATION_TOLERANCE || det < -ROTATION_TOLERANCE) { return false; }
    for (unsigned i = 0; i < 3u; ++i) {
        for (unsigned j = 0; j < 3u; ++j) {
            const double e = dot3(r[i], r[j]) - (i == j ? 1.0 : 0.0);
            if (e > ROTATION_TOLERANCE || e < -ROTATION_TOLERANCE) { return false; }
        }
    }
    return true;
}

void calib_imu_solve(const calib_imu_pose_t *level, const calib_imu_pose_t *nose, calib_imu_solution_t *out)
{
    memset(out, 0, sizeof(*out));
    out->state = 2u;
    double d[3], z[3], h[3];
    for (unsigned k = 0; k < 3u; ++k) { d[k] = nose->mean_gyro_dps[k] - level->mean_gyro_dps[k]; }
    out->gyro_diff_dps = norm3(d);
    const double zn = norm3(level->mean_accel_g);
    for (unsigned k = 0; k < 3u; ++k) { z[k] = level->mean_accel_g[k] / zn; }
    const double along = dot3(nose->mean_accel_g, z);
    for (unsigned k = 0; k < 3u; ++k) { h[k] = nose->mean_accel_g[k] - along * z[k]; }
    const double hn = norm3(h);
    out->tilt_deg = duck_atan2(hn, along) * DEG;
    for (unsigned k = 0; k < 3u; ++k) { out->gyro_bias_dps[k] = level->mean_gyro_dps[k]; }
    if (!(zn > 0.0) || !finite(out->gyro_diff_dps) || out->gyro_diff_dps > MAX_BIAS_DIFFERENCE_DPS) {
        out->result = CALIB_GYRO_DIFFERS;
        return;
    }
    if (!(out->tilt_deg >= MIN_TILT_DEG && out->tilt_deg <= MAX_TILT_DEG)) {
        out->result = CALIB_TILT;
        return;
    }
    double x[3], y[3];
    for (unsigned k = 0; k < 3u; ++k) { x[k] = -(h[k] / hn); }
    cross3(z, x, y);
    const double yn = norm3(y);
    for (unsigned k = 0; k < 3u; ++k) {
        out->rotation[0][k] = x[k];
        out->rotation[1][k] = y[k] / yn;
        out->rotation[2][k] = z[k];
    }
    if (!calib_rotation_ok((const double (*)[3])out->rotation)) {
        out->result = CALIB_BAD_ROTATION;
        return;
    }
    out->result = CALIB_OK;
    out->state = 1u;
}

static bool imu_values_ok(const double rotation[3][3], const double bias[3])
{
    return calib_rotation_ok(rotation) && finite(bias[0]) && finite(bias[1]) && finite(bias[2]) &&
           norm3(bias) <= MAX_MEAN_GYRO_DPS;
}

/* 记录 -------------------------------------------------------------------------- */

#define R_LENGTH 4u
#define R_VERSION 6u
#define R_KINDS 8u
#define R_COUNT 9u
#define R_MASK 10u
#define R_DATES 12u
#define R_JOINTS 24u
#define R_ROTATION 144u
#define R_BIAS 216u
/* R_KINDS 的 bit 2、第三个日期和 240..247 在旧格式中是站姿零点：现在写 0、不读，
 * 所以那之前的记录照样读得出它的关节和 IMU。 */
#define R_CRC 248u
_Static_assert(R_CRC + 4u == CALIB_RECORD_BYTES && CALIB_RECORD_BYTES <= EXT_FLASH_PAGE, "record layout");
_Static_assert(R_JOINTS + 8u * JOINT_COUNT == R_ROTATION, "record layout");

static void put_imu(uint8_t out[96], const double rotation[3][3], const double bias[3])
{
    for (unsigned i = 0; i < 9u; ++i) { putd(out + 8u * i, rotation[i / 3u][i % 3u]); }
    for (unsigned k = 0; k < 3u; ++k) { putd(out + 72u + 8u * k, bias[k]); }
}
uint32_t calib_imu_id(const double rotation[3][3], const double gyro_bias_dps[3])
{
    uint8_t b[96];
    put_imu(b, rotation, gyro_bias_dps);
    return model_crc32(0u, b, sizeof(b));
}

static void put_joint(uint8_t *e, const joint_limit_t *j)
{
    if (j == NULL) { memset(e, 0, 8u); return; }
    e[0] = j->id;
    e[1] = (uint8_t)j->sign;
    put16(e + 2, j->zero_raw);
    put16(e + 4, j->min_raw);
    put16(e + 6, j->max_raw);
}

size_t calib_record_pack(const calib_record_t *rec, uint8_t out[CALIB_RECORD_BYTES])
{
    memset(out, 0, CALIB_RECORD_BYTES);
    memcpy(out, "DOCL", 4u);
    put16(out + R_LENGTH, CALIB_RECORD_BYTES);
    put16(out + R_VERSION, CALIB_RECORD_VERSION);
    out[R_KINDS] = (uint8_t)((rec->joints_mask != 0u ? CALIB_KIND_JOINTS : 0u) | (rec->imu ? CALIB_KIND_IMU : 0u));
    out[R_COUNT] = JOINT_COUNT;
    put16(out + R_MASK, rec->joints_mask);
    put32(out + R_DATES, rec->joints_date);
    put32(out + R_DATES + 4u, rec->imu_date);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        put_joint(out + R_JOINTS + 8u * i, (rec->joints_mask >> i & 1u) != 0u ? &rec->joints[i] : NULL);
    }
    if (rec->imu) { put_imu(out + R_ROTATION, (const double (*)[3])rec->rotation, rec->gyro_bias_dps); }
    put32(out + R_CRC, model_crc32(0u, out, R_CRC));
    return CALIB_RECORD_BYTES;
}

uint8_t calib_record_parse(const uint8_t *page, calib_record_t *rec, uint8_t source[2])
{
    memset(rec, 0, sizeof(*rec));
    source[0] = source[1] = CALIB_SOURCE_COMPILED;
    if (get16(page + R_VERSION) != CALIB_RECORD_VERSION || get16(page + R_LENGTH) != CALIB_RECORD_BYTES ||
        page[R_COUNT] != JOINT_COUNT) {
        return CALIB_STORAGE_VERSION;
    }
    const uint8_t kinds = page[R_KINDS];
    const uint16_t mask = get16(page + R_MASK);
    if ((kinds & CALIB_KIND_JOINTS) != 0u || mask != 0u) {
        bool ok = (kinds & CALIB_KIND_JOINTS) != 0u && mask != 0u && mask < (1u << JOINT_COUNT);
        for (unsigned i = 0; ok && i < JOINT_COUNT; ++i) {
            if ((mask >> i & 1u) == 0u) { continue; }
            /* 只取零点；窗口那几个字节是旧固件写的什么就是什么 */
            const uint8_t *e = page + R_JOINTS + 8u * i;
            const joint_limit_t *c = compiled_joint(joint_ids[i]);
            ok = c != NULL && e[0] == joint_ids[i] && (int8_t)e[1] == c->sign && joint_at_zero(i, get16(e + 2), &rec->joints[i]);
        }
        if (ok) {
            rec->joints_mask = mask;
            rec->joints_date = get32(page + R_DATES);
            source[0] = CALIB_SOURCE_STORED;
        } else {
            memset(rec->joints, 0, sizeof(rec->joints));
            source[0] = CALIB_SOURCE_REJECTED;
        }
    }
    if ((kinds & CALIB_KIND_IMU) != 0u) {
        for (unsigned i = 0; i < 9u; ++i) { rec->rotation[i / 3u][i % 3u] = getd(page + R_ROTATION + 8u * i); }
        for (unsigned k = 0; k < 3u; ++k) { rec->gyro_bias_dps[k] = getd(page + R_BIAS + 8u * k); }
        if (imu_values_ok((const double (*)[3])rec->rotation, rec->gyro_bias_dps)) {
            rec->imu = true;
            rec->imu_date = get32(page + R_DATES + 4u);
            source[1] = CALIB_SOURCE_STORED;
        } else {
            memset(rec->rotation, 0, sizeof(rec->rotation));
            memset(rec->gyro_bias_dps, 0, sizeof(rec->gyro_bias_dps));
            source[1] = CALIB_SOURCE_REJECTED;
        }
    }
    return CALIB_STORAGE_OK;
}

/* 正在用的 ------------------------------------------------------------------------ */

static void put_in_force(const calib_t *c)
{
    const calib_record_t *s = &c->stored;
    if (s->joints_mask != 0u) {
        joint_limit_t table[JOINT_LIMITS_MAX];
        const size_t n = joint_limits_count < JOINT_LIMITS_MAX ? joint_limits_count : JOINT_LIMITS_MAX;
        for (size_t k = 0; k < n; ++k) {
            table[k] = joint_limits[k];
            for (unsigned i = 0; i < JOINT_COUNT; ++i) {
                if ((s->joints_mask >> i & 1u) != 0u && joint_limits[k].id == joint_ids[i]) { table[k] = s->joints[i]; }
            }
        }
        joint_limits_use(table, n, s->joints_date);
    } else {
        joint_limits_use(NULL, 0u, 0u);
    }
    if (s->imu) {
        attitude_use_imu((const double (*)[3])s->rotation, s->gyro_bias_dps,
                         calib_imu_id((const double (*)[3])s->rotation, s->gyro_bias_dps));
    } else {
        attitude_use_imu(NULL, NULL, 0u);
    }
}

void calib_init(calib_t *c, const calib_io_t *io)
{
    memset(c, 0, sizeof(*c));
    c->io = *io;
    put_in_force(c);
}

void calib_boot(calib_t *c, int load_result, uint8_t found, const uint8_t *page)
{
    memset(&c->stored, 0, sizeof(c->stored));
    c->source[0] = c->source[1] = CALIB_SOURCE_COMPILED;
    if (load_result != MODEL_OK) {
        c->storage = CALIB_STORAGE_NO_FLASH;
    } else if (found == MODEL_CALIB_NONE) {
        c->storage = CALIB_STORAGE_NONE;
    } else if (found == MODEL_CALIB_DAMAGED || page == NULL) {
        c->storage = CALIB_STORAGE_DAMAGED;
    } else {
        const uint8_t r = calib_record_parse(page, &c->stored, c->source);
        c->storage = r != CALIB_STORAGE_OK ? r : found == MODEL_CALIB_NEWEST ? CALIB_STORAGE_OK : CALIB_STORAGE_OLDER;
    }
    put_in_force(c);
}

uint8_t calib_status_flags(const calib_t *c)
{
    uint8_t f = 0u;
    if (c->stored.joints_mask != 0u || c->stored.imu) { f |= STATUS_CALIBRATION_STORED; }
    if ((c->storage != CALIB_STORAGE_NONE && c->storage != CALIB_STORAGE_OK) || c->source[0] == CALIB_SOURCE_REJECTED ||
        c->source[1] == CALIB_SOURCE_REJECTED) {
        f |= STATUS_CALIBRATION_PROBLEM;
    }
    return f;
}

/* 采样 ------------------------------------------------------------------------------ */

static calib_imu_pose_t *pose_of(calib_t *c) { return c->kind == CALIB_SAMPLE_LEVEL ? &c->level : &c->nose; }

static void end_capture(calib_t *c, uint8_t result)
{
    c->state = result == CALIB_OK ? CALIB_CAPTURE_DONE : CALIB_CAPTURE_FAILED;
    c->result = result;
}

static void fail(calib_t *c, uint8_t result)
{
    if (c->kind == CALIB_SAMPLE_JOINTS) {
        c->joint_state = 2u;
        c->joint_result = result;
    } else {
        calib_imu_pose_t *p = pose_of(c);
        p->samples = (uint16_t)c->acc.n;
        p->state = 2u;
        p->result = result;
    }
    end_capture(c, result);
}

static void start(calib_t *c, uint8_t kind, uint32_t now)
{
    c->kind = kind;
    c->state = CALIB_CAPTURE_RUNNING;
    c->result = CALIB_OK;
    c->samples = 0u;
    c->started_ms = c->next_ms = now;
    c->elapsed_ms = 0u;
    if (kind == CALIB_SAMPLE_JOINTS) {
        c->joint_state = c->joint_result = 0u;
        memset(c->joints, 0, sizeof(c->joints));
        c->preview.joints_mask = 0u;
        return;
    }
    memset(pose_of(c), 0, sizeof(calib_imu_pose_t));
    memset(&c->solution, 0, sizeof(c->solution));
    c->preview.imu = false;
    calib_imu_reset(&c->acc, c->buf.accel, CALIB_IMU_MAX_SAMPLES);
    int16_t a[3], g[3];
    uint32_t sequence = 0u;
    (void)c->io.read_imu(c->io.user, a, g, &sequence);
    c->imu_sequence = sequence; /* 开始以后取的样本才算 */
}

static void finish_joints(calib_t *c)
{
    bool moved = false, bad = false;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if ((c->joint_mask >> i & 1u) == 0u) { continue; }
        int32_t readings[CALIB_JOINT_SAMPLES];
        for (unsigned k = 0; k < CALIB_JOINT_SAMPLES; ++k) { readings[k] = c->buf.joints[k][i]; }
        calib_joint_compute(readings, CALIB_JOINT_SAMPLES, calib_pose_deg(c->joint_pose, i), compiled_joint(joint_ids[i]),
                            &c->joints[i]);
        moved = moved || (c->joints[i].flags & CALIB_J_MOVED) != 0u;
        bad = bad || (c->joints[i].flags & (CALIB_J_ZERO_RANGE | CALIB_J_WINDOW)) != 0u;
    }
    const uint8_t result = moved ? CALIB_MOVED : bad ? CALIB_BAD_JOINT : CALIB_OK;
    if (result == CALIB_OK) {
        for (unsigned i = 0; i < JOINT_COUNT; ++i) {
            if ((c->joint_mask >> i & 1u) == 0u) { continue; }
            (void)joint_at_zero(i, c->joints[i].zero, &c->preview.joints[i]); /* 上面查过：无标志 */
        }
        c->preview.joints_mask = c->joint_mask;
    }
    c->joint_state = result == CALIB_OK ? 1u : 2u;
    c->joint_result = result;
    end_capture(c, result);
}

static void finish_imu(calib_t *c)
{
    calib_imu_pose_t *p = pose_of(c);
    calib_imu_assess(&c->acc, p);
    uint8_t result = p->result;
    if (result == CALIB_OK && c->level.state == 1u && c->nose.state == 1u) {
        calib_imu_solve(&c->level, &c->nose, &c->solution);
        if (c->solution.result == CALIB_OK) {
            memcpy(c->preview.rotation, c->solution.rotation, sizeof(c->preview.rotation));
            memcpy(c->preview.gyro_bias_dps, c->solution.gyro_bias_dps, sizeof(c->preview.gyro_bias_dps));
            c->preview.imu = true;
        } else { /* 刚采的这个姿势要重采 */
            result = c->solution.result;
            p->state = 2u;
            p->result = result;
        }
    }
    end_capture(c, result);
}

void calib_poll(calib_t *c, uint32_t now_ms)
{
    if (c->state != CALIB_CAPTURE_RUNNING) { return; }
    c->elapsed_ms = now_ms - c->started_ms;
    if (c->io.busy(c->io.user) != BRIDGE_DONE) {
        fail(c, CALIB_TORQUE);
        return;
    }
    if (c->kind == CALIB_SAMPLE_JOINTS) {
        if ((int32_t)(now_ms - c->next_ms) < 0) { return; }
        int32_t position[JOINT_COUNT];
        if (!c->io.read_joints(c->io.user, position)) {
            fail(c, CALIB_NO_REPLY);
            return;
        }
        for (unsigned i = 0; i < JOINT_COUNT; ++i) { c->buf.joints[c->samples][i] = sat16(position[i]); }
        ++c->samples;
        c->next_ms = c->started_ms + c->samples * CALIB_JOINT_PERIOD_MS;
        if (c->samples == CALIB_JOINT_SAMPLES) { finish_joints(c); }
        return;
    }
    int16_t a[3], g[3];
    uint32_t sequence;
    if (!c->io.read_imu(c->io.user, a, g, &sequence)) {
        fail(c, CALIB_IMU_UNUSABLE);
        return;
    }
    if (sequence != c->imu_sequence) {
        c->imu_sequence = sequence;
        if (calib_imu_add(&c->acc, a, g)) { c->samples = (uint16_t)c->acc.n; }
    }
    if ((uint32_t)(now_ms - c->started_ms) >= CALIB_IMU_MS || c->acc.n >= c->acc.capacity) { finish_imu(c); }
}

/* 回复 --------------------------------------------------------------------------------- */

static uint8_t preview_kinds(const calib_t *c)
{
    return (uint8_t)((c->preview.joints_mask != 0u ? CALIB_KIND_JOINTS : 0u) | (c->preview.imu ? CALIB_KIND_IMU : 0u));
}

/* 头：采样按进度头写（它是哪一种、开始以后过了多少 ms、一共要多少 ms），然后是
 * 正在用的标定和预览。 */
static void put_header(const calib_t *c, uint8_t *out, uint32_t now)
{
    const uint32_t elapsed = c->state == CALIB_CAPTURE_RUNNING ? now - c->started_ms : c->elapsed_ms;
    const uint32_t total = c->kind == CALIB_SAMPLE_JOINTS ? CALIB_JOINT_MS : c->kind != 0u ? CALIB_IMU_MS : 0u;
    bridge_put_progress(out, CALIB_VERSION, c->state, (bridge_reason_t)c->result, c->kind, elapsed, total);
    out[12] = c->storage;
    out[13] = c->source[0];
    out[14] = c->source[1];
    out[15] = preview_kinds(c);
    out[16] = (uint8_t)((c->level.state == 1u ? 1u : 0u) | (c->nose.state == 1u ? 2u : 0u));
    put16(out + 17, c->samples);
    put16(out + 19, c->stored.joints_mask);
}
_Static_assert(BRIDGE_PROGRESS_SIZE + 9u == CALIB_HEADER_SIZE, "CALIBRATE head layout");

static const joint_limit_t *active_joint(uint8_t id)
{
    const joint_table_t t = joint_limits_active();
    for (size_t k = 0; k < t.count; ++k) {
        if (t.limits[k].id == id) { return &t.limits[k]; }
    }
    return NULL;
}

/* 一套标定：它有哪几种、关节的日期、IMU 的标识、按总线顺序排的关节、安装角的旋转矩阵和
 * 陀螺仪零偏。 */
#define S_JOINTS 9u
#define S_ROTATION 129u
#define S_BIAS 165u
_Static_assert(S_JOINTS + 8u * JOINT_COUNT == S_ROTATION && S_ROTATION + 36u == S_BIAS && S_BIAS + 12u == CALIB_SET_SIZE,
               "calibration set layout");

static void put_mount(uint8_t *b, const double rotation[3][3], const double bias[3])
{
    for (unsigned i = 0; i < 9u; ++i) { putf(b + S_ROTATION + 4u * i, (float)rotation[i / 3u][i % 3u]); }
    for (unsigned k = 0; k < 3u; ++k) { putf(b + S_BIAS + 4u * k, (float)bias[k]); }
}

static void put_set(const calib_t *c, uint8_t which, uint8_t *b)
{
    const attitude_calibration_t *a = &attitude_calibration;
    memset(b, 0, CALIB_SET_SIZE);
    if (which == 1u) { /* 编译期默认的 */
        b[0] = CALIB_KINDS;
        put32(b + 1, joint_limits_date);
        put32(b + 5, a->imu_sha_prefix);
        for (unsigned i = 0; i < JOINT_COUNT; ++i) { put_joint(b + S_JOINTS + 8u * i, compiled_joint(joint_ids[i])); }
        put_mount(b, a->rotation, a->gyro_bias_dps);
        return;
    }
    if (which == 0u) { /* 正在用的 */
        const calib_record_t *s = &c->stored;
        b[0] = CALIB_KINDS;
        put32(b + 1, joint_limits_active().date);
        put32(b + 5, attitude_imu_id());
        for (unsigned i = 0; i < JOINT_COUNT; ++i) { put_joint(b + S_JOINTS + 8u * i, active_joint(joint_ids[i])); }
        put_mount(b, s->imu ? (const double (*)[3])s->rotation : a->rotation, s->imu ? s->gyro_bias_dps : a->gyro_bias_dps);
        return;
    }
    const uint8_t kinds = preview_kinds(c); /* 预览 */
    b[0] = kinds;
    if ((kinds & CALIB_KIND_JOINTS) != 0u) {
        for (unsigned i = 0; i < JOINT_COUNT; ++i) {
            const bool fresh = (c->preview.joints_mask >> i & 1u) != 0u;
            put_joint(b + S_JOINTS + 8u * i, fresh ? &c->preview.joints[i] : active_joint(joint_ids[i]));
        }
    }
    if ((kinds & CALIB_KIND_IMU) != 0u) {
        put32(b + 5, calib_imu_id((const double (*)[3])c->preview.rotation, c->preview.gyro_bias_dps));
        put_mount(b, (const double (*)[3])c->preview.rotation, c->preview.gyro_bias_dps);
    }
}

static void put_pose(uint8_t *b, const calib_imu_pose_t *p)
{
    put16(b, p->samples);
    b[2] = p->state;
    b[3] = p->result;
    for (unsigned k = 0; k < 3u; ++k) {
        putf(b + 4u + 4u * k, (float)p->mean_accel_g[k]);
        putf(b + 16u + 4u * k, (float)p->mean_gyro_dps[k]);
    }
    putf(b + 28, (float)p->max_std_accel_g);
    putf(b + 32, (float)p->max_std_gyro_dps);
    putf(b + 36, (float)p->max_angle_deg);
}

/* 采样报告：关节的采样（状态、结果、姿势、掩码，然后每个关节 11 字节）、IMU 的两个姿势
 * （各 40 字节）和由它们解出的安装角。 */
#define R_POSE_LEVEL 170u
#define R_POSE_NOSE 210u
#define R_SOLVE 250u
_Static_assert(5u + 11u * JOINT_COUNT == R_POSE_LEVEL && R_POSE_LEVEL + 40u == R_POSE_NOSE && R_POSE_NOSE + 40u == R_SOLVE &&
                   R_SOLVE + 10u == CALIB_REPORT_SIZE,
               "capture report layout");

static void put_report(const calib_t *c, uint8_t *b)
{
    memset(b, 0, CALIB_REPORT_SIZE);
    b[0] = c->joint_state;
    b[1] = c->joint_result;
    b[2] = c->joint_pose;
    put16(b + 3, c->joint_mask);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const calib_joint_result_t *r = &c->joints[i];
        if ((r->flags & CALIB_J_SELECTED) == 0u) { continue; }
        uint8_t *e = b + 5u + 11u * i;
        put16(e, (uint16_t)sat16(r->median));
        put16(e + 2, (uint16_t)(r->spread > 0xffff ? 0xffff : r->spread));
        put16(e + 4, (uint16_t)sat16(r->zero));
        put16(e + 6, (uint16_t)sat16(r->lo));
        put16(e + 8, (uint16_t)sat16(r->hi));
        e[10] = r->flags;
    }
    put_pose(b + R_POSE_LEVEL, &c->level);
    put_pose(b + R_POSE_NOSE, &c->nose);
    b[R_SOLVE] = c->solution.state;
    b[R_SOLVE + 1u] = c->solution.result;
    putf(b + R_SOLVE + 2u, (float)c->solution.tilt_deg);
    putf(b + R_SOLVE + 6u, (float)c->solution.gyro_diff_dps);
}

/* 保存 ------------------------------------------------------------------------------------ */

/* 写入 rec 并把它换成正在用的；Flash 现在写不了时置 *busy。 */
static uint8_t write_record(calib_t *c, const calib_record_t *rec, bool *busy)
{
    uint8_t bytes[CALIB_RECORD_BYTES];
    const size_t n = calib_record_pack(rec, bytes);
    const int r = c->io.save(c->io.user, bytes, n);
    if (r == MODEL_BUSY) {
        *busy = true;
        return CALIB_OK;
    }
    if (r != MODEL_OK) { return CALIB_FLASH; }
    c->stored = *rec;
    c->storage = CALIB_STORAGE_OK;
    c->source[0] = rec->joints_mask != 0u ? CALIB_SOURCE_STORED : CALIB_SOURCE_COMPILED;
    c->source[1] = rec->imu ? CALIB_SOURCE_STORED : CALIB_SOURCE_COMPILED;
    put_in_force(c);
    if (c->io.applied != NULL) { c->io.applied(c->io.user); }
    return CALIB_OK;
}

static uint8_t save(calib_t *c, uint8_t kinds, uint32_t date, bool *busy)
{
    if (((kinds & CALIB_KIND_JOINTS) != 0u && c->preview.joints_mask == 0u) ||
        ((kinds & CALIB_KIND_IMU) != 0u && !c->preview.imu)) {
        return CALIB_NO_PREVIEW;
    }
    calib_record_t rec = c->stored;
    if ((kinds & CALIB_KIND_JOINTS) != 0u) {
        for (unsigned i = 0; i < JOINT_COUNT; ++i) {
            if ((c->preview.joints_mask >> i & 1u) != 0u) { rec.joints[i] = c->preview.joints[i]; }
        }
        rec.joints_mask |= c->preview.joints_mask;
        rec.joints_date = date;
    }
    if ((kinds & CALIB_KIND_IMU) != 0u) {
        memcpy(rec.rotation, c->preview.rotation, sizeof(rec.rotation));
        memcpy(rec.gyro_bias_dps, c->preview.gyro_bias_dps, sizeof(rec.gyro_bias_dps));
        rec.imu = true;
        rec.imu_date = date;
    }
    const uint8_t result = write_record(c, &rec, busy);
    if (result == CALIB_OK && !*busy) {
        if ((kinds & CALIB_KIND_JOINTS) != 0u) { c->preview.joints_mask = 0u; }
        if ((kinds & CALIB_KIND_IMU) != 0u) { c->preview.imu = false; }
    }
    return result;
}

static uint8_t reset(calib_t *c, uint8_t kinds, bool *busy)
{
    calib_record_t rec = c->stored;
    bool change = false;
    if ((kinds & CALIB_KIND_JOINTS) != 0u) {
        change = change || rec.joints_mask != 0u || c->source[0] == CALIB_SOURCE_REJECTED;
        rec.joints_mask = 0u;
        rec.joints_date = 0u;
        memset(rec.joints, 0, sizeof(rec.joints));
    }
    if ((kinds & CALIB_KIND_IMU) != 0u) {
        change = change || rec.imu || c->source[1] == CALIB_SOURCE_REJECTED;
        rec.imu = false;
        rec.imu_date = 0u;
        memset(rec.rotation, 0, sizeof(rec.rotation));
        memset(rec.gyro_bias_dps, 0, sizeof(rec.gyro_bias_dps));
    }
    if (!change && (c->storage == CALIB_STORAGE_NONE || c->storage == CALIB_STORAGE_OK)) { return CALIB_OK; }
    return write_record(c, &rec, busy);
}

/* 命令 ----------------------------------------------------------------------------------- */

static size_t needed(uint8_t sub, const uint8_t *request)
{
    if (sub != CALIB_READ) { return CALIB_HEADER_SIZE; }
    return CALIB_HEADER_SIZE + (request[1] == 3u ? CALIB_REPORT_SIZE : CALIB_SET_SIZE);
}

static unsigned joint_index(uint8_t id)
{
    unsigned i = 0;
    while (i < JOINT_COUNT && joint_ids[i] != id) { ++i; }
    return i;
}

static bool values_ok(const uint8_t *request)
{
    switch (request[0]) {
    case CALIB_READ: return request[1] <= 3u;
    case CALIB_SAMPLE_JOINTS: {
        const uint16_t mask = get16(request + 1);
        return mask != 0u && mask < (1u << JOINT_COUNT) && request[3] <= CALIB_POSE_STRAIGHT_LEGS;
    }
    case CALIB_SAVE:
    case CALIB_RESET: return request[1] != 0u && request[1] <= CALIB_KINDS;
    case CALIB_SET_JOINT: {
        /* 和存储的关节开机时要过的检查一样 */
        joint_limit_t j;
        return joint_at_zero(joint_index(request[1]), get16(request + 2), &j);
    }
    default: return true;
    }
}

/* DONE，或者请求哪里不对：没有这个子命令、长度不对、值不对。 */
static bridge_reason_t arguments(const uint8_t *request, size_t len)
{
    /* 按子命令排；SET_JOINT 是 ID 和一个 u16 的零点（4 字节；旧格式带窗口，8 字节） */
    static const uint8_t lengths[] = {
        [CALIB_READ] = 2u, [CALIB_SAMPLE_JOINTS] = 4u, [CALIB_SAMPLE_LEVEL] = 1u, [CALIB_SAMPLE_NOSE] = 1u,
        [CALIB_SET_JOINT] = 4u, [CALIB_SAVE] = 6u, [CALIB_RESET] = 2u, [CALIB_CANCEL] = 1u};
    _Static_assert(sizeof(lengths) == CALIB_CANCEL + 1u, "a length for every sub-command, none missing");
    if (len == 0u) { return BRIDGE_WHY_MALFORMED; }
    const uint8_t sub = request[0];
    if (sub >= sizeof(lengths) || lengths[sub] == 0u) { return BRIDGE_WHY_MALFORMED; }
    if (len != lengths[sub]) { return BRIDGE_WHY_MALFORMED; }
    return values_ok(request) ? BRIDGE_DONE : BRIDGE_WHY_VALUE;
}

bridge_reason_t calib_command(calib_t *c, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                              size_t *out_len, uint32_t now_ms)
{
    *out_len = 0u;
    const bridge_reason_t wrong = arguments(request, len);
    if (wrong != BRIDGE_DONE) { return wrong; }
    const uint8_t sub = request[0];
    if (capacity < needed(sub, request)) { return BRIDGE_WHY_INTERNAL; }
    /* 会写的那几个：舵机总线空着（松力、没有租约）是 host.c 的 needs 查的，这里只看采样。 */
    if (sub != CALIB_READ && sub != CALIB_CANCEL && c->state == CALIB_CAPTURE_RUNNING) { return BRIDGE_WHY_SAMPLING; }
    uint8_t result = CALIB_OK;
    bool busy = false;
    switch (sub) {
    case CALIB_SAMPLE_JOINTS:
        c->joint_mask = get16(request + 1);
        c->joint_pose = request[3];
        start(c, sub, now_ms);
        break;
    case CALIB_SAMPLE_LEVEL:
    case CALIB_SAMPLE_NOSE:
        start(c, sub, now_ms);
        break;
    case CALIB_SET_JOINT: {
        const unsigned i = joint_index(request[1]);
        (void)joint_at_zero(i, get16(request + 2), &c->preview.joints[i]); /* arguments_ok 查过了 */
        c->preview.joints_mask = (uint16_t)(c->preview.joints_mask | (1u << i));
        break;
    }
    case CALIB_SAVE:
        result = save(c, request[1], get32(request + 2), &busy);
        break;
    case CALIB_RESET:
        result = reset(c, request[1], &busy);
        break;
    case CALIB_CANCEL:
        if (c->state == CALIB_CAPTURE_RUNNING) {
            c->elapsed_ms = now_ms - c->started_ms;
            fail(c, CALIB_CANCELLED);
        }
        break;
    default:
        break;
    }
    if (busy) { return BRIDGE_WHY_FLASH_BUSY; }
    /* 保存或恢复出厂没做成是失败，不是一条说它没做成的回复。 */
    if (result != CALIB_OK) { return (bridge_reason_t)result; }
    put_header(c, out, now_ms);
    *out_len = CALIB_HEADER_SIZE;
    if (sub == CALIB_READ) {
        if (request[1] == 3u) {
            put_report(c, out + CALIB_HEADER_SIZE);
            *out_len += CALIB_REPORT_SIZE;
        } else {
            put_set(c, request[1], out + CALIB_HEADER_SIZE);
            *out_len += CALIB_SET_SIZE;
        }
    }
    return BRIDGE_DONE;
}
