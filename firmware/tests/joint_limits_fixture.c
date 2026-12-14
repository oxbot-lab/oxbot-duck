/* Fixed calibration for protocol tests, independent of the robot's real table. */
#include "joint_limits.h"

const uint32_t joint_limits_date = 20261013u;

const joint_limit_t joint_limits[] = {
    {10u, -1, 2048u, 1000u, 3000u},
    {20u, 1, 2000u, 1500u, 2500u},
};

const size_t joint_limits_count = sizeof(joint_limits) / sizeof(joint_limits[0]);
