#include "attitude.h"
#include "duck_math.h"
#include <stddef.h>

#define G 9.80665
#define PI 3.141592653589793
#define GRAVITY_REFERENCE 9.8 /* ImuFilter 算加速度可信度用的参考值，不是 G */

/* 正在用的标定：attitude_use_imu 换掉它之前是编译期默认的。 */
static const double (*mount_rotation)[3] = attitude_calibration.rotation;
static const double *mount_gyro_bias = attitude_calibration.gyro_bias_dps;
static double stored_rotation[3][3], stored_gyro_bias[3];
static uint32_t stored_imu_id;
static bool imu_stored;

void attitude_use_imu(const double rotation[3][3], const double gyro_bias_dps[3], uint32_t id)
{
    imu_stored = rotation != NULL && gyro_bias_dps != NULL;
    if (!imu_stored) {
        mount_rotation = attitude_calibration.rotation;
        mount_gyro_bias = attitude_calibration.gyro_bias_dps;
        return;
    }
    for (unsigned k = 0; k < 3u; ++k) {
        for (unsigned j = 0; j < 3u; ++j) { stored_rotation[k][j] = rotation[k][j]; }
        stored_gyro_bias[k] = gyro_bias_dps[k];
    }
    stored_imu_id = id;
    mount_rotation = (const double (*)[3])stored_rotation;
    mount_gyro_bias = stored_gyro_bias;
}

uint32_t attitude_imu_id(void) { return imu_stored ? stored_imu_id : attitude_calibration.imu_sha_prefix; }

static double norm3(const double v[3])
{
    /* Python sum() 的顺序：((0 + a) + b) + c。 */
    return duck_sqrt(((0.0 + v[0] * v[0]) + v[1] * v[1]) + v[2] * v[2]);
}

void attitude_imu_input(const int16_t accel[3], const int16_t gyro[3],
                        double acc_n[3], double gyro_n[3])
{
    const double (*r)[3] = mount_rotation;
    double a[3], g[3];
    for (unsigned j = 0; j < 3u; ++j) {
        a[j] = (double)accel[j] * 8.0 / 32768.0;
        g[j] = (double)gyro[j] * 1000.0 / 32768.0 - mount_gyro_bias[j];
    }
    for (unsigned k = 0; k < 3u; ++k) {
        const double ab = ((0.0 + r[k][0] * a[0]) + r[k][1] * a[1]) + r[k][2] * a[2];
        const double gb = ((0.0 + r[k][0] * g[0]) + r[k][1] * g[1]) + r[k][2] * g[2];
        /* 重力方向（站着时是 (0, 0, -g)），不是比力。 */
        acc_n[k] = -ab * G;
        gyro_n[k] = gb;
    }
}

void attitude_reset(attitude_t *att)
{
    att->has_last = false;
    att->has_state = false;
}

bool attitude_update(attitude_t *att, uint32_t now_ms, const double acc_n[3],
                     const double gyro_n[3], const double vels_deg[JOINT_COUNT],
                     attitude_out_t *out)
{
    const attitude_calibration_t *c = &attitude_calibration;
    if (att->has_last && (int32_t)(now_ms - att->last_ms) <= 0) {
        att->has_last = false;
        return false;
    }
    /* 第一个样本（或者被拒掉的样本后面的那个）让滤波重新开始。 */
    const uint32_t dt_ms = att->has_last ? now_ms - att->last_ms : 10u;
    if (!att->has_last) { att->has_state = false; }
    att->has_last = true;
    att->last_ms = now_ms;

    const double norm = norm3(acc_n);
    const bool have_unit = norm > 1e-6;
    double unit[3] = {0.0, 0.0, 0.0};
    if (have_unit) {
        for (unsigned k = 0; k < 3u; ++k) { unit[k] = acc_n[k] / norm; }
    }
    if (!att->has_state || dt_ms > 100u) {
        /* 间隔太长时，单靠一个角速度样本重建不出来。 */
        for (unsigned k = 0; k < 3u; ++k) {
            att->gravity[k] = have_unit ? unit[k] : (k == 2u ? -1.0 : 0.0);
            att->gyro[k] = gyro_n[k];
        }
        for (unsigned i = 0; i < JOINT_COUNT; ++i) { att->vel[i] = vels_deg[i]; }
        att->has_state = true;
    } else {
        const double dt = (double)dt_ms / 1000.0;
        const double gx = att->gravity[0], gy = att->gravity[1], gz = att->gravity[2];
        const double wx = gyro_n[0] * (PI / 180.0), wy = gyro_n[1] * (PI / 180.0),
                     wz = gyro_n[2] * (PI / 180.0);
        /* 世界坐标系里固定的向量，在转动的机体坐标系里：dg/dt = -omega x g。 */
        double p[3] = {gx + (wz * gy - wy * gz) * dt,
                       gy + (wx * gz - wz * gx) * dt,
                       gz + (wy * gx - wx * gy) * dt};
        double pn = norm3(p);
        for (unsigned k = 0; k < 3u; ++k) { p[k] = p[k] / pn; }
        double off = norm / GRAVITY_REFERENCE - 1.0;
        off = off < 0.0 ? -off : off;
        double trust = 1.0 - off / 0.2;
        trust = trust > 0.0 ? trust : 0.0;
        const double gain = c->gravity_gain[dt_ms] * trust;
        if (have_unit) {
            for (unsigned k = 0; k < 3u; ++k) { p[k] = (1.0 - gain) * p[k] + gain * unit[k]; }
        }
        pn = norm3(p);
        for (unsigned k = 0; k < 3u; ++k) { att->gravity[k] = p[k] / pn; }
        const double ga = c->gyro_alpha[dt_ms], va = c->vel_alpha[dt_ms];
        for (unsigned k = 0; k < 3u; ++k) { att->gyro[k] = ga * att->gyro[k] + (1.0 - ga) * gyro_n[k]; }
        for (unsigned i = 0; i < JOINT_COUNT; ++i) { att->vel[i] = va * att->vel[i] + (1.0 - va) * vels_deg[i]; }
    }
    for (unsigned k = 0; k < 3u; ++k) {
        out->grav[k] = att->gravity[k];
        out->gyro_rad[k] = att->gyro[k] * PI / 180.0;
    }
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { out->vels_deg[i] = att->vel[i]; }
    return true;
}
