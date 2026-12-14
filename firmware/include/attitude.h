#ifndef DUCK_ATTITUDE_H
#define DUCK_ATTITUDE_H
/* Body-frame gravity, smoothed gyro and smoothed joint speeds: the vendor
 * receive-side filter (rl_core.ImuFilter behind proc.SignalFilter), ported
 * operation for operation in double. */
#include "joints.h"
#include <stdbool.h>
#include <stdint.h>

typedef struct {
    bool has_last;   /* SignalFilter._last_t is set */
    uint32_t last_ms;
    bool has_state;  /* ImuFilter._gravity is set */
    double gravity[3], gyro[3], vel[JOINT_COUNT];
} attitude_t;

typedef struct {
    double grav[3];          /* unit vector; standing level = (0, 0, -1) */
    double gyro_rad[3];      /* rad/s */
    double vels_deg[JOINT_COUNT];
} attitude_out_t;

/* Raw ICM-42688-P counts (+/-8 g, +/-1000 dps) to the filter's input: the
 * mounting rotation and gyro bias of the IMU calibration and the gravity
 * sign, in v5io.read_imu order. */
void attitude_imu_input(const int16_t accel[3], const int16_t gyro[3],
                        double acc_n[3], double gyro_n[3]);
void attitude_reset(attitude_t *att);
/* One sample at now_ms. False (and the next sample starts over) if time did
 * not advance, as SignalFilter rejects a repeated timestamp. */
bool attitude_update(attitude_t *att, uint32_t now_ms, const double acc_n[3],
                     const double gyro_n[3], const double vels_deg[JOINT_COUNT],
                     attitude_out_t *out);

/* Generated from the IMU calibration file (tools/gen_calibration.py). */
typedef struct {
    double rotation[3][3];      /* sensor -> body */
    double gyro_bias_dps[3];    /* sensor axes */
    /* For dt = 1..100 ms: 1 - exp(-dt/0.3), 0.5^(dt/0.01), 0.4^(dt/0.01). */
    double gravity_gain[101], gyro_alpha[101], vel_alpha[101];
    uint32_t imu_sha_prefix;
} attitude_calibration_t;
extern const attitude_calibration_t attitude_calibration;

/* The IMU calibration in use: the compiled one above, unless this
 * puts a stored one in its place; NULL goes back. id is what STATUS reports
 * for it: the file's sha256 prefix when compiled, the stored bytes' CRC-32
 * when stored. */
void attitude_use_imu(const double rotation[3][3], const double gyro_bias_dps[3], uint32_t id);
uint32_t attitude_imu_id(void);

#endif
