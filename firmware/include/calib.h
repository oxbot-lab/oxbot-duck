#ifndef DUCK_CALIB_H
#define DUCK_CALIB_H
/* On-board calibration (CALIBRATE in docs/protocol.md): joint zeros
 * and the IMU mounting, sampled and checked here, kept in the external
 * flash's calibration log (model_store.h) and in force from boot or from a
 * save. What is not stored stays the compiled calibration. A joint's window is
 * never taken from the log or a command: it is always the compiled window moved
 * with the joint's zero. No hardware
 * access: calib_io_t does it. The algorithms are tools/make_joint_cal.py's and
 * imu-calibration's capture.assess and calibration_math.calibrate. */
#include "bridge.h"
#include "joint_limits.h"
#include "joints.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CALIB_VERSION BRIDGE_CALIBRATE_VERSION /* the reply's first byte, and INFO's for CALIBRATE */
#define CALIB_HEADER_SIZE 21u /* the progress head, then the calibration's state */
#define CALIB_SET_SIZE 177u
#define CALIB_REPORT_SIZE 260u
#define CALIB_RECORD_VERSION 1u
#define CALIB_RECORD_BYTES 252u
#define CALIB_JOINT_SAMPLES 20u
#define CALIB_JOINT_PERIOD_MS 50u
#define CALIB_JOINT_MS ((CALIB_JOINT_SAMPLES - 1u) * CALIB_JOINT_PERIOD_MS)
#define CALIB_STILL_COUNTS 12 /* tools/head_zero.py STILL */
#define CALIB_IMU_MS 10000u
#define CALIB_IMU_MIN_SAMPLES 250u
#define CALIB_IMU_MAX_SAMPLES 1100u
_Static_assert(CALIB_HEADER_SIZE + CALIB_REPORT_SIZE <= BRIDGE_CALIBRATE_MAX_SIZE, "CALIBRATE reply size");

enum { CALIB_KIND_JOINTS = 1, CALIB_KIND_IMU = 2, CALIB_KINDS = 3 };
/* The sub-commands, numbered without gaps: read; the three captures and setting a joint,
 * which fill the preview; save, reset; cancel. */
enum {
    CALIB_READ = 0, CALIB_SAMPLE_JOINTS = 1, CALIB_SAMPLE_LEVEL = 2, CALIB_SAMPLE_NOSE = 3,
    /* One joint's zero given outright (ID, u16 zero), into the preview, its window the compiled
     * one moved with it: a zero without a capture. A window came with it in the previous calibration format. */
    CALIB_SET_JOINT = 4,
    CALIB_SAVE = 5, CALIB_RESET = 6, CALIB_CANCEL = 7
};
enum { CALIB_POSE_MODEL_ZERO = 0, CALIB_POSE_STRAIGHT_LEGS = 1 };
/* How a capture, a save or a reset ended: bridge.h's reasons, which the capture's results
 * in the reply are and a refused save or reset returns. */
enum {
    CALIB_OK = BRIDGE_DONE,
    CALIB_TORQUE = BRIDGE_WHY_CAPTURE_TORQUE, CALIB_NO_REPLY = BRIDGE_WHY_CAPTURE_NO_REPLY,
    CALIB_MOVED = BRIDGE_WHY_JOINT_MOVED, CALIB_BAD_JOINT = BRIDGE_WHY_JOINT_BAD,
    CALIB_IMU_UNUSABLE = BRIDGE_WHY_IMU_UNUSABLE, CALIB_TOO_FEW = BRIDGE_WHY_IMU_TOO_FEW,
    CALIB_NOT_GRAVITY = BRIDGE_WHY_NOT_GRAVITY, CALIB_BODY_MOVED = BRIDGE_WHY_BODY_MOVED,
    CALIB_ROTATING = BRIDGE_WHY_ROTATING, CALIB_TILT = BRIDGE_WHY_TILT,
    CALIB_GYRO_DIFFERS = BRIDGE_WHY_GYRO_DIFFERS, CALIB_BAD_ROTATION = BRIDGE_WHY_BAD_ROTATION,
    CALIB_CANCELLED = BRIDGE_WHY_CANCELLED,
    CALIB_NO_PREVIEW = BRIDGE_WHY_ORDER, /* saving a kind that is not sampled yet: a step out of order */
    CALIB_FLASH = BRIDGE_WHY_FLASH
};
enum {
    CALIB_STORAGE_NONE = 0, CALIB_STORAGE_OK = 1, CALIB_STORAGE_DAMAGED = 2, CALIB_STORAGE_VERSION = 3,
    CALIB_STORAGE_NO_FLASH = 4, CALIB_STORAGE_OLDER = 5
};
enum { CALIB_SOURCE_COMPILED = 0, CALIB_SOURCE_STORED = 1, CALIB_SOURCE_REJECTED = 2 };
/* A capture's state is the progress head's. */
enum {
    CALIB_CAPTURE_NONE = BRIDGE_PROGRESS_NONE, CALIB_CAPTURE_RUNNING = BRIDGE_PROGRESS_RUNNING,
    CALIB_CAPTURE_DONE = BRIDGE_PROGRESS_DONE, CALIB_CAPTURE_FAILED = BRIDGE_PROGRESS_FAILED
};
/* Joint report flags. */
enum { CALIB_J_SELECTED = 1, CALIB_J_MOVED = 2, CALIB_J_ZERO_RANGE = 4, CALIB_J_WINDOW = 8, CALIB_J_CLAMPED = 16 };

/* One joint from n readings in the reference pose: the median (sorted[n / 2]),
 * the spread, zero = round(median - ref_deg * sign * 4095 / 360) with Python's
 * round, the reference window moved with the zero and clamped to 0..4095. */
typedef struct {
    int32_t median, spread, zero, lo, hi;
    uint8_t flags;
} calib_joint_result_t;
void calib_joint_compute(const int32_t *readings, unsigned n, double ref_deg, const joint_limit_t *reference,
                         calib_joint_result_t *out);
/* The reference angle of joint index i in a pose (CALIB_POSE_*), degrees. */
double calib_pose_deg(uint8_t pose, unsigned i);

/* IMU samples of one pose (raw counts, 8 g and 1000 dps full scale): the
 * accelerations kept for the direction check, sums for the rest. */
typedef struct {
    int16_t (*accel)[3];
    unsigned capacity, n;
    int64_t accel_sum[3], accel_sq[3], gyro_sum[3], gyro_sq[3];
} calib_imu_acc_t;
typedef struct {
    uint16_t samples;
    uint8_t state, result; /* 0 none or running, 1 good, 2 failed; CALIB_* */
    double mean_accel_g[3], mean_gyro_dps[3];
    double max_std_accel_g, max_std_gyro_dps, max_angle_deg;
} calib_imu_pose_t;
void calib_imu_reset(calib_imu_acc_t *acc, int16_t (*buffer)[3], unsigned capacity);
bool calib_imu_add(calib_imu_acc_t *acc, const int16_t accel[3], const int16_t gyro[3]);
/* capture.assess: CALIB_OK, or the first of TOO_FEW, NOT_GRAVITY, BODY_MOVED, ROTATING. */
void calib_imu_assess(const calib_imu_acc_t *acc, calib_imu_pose_t *out);
typedef struct {
    uint8_t state, result;
    double tilt_deg, gyro_diff_dps;
    double rotation[3][3], gyro_bias_dps[3];
} calib_imu_solution_t;
/* solve.py's gyro check and calibrate() from the level and nose-down means. */
void calib_imu_solve(const calib_imu_pose_t *level, const calib_imu_pose_t *nose, calib_imu_solution_t *out);
/* calibration_math.validate_rotation with its 1e-6 tolerance. */
bool calib_rotation_ok(const double r[3][3]);

/* A stored calibration, joints in joint order. */
typedef struct {
    uint16_t joints_mask;
    joint_limit_t joints[JOINT_COUNT];
    bool imu;
    uint32_t joints_date, imu_date;
    double rotation[3][3], gyro_bias_dps[3];
} calib_record_t;
/* CALIB_RECORD_BYTES, framed for model_store_calib_save. */
size_t calib_record_pack(const calib_record_t *rec, uint8_t out[CALIB_RECORD_BYTES]);
/* A framed record: CALIB_STORAGE_VERSION if it is not this version's; else
 * CALIB_STORAGE_OK, with each kind's source, joints then IMU (STORED, or
 * REJECTED and left out of *rec if its values fail the checks, COMPILED if not
 * stored). A stand bias in a record with the previous calibration format is not read. */
uint8_t calib_record_parse(const uint8_t *page, calib_record_t *rec, uint8_t source[2]);
/* The CRC-32 STATUS reports for a stored IMU calibration. */
uint32_t calib_imu_id(const double rotation[3][3], const double gyro_bias_dps[3]);

typedef struct {
    void *user;
    /* DONE, or why the servo bus is not free: the walker drives it (WALKING) or a host holds a
     * torque lease (LEASED). A capture that sees it taken ends (CALIB_TORQUE). */
    bridge_reason_t (*busy)(void *user);
    bool (*read_joints)(void *user, int32_t position[JOINT_COUNT]);
    /* The newest IMU sample if usable, and its sequence number. */
    bool (*read_imu)(void *user, int16_t accel[3], int16_t gyro[3], uint32_t *sequence);
    /* model_store_calib_save: a model_result_t. */
    int (*save)(void *user, const uint8_t *record, size_t len);
    /* The calibration in use changed (a save or reset, while limp). */
    void (*applied)(void *user);
} calib_io_t;

typedef struct {
    calib_io_t io;
    uint8_t storage, source[2]; /* joints, IMU */
    calib_record_t stored;   /* what the storage holds that passed its checks: in force */
    struct {
        uint16_t joints_mask;
        joint_limit_t joints[JOINT_COUNT];
        bool imu;
        double rotation[3][3], gyro_bias_dps[3];
    } preview;
    /* the running or last capture */
    uint8_t kind, state, result;
    uint16_t samples;
    uint32_t started_ms, next_ms, elapsed_ms, imu_sequence;
    /* reports */
    uint8_t joint_state, joint_result, joint_pose;
    uint16_t joint_mask;
    calib_joint_result_t joints[JOINT_COUNT];
    calib_imu_pose_t level, nose;
    calib_imu_solution_t solution;
    calib_imu_acc_t acc;
    union {
        int16_t joints[CALIB_JOINT_SAMPLES][JOINT_COUNT];
        int16_t accel[CALIB_IMU_MAX_SAMPLES][3];
    } buf;
} calib_t;

void calib_init(calib_t *c, const calib_io_t *io);
/* At boot, before the walker starts: model_store_calib_load's result, what it
 * found and the record. Puts the stored calibration in force. */
void calib_boot(calib_t *c, int load_result, uint8_t found, const uint8_t *page);
/* Main-loop step of a running capture. */
void calib_poll(calib_t *c, uint32_t now_ms);
/* CALIBRATE: the sub-command in request[0]. DONE and the reply, or why not: then nothing changed. The
 * sub-commands that sample, set or save need the servo bus free; host.c's needs checks that first. */
bridge_reason_t calib_command(calib_t *c, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                              size_t *out_len, uint32_t now_ms);
/* STATUS_CALIBRATION_* bits. */
uint8_t calib_status_flags(const calib_t *c);

#endif
