#ifndef DUCK_JOINT_LIMITS_H
#define DUCK_JOINT_LIMITS_H

#include <stddef.h>
#include <stdint.h>

#define JOINT_LIMITS_MAX 32u

/* One calibrated joint. Angle in degrees = sign * (raw - zero_raw) * 360 / 4095.
 * Goal-position writes to this ID must stay within [min_raw, max_raw]. */
typedef struct {
    uint8_t id;
    int8_t sign;
    uint16_t zero_raw;
    uint16_t min_raw;
    uint16_t max_raw;
} joint_limit_t;

/* Defined by the generated src/joint_limits.c: the compiled calibration. */
extern const uint32_t joint_limits_date; /* YYYYMMDD */
extern const joint_limit_t joint_limits[];
extern const size_t joint_limits_count;

/* The table in use: the compiled one, unless joint_limits_use put a
 * stored calibration in its place. Defined in src/control/joints.c. */
typedef struct {
    const joint_limit_t *limits;
    size_t count;
    uint32_t date;
} joint_table_t;
joint_table_t joint_limits_active(void);
/* Copies count (at most JOINT_LIMITS_MAX) entries; NULL goes back to the compiled table. */
void joint_limits_use(const joint_limit_t *limits, size_t count, uint32_t date);

#endif
