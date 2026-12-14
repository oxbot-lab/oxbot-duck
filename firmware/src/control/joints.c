#include "joints.h"
#include "joint_limits.h"

/* microduck 官方的编号：左腿 20-24，右腿 10-14。 */
const uint8_t joint_ids[JOINT_COUNT] = {
    20, 21, 22, 23, 24,
    10, 11, 12, 13, 14,
    30, 31, 32, 33, 34,
};

const uint8_t policy_index[POLICY_JOINTS] = {
    0, 1, 2, 3, 4,
    10, 11, 12, 13,
    5, 6, 7, 8, 9,
};

/* All policies use the same STAND reference pose for observations and actions. */
#define STAND_HIP_RAD 0.4886921905584123
#define STAND_KNEE_RAD 0.0049
#define STAND_ANKLE_RAD 0.4837921905584123
#define R2D 57.29577951308232
const double default_deg[JOINT_COUNT] = {
    0.0, -5.0, -STAND_HIP_RAD * R2D, -STAND_KNEE_RAD * R2D, STAND_ANKLE_RAD * R2D,
    0.0, 5.0, STAND_HIP_RAD * R2D, STAND_KNEE_RAD * R2D, -STAND_ANKLE_RAD * R2D,
    20.0, 20.0, 0.0, 0.0, 0.0,
};

static joint_limit_t stored_limits[JOINT_LIMITS_MAX];
static size_t stored_count;
static uint32_t stored_date;
static bool use_stored;

joint_table_t joint_limits_active(void)
{
    if (use_stored) { return (joint_table_t){stored_limits, stored_count, stored_date}; }
    return (joint_table_t){joint_limits, joint_limits_count, joint_limits_date};
}

void joint_limits_use(const joint_limit_t *limits, size_t count, uint32_t date)
{
    use_stored = limits != NULL;
    stored_count = count < JOINT_LIMITS_MAX ? count : JOINT_LIMITS_MAX;
    for (size_t k = 0; use_stored && k < stored_count; ++k) { stored_limits[k] = limits[k]; }
    stored_date = date;
}

bool joints_load(joint_cal_t cal[JOINT_COUNT])
{
    const joint_table_t table = joint_limits_active();
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const joint_limit_t *found = NULL;
        for (size_t k = 0; k < table.count; ++k) {
            if (table.limits[k].id == joint_ids[i]) { found = &table.limits[k]; }
        }
        if (found == NULL) { return false; }
        cal[i] = (joint_cal_t){found->zero_raw, found->min_raw, found->max_raw, found->sign};
    }
    return true;
}

int32_t joint_sign_magnitude(uint16_t raw)
{
    return (raw & 0x8000u) ? -(int32_t)(raw & 0x7fffu) : (int32_t)raw;
}

double joint_raw_to_deg(const joint_cal_t *cal, int32_t raw)
{
    return (double)(cal->sign * (raw - cal->zero)) * 360.0 / 4095.0;
}

double joint_speed_to_dps(const joint_cal_t *cal, int32_t speed)
{
    return (double)(cal->sign * speed) * 50.0 * 360.0 / 4096.0;
}

int32_t joint_clamp(const joint_cal_t *cal, int32_t raw)
{
    return raw < cal->lo ? cal->lo : raw > cal->hi ? cal->hi : raw;
}

bool joint_turns_freely(unsigned index)
{
    return index < JOINT_COUNT &&
           (joint_ids[index] == 12u || joint_ids[index] == 22u || joint_ids[index] == 32u);
}

bool joint_never_stops(unsigned index)
{
    return index < JOINT_COUNT && joint_ids[index] == 32u;
}

bool joint_moves_first(unsigned index)
{
    return index < JOINT_COUNT && (joint_ids[index] == 30u || joint_ids[index] == 31u);
}

int32_t joint_deg_to_raw(const joint_cal_t *cal, double deg)
{
    /* C 的 double 转 int 向零截断，和 Python 的 int() 一样。 */
    return joint_clamp(cal, cal->zero + (int32_t)(deg / 360.0 * 4095.0 * (double)cal->sign));
}
