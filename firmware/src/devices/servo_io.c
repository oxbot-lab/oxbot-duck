#include "servo_io.h"
#include "board.h"
#include "usb_link.h"

#define BROADCAST 254u
#define READ 2u
#define WRITE 3u
#define SYNC_READ 0x82u
#define SYNC_WRITE 0x83u
#define ADDR_TORQUE 40u
#define ADDR_GOAL 42u
#define ADDR_PRESENT 56u
#define ADDR_KP 50u
#define ADDR_KD 51u
/* 上力时写给腿和头的增益：KP 5 / KD 10，就是舵机里保存的值（XGO 的舵机页面和
 * 运行时都保留它们）；厂家的走路状态机写的是 6 / 20。 */
#define KP_RUN 5u
#define KD_RUN 10u
#define KP_MOUTH 10u
#define READ_TIMEOUT_MS 20u

static uint32_t constant_epoch(void) { return 0u; }
/* 走路状态机自己的会话：USB 复位不会取消它，等回复期间 USB 照常处理。 */
static board_link_t link = {constant_epoch, usb_link_poll, BRIDGE_DIAG_USB_SESSION_CHANGED, 0u};

uint32_t servo_packet(uint8_t *out, uint8_t id, uint8_t instruction, const uint8_t *params, uint32_t count)
{
    out[0] = 0xffu; out[1] = 0xffu;
    out[2] = id; out[3] = (uint8_t)(count + 2u); out[4] = instruction;
    uint8_t sum = (uint8_t)(id + out[3] + instruction);
    for (uint32_t i = 0; i < count; ++i) { out[5u + i] = params[i]; sum = (uint8_t)(sum + params[i]); }
    out[5u + count] = (uint8_t)~sum;
    return count + 6u;
}

static bool send(const uint8_t *packet, uint32_t len)
{
    size_t got;
    uint8_t none[1];
    return board_exchange(&link, packet, len, none, 0u, &got, READ_TIMEOUT_MS, false) == BRIDGE_DONE;
}

static bool broadcast(uint8_t address, uint8_t value)
{
    uint8_t packet[8];
    const uint8_t params[2] = {address, value};
    return send(packet, servo_packet(packet, BROADCAST, WRITE, params, 2u));
}

bool servo_read_joints(int32_t position[JOINT_COUNT], int32_t speed[JOINT_COUNT])
{
    uint8_t params[2u + JOINT_COUNT], packet[6u + sizeof(params)], reply[JOINT_COUNT * 10u];
    params[0] = ADDR_PRESENT; params[1] = 4u;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { params[2u + i] = joint_ids[i]; }
    size_t len = 0u;
    if (board_exchange(&link, packet, servo_packet(packet, BROADCAST, SYNC_READ, params, sizeof(params)),
                       reply, sizeof(reply), &len, READ_TIMEOUT_MS, true) != BRIDGE_DONE) {
        return false;
    }
    bool seen[JOINT_COUNT] = {false};
    size_t offset = 0u;
    unsigned count = 0u;
    while (offset < len) {
        const uint8_t *p = reply + offset;
        /* 带 4 个数据字节的状态包：FF FF id 6 状态 数据[4] 校验。 */
        if (len - offset < 10u || p[0] != 0xffu || p[1] != 0xffu || p[3] != 6u) { return false; }
        uint8_t sum = 0u;
        for (unsigned k = 2u; k < 10u; ++k) { sum = (uint8_t)(sum + p[k]); }
        if (sum != 0xffu || (p[4] & 0x80u)) { return false; }
        unsigned i = 0u;
        while (i < JOINT_COUNT && joint_ids[i] != p[2]) { ++i; }
        if (i == JOINT_COUNT || seen[i]) { return false; }
        seen[i] = true;
        ++count;
        position[i] = joint_sign_magnitude((uint16_t)(p[5] | p[6] << 8));
        speed[i] = joint_sign_magnitude((uint16_t)(p[7] | p[8] << 8));
        offset += 10u;
    }
    return count == JOINT_COUNT;
}

_Static_assert(SERVO_INFO_SIZE == 2u + BRIDGE_SERVO_INFO_ENTRY_SIZE * JOINT_COUNT &&
               JOINT_COUNT <= BRIDGE_SERVO_INFO_MAX_SERVOS, "SERVO_INFO reply size mismatch");

/* 一个舵机的记录：ID、结果、寄存器（没读到就是 0）。 */
static void read_info(uint8_t *entry)
{
    uint8_t packet[8], reply[2u * (6u + BRIDGE_SERVO_INFO_REGISTERS)];
    const uint8_t params[2] = {BRIDGE_SERVO_INFO_ADDRESS, BRIDGE_SERVO_INFO_REGISTERS};
    const uint8_t id = entry[0];
    size_t len = 0u;
    const bridge_reason_t s = board_exchange(&link, packet, servo_packet(packet, id, READ, params, 2u), reply,
                                             sizeof(reply), &len, SERVO_INFO_TIMEOUT_MS, true);
    if (s == BRIDGE_WHY_SERVO_SILENT) { entry[1] = SERVO_INFO_NO_REPLY; return; }
    if (s != BRIDGE_DONE) {
        entry[1] = s == BRIDGE_WHY_SERVO_REPLY ? SERVO_INFO_BAD_REPLY : SERVO_INFO_BUS_ERROR;
        return;
    }
    /* 状态包：FF FF id 长度 错误字节 数据[15] 校验。寄存器 65 里有舵机自己的状态，
     * 所以错误字节不保留。 */
    uint8_t sum = 0u;
    for (size_t k = 2u; k < len; ++k) { sum = (uint8_t)(sum + reply[k]); }
    if (len != 6u + BRIDGE_SERVO_INFO_REGISTERS || reply[0] != 0xffu || reply[1] != 0xffu || reply[2] != id ||
        reply[3] != 2u + BRIDGE_SERVO_INFO_REGISTERS || sum != 0xffu) {
        entry[1] = SERVO_INFO_BAD_REPLY;
        return;
    }
    entry[1] = SERVO_INFO_READ;
    for (unsigned k = 0; k < BRIDGE_SERVO_INFO_REGISTERS; ++k) { entry[2u + k] = reply[5u + k]; }
}

size_t servo_read_info(uint8_t out[SERVO_INFO_SIZE])
{
    out[0] = BRIDGE_SERVO_INFO_VERSION;
    out[1] = JOINT_COUNT;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        uint8_t *entry = out + 2u + BRIDGE_SERVO_INFO_ENTRY_SIZE * i;
        for (unsigned k = 0; k < BRIDGE_SERVO_INFO_ENTRY_SIZE; ++k) { entry[k] = 0u; }
        entry[0] = joint_ids[i];
        read_info(entry);
    }
    return SERVO_INFO_SIZE;
}

/* 目标，然后是时间 0 和速度（地址 46：在 HD-1910 上 0 是不限速）。 */
static bool write_goals(const uint16_t goals[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{
    uint8_t params[2u + 7u * JOINT_COUNT], packet[6u + sizeof(params)];
    params[0] = ADDR_GOAL; params[1] = 6u;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        uint8_t *e = params + 2u + 7u * i;
        const uint16_t v = speed != NULL ? speed[i] : 0u;
        e[0] = joint_ids[i]; e[1] = (uint8_t)goals[i]; e[2] = (uint8_t)(goals[i] >> 8);
        e[3] = e[4] = 0u; e[5] = (uint8_t)v; e[6] = (uint8_t)(v >> 8);
    }
    return send(packet, servo_packet(packet, BROADCAST, SYNC_WRITE, params, sizeof(params)));
}

bool servo_write_goals(const uint16_t goals[JOINT_COUNT]) { return write_goals(goals, NULL); }
bool servo_write_goals_speed(const uint16_t goals[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ return write_goals(goals, speed); }

/* 单播 READ 或 WRITE 时一个舵机回的状态包：FF FF id 2+n 错误字节 数据[n] 校验。 */
static bool exchange_one(uint8_t id, uint8_t instruction, const uint8_t *params, uint32_t count,
                         uint8_t *data, size_t n)
{
    uint8_t packet[10], reply[8];
    size_t len = 0u;
    if (board_exchange(&link, packet, servo_packet(packet, id, instruction, params, count), reply,
                       sizeof(reply), &len, READ_TIMEOUT_MS, true) != BRIDGE_DONE) {
        return false;
    }
    uint8_t sum = 0u;
    for (size_t k = 2u; k < len; ++k) { sum = (uint8_t)(sum + reply[k]); }
    if (len != 6u + n || reply[0] != 0xffu || reply[1] != 0xffu || reply[2] != id || reply[3] != 2u + n ||
        sum != 0xffu) {
        return false;
    }
    for (size_t k = 0; k < n; ++k) { data[k] = reply[5u + k]; }
    return true;
}

bool servo_read_byte(uint8_t id, uint8_t address, uint8_t *value)
{
    const uint8_t params[2] = {address, 1u};
    return exchange_one(id, READ, params, 2u, value, 1u);
}

bool servo_write_byte(uint8_t id, uint8_t address, uint8_t value)
{
    const uint8_t params[2] = {address, value};
    return exchange_one(id, WRITE, params, 2u, NULL, 0u);
}

bool servo_arm(const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{
    if (!broadcast(ADDR_KP, KP_RUN) || !broadcast(ADDR_KD, KD_RUN)) { return false; }
    /* 嘴的舵机会回复发给它的单播写。等这个状态包到（或者等到超时），免得它和下一条广播撞上；
     * 回来的内容不看，和 Radxa 上的运行时一样（它从来不读）。 */
    uint8_t packet[8], reply[16];
    const uint8_t params[2] = {ADDR_KP, KP_MOUTH};
    size_t len = 0u;
    (void)board_exchange(&link, packet, servo_packet(packet, joint_ids[MOUTH_INDEX], WRITE, params, 2u),
                         reply, sizeof(reply), &len, 5u, true);
    return write_goals(hold, speed) && broadcast(ADDR_TORQUE, 1u);
}

void servo_disarm(void)
{
    (void)board_torque_off(NULL);
}
