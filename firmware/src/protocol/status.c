#include "status.h"
#include "attitude.h"
#include "bridge.h"
#include "joint_limits.h"
#include <string.h>

#define DEBUG_OBS 55u /* 发出去的观测项数；其余是补的零 */

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { for (unsigned i = 0; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); } }
static void putf(uint8_t *p, float v) { uint32_t u; memcpy(&u, &v, 4u); put32(p, u); }
static int16_t sat16(int32_t v) { return (int16_t)(v < -32768 ? -32768 : v > 32767 ? 32767 : v); }

/* STATUS_* 的 bit 0..5（status.h）；谁在用舵机总线是偏移 4 那个字节，不是标志位。 */
static uint8_t flags(const walker_t *walker, const status_board_t *board)
{
    const walker_telemetry_t *t = &walker->t;
    /* 遥控器连着：1 秒内收到过，和停止原因 3 同一个标准。收到过、但已经断了的遥控器不算，它最后的
     * CH5 也不报。 */
    const bool rc = walker_rc_connected(walker);
    return (uint8_t)((walker_can_start(walker) ? STATUS_READY : 0u) | (rc ? STATUS_RC_VALID : 0u) |
                     (rc && walker_switch_on(t->channels_us) ? STATUS_SWITCH_ON : 0u) |
                     (t->imu_valid ? STATUS_IMU_VALID : 0u) |
                     (board->calibration & (STATUS_CALIBRATION_STORED | STATUS_CALIBRATION_PROBLEM)));
}

/* STATUS：机器鸭现在在做什么（docs/protocol.md 的 STATUS）。 */
size_t status_pack(const walker_t *walker, const status_board_t *board, uint8_t *out, size_t capacity)
{
    if (capacity < BRIDGE_STATUS_SIZE) { return BRIDGE_STATUS_SIZE; }
    const walker_telemetry_t *t = &walker->t;
    memset(out, 0, BRIDGE_STATUS_SIZE);
    out[0] = BRIDGE_STATUS_VERSION;
    out[1] = (uint8_t)walker->state;
    out[2] = (uint8_t)walker->last_stop;
    out[3] = flags(walker, board);
    out[4] = board->bus_user;
    /* 在做哪个位置的动作；不在做是 0。 */
    out[5] = walker_holds_model(walker) ? walker->slot : 0u;
    /* 每个位置的模型状态半个字节，位置 2k 在低 4 位。 */
    for (unsigned slot = 0; slot < BRIDGE_STATUS_MODELS; ++slot) {
        out[6 + slot / 2u] |= (uint8_t)((board->model_status[slot] & 0x0fu) << (4u * (slot % 2u)));
    }
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { put16(out + 14 + 2 * i, (uint16_t)sat16(t->position[i])); }
    put32(out + 44, board->now_ms);
    put32(out + 48, t->rc_valid ? t->rc_age_ms : UINT32_MAX);
    put32(out + 52, t->lost_replies);
    put32(out + 56, t->write_errors);
    for (unsigned k = 0; k < 3u; ++k) {
        putf(out + 60 + 4 * k, t->cmd[k]);
        putf(out + 76 + 4 * k, t->grav[k]);
        putf(out + 88 + 4 * k, t->gyro_rad[k]);
    }
    putf(out + 72, t->mouth_deg);
    /* 电池电压：欠压保护看的就是这个数（近 8 个采样的平均）；没有读数是 0xFFFF。 */
    put16(out + 100, walker->board_voltage_mv);
    return BRIDGE_STATUS_SIZE;
}
_Static_assert(6u + (BRIDGE_STATUS_MODELS + 1u) / 2u == 14u && 14u + 2u * JOINT_COUNT == 44u && BRIDGE_STATUS_SIZE == 102u,
               "STATUS layout");

/* DEBUG：完整的一拍控制和开机自检（docs/protocol.md 的 DEBUG）。 */
size_t debug_pack(const walker_t *walker, const status_board_t *board, uint8_t *out, size_t capacity)
{
    if (capacity < BRIDGE_DEBUG_SIZE) { return BRIDGE_DEBUG_SIZE; }
    const walker_telemetry_t *t = &walker->t;
    memset(out, 0, BRIDGE_DEBUG_SIZE);
    out[0] = BRIDGE_DEBUG_VERSION;
    out[1] = (uint8_t)walker->state;
    out[2] = (uint8_t)walker->last_stop;
    out[3] = flags(walker, board);
    put32(out + 4, board->now_ms);
    put32(out + 8, t->steps);
    put32(out + 12, t->policy_steps);
    put32(out + 16, t->lost_replies);
    put32(out + 20, t->write_errors);
    put32(out + 24, t->rc_valid ? t->rc_age_ms : UINT32_MAX);
    put32(out + 28, t->policy_cycles);
    put32(out + 32, t->policy_cycles_max);
    putf(out + 36, board->selftest_error);
    put32(out + 40, board->selftest_cycles);
    const policy_model_t *walk = walker->model[WALKER_WALK_SLOT];
    put32(out + 44, walk != NULL ? walk->onnx_sha_prefix : 0u); /* 无：没有走路模型 */
    put32(out + 48, attitude_imu_id());
    put32(out + 52, joint_limits_active().date);
    put16(out + 56, board->eopb0);
    put16(out + 58, board->cpu_mhz);
    for (unsigned k = 0; k < 3u; ++k) {
        putf(out + 60 + 4 * k, t->cmd[k]);
        putf(out + 76 + 4 * k, t->grav[k]);
        putf(out + 88 + 4 * k, t->gyro_rad[k]);
        put16(out + 160 + 2 * k, (uint16_t)t->accel[k]);
        put16(out + 166 + 2 * k, (uint16_t)t->gyro[k]);
    }
    putf(out + 72, t->mouth_deg);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        put16(out + 100 + 2 * i, (uint16_t)sat16(t->position[i]));
        put16(out + 130 + 2 * i, (uint16_t)sat16(t->speed[i]));
        put16(out + 172 + 2 * i, t->goals[i]);
    }
    out[202] = walk != NULL ? walk->weights : 0u;
    out[203] = board->eopb0_result;
    /* obs[55..60] 是补位，一直是零，不发。 */
    for (unsigned i = 0; i < DEBUG_OBS; ++i) { putf(out + 204 + 4 * i, t->obs[i]); }
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) { putf(out + 424 + 4 * j, t->action[j]); }
    /* 动作的计数在 MODELS 里。 */
    return BRIDGE_DEBUG_SIZE;
}
_Static_assert(204u + 4u * DEBUG_OBS == 424u && 424u + 4u * POLICY_ACTIONS == BRIDGE_DEBUG_SIZE && BRIDGE_DEBUG_SIZE == 480u,
               "DEBUG layout");
