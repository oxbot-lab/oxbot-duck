#ifndef DUCK_JOINTS_H
#define DUCK_JOINTS_H
/* The duck's 15 servos, their calibration and the vendor angle conventions.
 * Same arithmetic, in double, as duck_runtime/v5io.py, so goals match the
 * Radxa runtime count for count. */
#include <stdbool.h>
#include <stdint.h>

#define JOINT_COUNT 15u
#define POLICY_JOINTS 14u
#define MOUTH_INDEX 14u
#define MOUTH_MAX_DEG 30.0

/* Servo IDs in bus order (rl_core.MOTOR_IDS). */
extern const uint8_t joint_ids[JOINT_COUNT];
/* Bus index of each policy joint (rl_core.POLICY_INDEX): legs, head, legs. */
extern const uint8_t policy_index[POLICY_JOINTS];
/* Home (standing) pose in degrees (rl_core.DEFAULT_DEG). */
extern const double default_deg[JOINT_COUNT];

typedef struct {
    int32_t zero, lo, hi; /* Raw counts; lo..hi is the allowed goal window. */
    int32_t sign;
} joint_cal_t;

/* Fills cal[] from the calibration table in use (joint_limits_active); false if a joint is missing. */
bool joints_load(joint_cal_t cal[JOINT_COUNT]);
/* Present position/speed registers are sign-magnitude (bit 15 = negative). */
int32_t joint_sign_magnitude(uint16_t raw);
double joint_raw_to_deg(const joint_cal_t *cal, int32_t raw);
double joint_speed_to_dps(const joint_cal_t *cal, int32_t speed);
int32_t joint_clamp(const joint_cal_t *cal, int32_t raw);
/* zero + int(deg / 360 * 4095 * sign), clamped to the goal window. */
int32_t joint_deg_to_raw(const joint_cal_t *cal, double deg);

/* The hip pitches (12, 22) and the head yaw (32) have no hard stop, only their wires: by hand they
 * turn more than once round (hips about 130-175 deg one way, about 390 deg the other; head yaw
 * -194..+348 deg; 2026-11-24), so a present position can leave 0..4095. While the servo keeps power it keeps counting turns and the reading is true; after
 * a power loss it starts again inside 0..4095 and may be a whole turn off. The board marks such a
 * servo with JOINT_MARK in register JOINT_MARK_ADDRESS, which the servo clears to 0 when it loses
 * power (docs/hd-1910.md, section 4.6). */
#define JOINT_MARK_ADDRESS 54u
#define JOINT_MARK 0xA5u
bool joint_turns_freely(unsigned index);
/* Of those, the head yaw (32) never stops the duck: where a hip would refuse the stand-up, the walker
 * holds it where it is for the session instead (walker.h). */
bool joint_never_stops(unsigned index);
/* The neck and head pitch (30, 31): with the duck on its back the head hangs where the hip pitches
 * come back, so they go to the stand pose before a hip pitch is brought back (walker.h). */
bool joint_moves_first(unsigned index);

#endif
