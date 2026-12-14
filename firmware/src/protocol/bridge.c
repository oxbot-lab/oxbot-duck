#include "bridge.h"
#include "build_info.h"
#include "joint_limits.h"

#include <string.h>

#define SERVO_BROADCAST 254u
#define SERVO_PING 1u
#define SERVO_READ 2u
#define SERVO_WRITE 3u
#define SERVO_SYNC_READ 0x82u
#define SERVO_SYNC_WRITE 0x83u

typedef struct {
    uint8_t ids[253];
    size_t count;
    uint8_t data_len;
    bool mutating;
    bool safe_torque_off;
    bool broadcast_write;
} request_info_t;

static uint16_t get_u16(const uint8_t *p)
{
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static void put_u16(uint8_t *p, uint16_t value)
{
    p[0] = (uint8_t)value;
    p[1] = (uint8_t)(value >> 8);
}

uint16_t bridge_crc16(const uint8_t *bytes, size_t len)
{
    uint16_t crc = 0xffffu;
    for (size_t i = 0; i < len; ++i) {
        crc ^= (uint16_t)((uint16_t)bytes[i] << 8);
        for (unsigned bit = 0; bit < 8; ++bit) {
            crc = (uint16_t)((crc & 0x8000u) != 0u
                                ? ((uint32_t)crc << 1) ^ 0x1021u
                                : (uint32_t)crc << 1);
        }
    }
    return crc;
}

static void try_stop(bridge_t *bridge)
{
    if (bridge->callbacks.torque_off != NULL) {
        ++bridge->stop_attempts;
        (void)bridge->callbacks.torque_off(bridge->callbacks.user);
    }
}

static void disarm_if_armed(bridge_t *bridge)
{
    if (bridge->armed) {
        bridge->armed = false;
        bridge->lease_started_ms = 0u;
        try_stop(bridge);
    }
}

void bridge_init(bridge_t *bridge, const bridge_config_t *config,
                 const bridge_callbacks_t *callbacks)
{
    memset(bridge, 0, sizeof(*bridge));
    if (config != NULL) {
        bridge->config = *config;
    }
    if (callbacks != NULL) {
        bridge->callbacks = *callbacks;
    }
}

void bridge_tick(bridge_t *bridge, uint32_t now_ms)
{
    if (bridge->input_len != 0u &&
        (uint32_t)(now_ms - bridge->input_updated_ms) >= BRIDGE_FRAME_IDLE_TIMEOUT_MS) {
        bridge->input_len = 0u;
        ++bridge->frames_rejected;
    }
    if (bridge->armed &&
        (uint32_t)(now_ms - bridge->lease_started_ms) >= BRIDGE_ARM_LEASE_MS) {
        disarm_if_armed(bridge);
    }
}

void bridge_transport_reset(bridge_t *bridge, uint32_t now_ms)
{
    (void)now_ms;
    bridge->input_len = 0u;
    disarm_if_armed(bridge);
}

bridge_status_t bridge_status_of(bridge_reason_t why)
{
    return why == BRIDGE_DONE ? BRIDGE_OK
           : why < BRIDGE_WHY_ABSENT ? BRIDGE_BAD_FRAME
           : why < BRIDGE_WHY_MALFORMED ? BRIDGE_NO_COMMAND
           : why < BRIDGE_WHY_WALKING ? BRIDGE_BAD_REQUEST
           : why < BRIDGE_WHY_INTERNAL ? BRIDGE_NOT_NOW : BRIDGE_FAILED;
}

/* 回复：0 加数据，或者失败的类别加原因。失败的这两个字节后面只有 EXCHANGE 带数据：
 * 失败之前舵机发来的字节，截到还放得下的长度。 */
static void respond(bridge_t *bridge, uint8_t opcode, uint16_t sequence,
                    bridge_reason_t why, const uint8_t *data, size_t len)
{
    if (why == BRIDGE_DONE && len > BRIDGE_MAX_SERVO_REPLY) {
        why = BRIDGE_WHY_INTERNAL;
        len = 0u;
    }
    const size_t head = why == BRIDGE_DONE ? 1u : 2u;
    if (len > BRIDGE_MAX_PAYLOAD - head) {
        len = BRIDGE_MAX_PAYLOAD - head;
    }
    uint8_t *frame = bridge->output;
    frame[0] = BRIDGE_MAGIC0;
    frame[1] = BRIDGE_MAGIC1;
    frame[2] = BRIDGE_PROTOCOL_VERSION;
    frame[3] = (uint8_t)(opcode | 0x80u);
    put_u16(frame + 4, sequence);
    put_u16(frame + 6, (uint16_t)(head + len));
    frame[8] = (uint8_t)bridge_status_of(why);
    frame[9] = (uint8_t)why; /* 成功时有数据的话，数据盖在它上面 */
    if (len > 0u) {
        memcpy(frame + 8u + head, data, len);
    }
    put_u16(frame + 8u + head + len, bridge_crc16(frame, 8u + head + len));
    if (bridge->callbacks.emit == NULL ||
        !bridge->callbacks.emit(bridge->callbacks.user, frame, head + len + 10u)) {
        ++bridge->emit_failures;
        /* 回复发不出去，这次控制会话就结束；不能让租约还留着。 */
        disarm_if_armed(bridge);
    }
}

static bool packet_checksum_ok(const uint8_t *packet, size_t len)
{
    uint8_t sum = 0u;
    for (size_t i = 2; i < len; ++i) {
        sum = (uint8_t)(sum + packet[i]);
    }
    return sum == 0xffu;
}

static bool append_id(request_info_t *info, uint8_t id)
{
    if (id >= SERVO_BROADCAST || info->count >= sizeof(info->ids)) {
        return false;
    }
    for (size_t i = 0; i < info->count; ++i) {
        if (info->ids[i] == id) {
            return false;
        }
    }
    info->ids[info->count++] = id;
    return true;
}

static const joint_limit_t *find_joint_limit(uint8_t id)
{
    const joint_table_t table = joint_limits_active();
    for (size_t i = 0; i < table.count; ++i) {
        if (table.limits[i].id == id) {
            return &table.limits[i];
        }
    }
    return NULL;
}

static bool allowed_goal(uint8_t id, uint16_t goal)
{
    if (id == SERVO_BROADCAST) {
        return false; /* 同一个原始目标位置不可能对每个标定过的关节都合适。 */
    }
    const joint_limit_t *limit = find_joint_limit(id);
    return limit != NULL ? goal >= limit->min_raw && goal <= limit->max_raw : goal <= 4095u;
}

static bool allowed_write(uint8_t id, uint8_t address, const uint8_t *value, size_t len,
                          bool unicast, bool *torque_off)
{
    *torque_off = false;
    switch (address) {
    case 5: /* 掉电保存的 ID：绝不给广播的一组舵机改 ID。 */
        return unicast && len == 1u && value[0] >= 1u && value[0] <= 253u;
    case 21: /* 保存的 KP/KD，要正好成对一起写。 */
        return len == 2u;
    case 31: /* HD1910M 的位置偏移：当前位置 = (原始值 - 偏移) mod 4096。 */
        return unicast && len == 2u && get_u16(value) <= 4095u;
    case 40:
        if (len != 1u || value[0] > 1u) {
            return false;
        }
        *torque_off = value[0] == 0u;
        return true;
    case 42: /* 只写位置，要在标定窗口里。不带原始的速度、时间字段。 */
        return len == 6u && allowed_goal(id, get_u16(value)) &&
               value[2] == 0u && value[3] == 0u && value[4] == 0u && value[5] == 0u;
    case 50:
    case 51:
        return len == 1u;
    case 55:
        return len == 1u && value[0] <= 1u;
    default:
        return false;
    }
}

/* DONE，或者这个舵机包为什么不能发：格式、指令、ID 不对，或者回复一帧放不下，是 MALFORMED（上位机
 * 的错）；写的清单里没有的写，是 VALUE。 */
static bridge_reason_t validate_request(const uint8_t *packet, size_t len,
                                        request_info_t *info)
{
    memset(info, 0, sizeof(*info));
    if (len < 6u || packet[0] != 0xffu || packet[1] != 0xffu ||
        packet[2] == 0xffu || packet[3] < 2u ||
        (size_t)packet[3] + 4u != len || !packet_checksum_ok(packet, len)) {
        return BRIDGE_WHY_MALFORMED;
    }
    const uint8_t id = packet[2];
    const uint8_t instruction = packet[4];
    const uint8_t *params = packet + 5;
    const size_t params_len = len - 6u;
    switch (instruction) {
    case SERVO_PING:
        if (id == SERVO_BROADCAST || params_len != 0u) {
            return BRIDGE_WHY_MALFORMED;
        }
        (void)append_id(info, id);
        return BRIDGE_DONE;
    case SERVO_READ:
        if (id == SERVO_BROADCAST || params_len != 2u || params[1] == 0u ||
            params[1] > 253u || (unsigned)params[0] + params[1] > 256u) {
            return BRIDGE_WHY_MALFORMED;
        }
        (void)append_id(info, id);
        info->data_len = params[1];
        return BRIDGE_DONE;
    case SERVO_SYNC_READ:
        if (id != SERVO_BROADCAST || params_len < 3u || params[1] == 0u ||
            params[1] > 253u || (unsigned)params[0] + params[1] > 256u) {
            return BRIDGE_WHY_MALFORMED;
        }
        info->data_len = params[1];
        for (size_t i = 2; i < params_len; ++i) {
            if (!append_id(info, params[i])) {
                return BRIDGE_WHY_MALFORMED;
            }
        }
        if (info->count * ((size_t)info->data_len + 6u) > BRIDGE_MAX_SERVO_REPLY) {
            return BRIDGE_WHY_MALFORMED;
        }
        return BRIDGE_DONE;
    case SERVO_WRITE:
        if (params_len < 2u) {
            return BRIDGE_WHY_MALFORMED;
        }
        if (!allowed_write(id, params[0], params + 1, params_len - 1u,
                           id != SERVO_BROADCAST, &info->safe_torque_off)) {
            return BRIDGE_WHY_VALUE;
        }
        info->mutating = true;
        info->broadcast_write = id == SERVO_BROADCAST;
        if (!info->broadcast_write) {
            (void)append_id(info, id);
        }
        return BRIDGE_DONE;
    case SERVO_SYNC_WRITE: {
        if (id != SERVO_BROADCAST || params_len < 4u || params[1] == 0u) {
            return BRIDGE_WHY_MALFORMED;
        }
        const size_t stride = (size_t)params[1] + 1u;
        if ((params_len - 2u) % stride != 0u) {
            return BRIDGE_WHY_MALFORMED;
        }
        info->mutating = true;
        info->broadcast_write = true;
        info->safe_torque_off = true;
        for (size_t i = 2; i < params_len; i += stride) {
            bool off = false;
            if (!append_id(info, params[i])) {
                return BRIDGE_WHY_MALFORMED;
            }
            if (!allowed_write(params[i], params[0], params + i + 1u, params[1], false, &off)) {
                return BRIDGE_WHY_VALUE;
            }
            info->safe_torque_off = info->safe_torque_off && off;
        }
        return BRIDGE_DONE;
    }
    default:
        return BRIDGE_WHY_MALFORMED;
    }
}

static bool valid_replies(const uint8_t *reply, size_t len, const uint8_t *request,
                          size_t request_len, const request_info_t *info)
{
    bool seen[253] = {false};
    size_t count = 0u;
    size_t offset = 0u;
    if (info->broadcast_write || info->count == 0u) {
        return len == 0u;
    }
    while (offset < len) {
        const uint8_t *packet = reply + offset;
        if (len - offset < 6u || packet[0] != 0xffu || packet[1] != 0xffu ||
            packet[2] >= SERVO_BROADCAST || packet[3] < 2u) {
            return false;
        }
        const size_t packet_len = (size_t)packet[3] + 4u;
        if (packet_len > len - offset || !packet_checksum_ok(packet, packet_len) ||
            (packet_len == request_len && memcmp(packet, request, packet_len) == 0)) {
            return false;
        }
        /* 舵机回错误时可以不带数据。它的错误字节原样留在原始数据里。
         * 保留的最高位不是定义过的状态错误标志。 */
        if ((packet[4] & 0x80u) != 0u ||
            (packet_len - 6u != info->data_len &&
             !(packet[4] != 0u && packet_len == 6u))) {
            return false;
        }
        size_t match = 0u;
        while (match < info->count && info->ids[match] != packet[2]) {
            ++match;
        }
        if (match == info->count || seen[match]) {
            return false;
        }
        seen[match] = true;
        ++count;
        offset += packet_len;
    }
    return count == info->count;
}

static void exchange(bridge_t *bridge, uint8_t opcode, uint16_t sequence,
                     const uint8_t *payload, size_t len, uint32_t now_ms)
{
    if (len < 9u) {
        respond(bridge, opcode, sequence, BRIDGE_WHY_MALFORMED, NULL, 0u);
        return;
    }
    if ((payload[0] & 0xfeu) != 0u || get_u16(payload + 1) == 0u || get_u16(payload + 1) > 50u) {
        respond(bridge, opcode, sequence, BRIDGE_WHY_VALUE, NULL, 0u);
        return;
    }
    const bool expect_reply = (payload[0] & 1u) != 0u;
    const uint8_t *packet = payload + 3;
    const size_t packet_len = len - 3u;
    request_info_t info;
    bridge_reason_t why = validate_request(packet, packet_len, &info);
    if (why != BRIDGE_DONE) {
        respond(bridge, opcode, sequence, why, NULL, 0u);
        return;
    }
    if (info.broadcast_write && expect_reply) {
        respond(bridge, opcode, sequence, BRIDGE_WHY_VALUE, NULL, 0u);
        return;
    }
    if (info.mutating && !info.safe_torque_off && !bridge->armed) {
        respond(bridge, opcode, sequence, BRIDGE_WHY_NOT_ARMED, NULL, 0u);
        return;
    }
    if (bridge->callbacks.bus_exchange == NULL) {
        disarm_if_armed(bridge);
        respond(bridge, opcode, sequence, BRIDGE_WHY_INTERNAL, NULL, 0u);
        return;
    }
    size_t reply_len = 0u;
    ++bridge->bus_transactions;
    why = bridge->callbacks.bus_exchange(bridge->callbacks.user, packet, packet_len,
                                         bridge->reply, sizeof(bridge->reply),
                                         &reply_len, get_u16(payload + 1), expect_reply);
    if (reply_len > sizeof(bridge->reply)) {
        why = BRIDGE_WHY_SERVO_REPLY;
        reply_len = 0u;
    } else if (why == BRIDGE_DONE) {
        if (expect_reply && reply_len == 0u) {
            why = BRIDGE_WHY_SERVO_SILENT;
        } else if ((expect_reply || reply_len != 0u) &&
                   !valid_replies(bridge->reply, reply_len, packet, packet_len, &info)) {
            why = BRIDGE_WHY_SERVO_REPLY;
        }
    } else if (why != BRIDGE_WHY_SERVO_SILENT && why != BRIDGE_WHY_SERVO_BUS && why != BRIDGE_WHY_SERVO_REPLY &&
               why != BRIDGE_WHY_LINK_RESET) {
        why = BRIDGE_WHY_SERVO_BUS;
    }
    if (why != BRIDGE_DONE) {
        disarm_if_armed(bridge);
    } else if (info.mutating && bridge->armed) {
        bridge->lease_started_ms = now_ms;
    }
    /* 失败的回复也带着已经收到的字节。 */
    respond(bridge, opcode, sequence, why, bridge->reply, reply_len);
}

/* 每条命令（docs/protocol.md 第 4 节）：版本（INFO 命令表里那一格），请求固定多长（ANY：命令自己查），
 * 最长的回复（exact：一定是这么长）。core 的几条核心自己做，别的交给 handlers 里它的处理函数。加一条
 * 命令就是这里一行。 */
#define ANY 0xffffu
typedef struct {
    uint8_t version;
    bool core;
    uint16_t request;
    uint16_t reply;
    bool exact;
} spec_t;
static const spec_t spec[BRIDGE_COMMAND_COUNT] = {
    /* 读 */
    [BRIDGE_OP_INFO] = {.version = BRIDGE_INFO_VERSION, .core = true, .request = 0u},
    [BRIDGE_OP_STATUS] = {.version = BRIDGE_STATUS_VERSION, .request = 0u, .reply = BRIDGE_STATUS_SIZE, .exact = true},
    [BRIDGE_OP_DEBUG] = {.version = BRIDGE_DEBUG_VERSION, .request = 0u, .reply = BRIDGE_DEBUG_SIZE, .exact = true},
    [BRIDGE_OP_BUILD_INFO] = {.version = BRIDGE_BUILD_INFO_VERSION, .core = true, .request = ANY},
    [BRIDGE_OP_IMU] = {.version = BRIDGE_IMU_VERSION, .request = 0u, .reply = BRIDGE_IMU_SIZE, .exact = true},
    [BRIDGE_OP_RC] = {.version = BRIDGE_RC_VERSION, .request = 0u, .reply = BRIDGE_RC_SIZE, .exact = true},
    [BRIDGE_OP_SERVO_INFO] = {.version = BRIDGE_SERVO_INFO_VERSION, .request = 0u, .reply = BRIDGE_SERVO_INFO_MAX_SIZE},
    [BRIDGE_OP_BUS_DIAGNOSTICS] = {.version = BRIDGE_BUS_DIAGNOSTICS_VERSION, .request = 0u,
                                   .reply = BRIDGE_BUS_DIAGNOSTICS_SIZE, .exact = true},
    [BRIDGE_OP_BUS_TRACE] = {.version = BRIDGE_BUS_TRACE_VERSION, .request = 0u, .reply = BRIDGE_BUS_TRACE_MAX_SIZE},
    /* 设置 */
    [BRIDGE_OP_SWITCHES] = {.version = BRIDGE_SWITCHES_VERSION, .request = ANY, .reply = BRIDGE_SWITCHES_SIZE},
    [BRIDGE_OP_AUX_PORT] = {.version = BRIDGE_AUX_PORT_VERSION, .request = ANY, .reply = BRIDGE_AUX_PORT_SIZE},
    /* 马上做完的 */
    [BRIDGE_OP_BOOTLOADER] = {.version = BRIDGE_BOOTLOADER_VERSION, .request = 4u},
    [BRIDGE_OP_DISARM] = {.version = BRIDGE_DISARM_VERSION, .core = true, .request = 0u}, /* 长度不对也照样停：dispatch */
    [BRIDGE_OP_RX_BIND] = {.version = BRIDGE_RX_BIND_VERSION, .request = 0u},
    /* 慢的 */
    [BRIDGE_OP_MODELS] = {.version = BRIDGE_MODELS_VERSION, .request = ANY, .reply = BRIDGE_MODELS_SIZE},
    [BRIDGE_OP_CALIBRATE] = {.version = BRIDGE_CALIBRATE_VERSION, .request = ANY, .reply = BRIDGE_CALIBRATE_MAX_SIZE},
    /* 要一直发的 */
    [BRIDGE_OP_ARM] = {.version = BRIDGE_ARM_VERSION, .core = true, .request = 4u},
    [BRIDGE_OP_KEEPALIVE] = {.version = BRIDGE_KEEPALIVE_VERSION, .core = true, .request = 0u},
    [BRIDGE_OP_DRIVE] = {.version = BRIDGE_DRIVE_VERSION, .request = ANY, .reply = BRIDGE_STATUS_SIZE},
    /* 原样转发 */
    [BRIDGE_OP_EXCHANGE] = {.version = BRIDGE_EXCHANGE_VERSION, .core = true, .request = ANY},
    [BRIDGE_OP_SOUND] = {.version = BRIDGE_SOUND_VERSION, .request = ANY, .reply = BRIDGE_SOUND_MAX_SIZE},
};
/* 处理函数的回复写在 bridge->reply 里。 */
_Static_assert(BRIDGE_STATUS_SIZE <= BRIDGE_MAX_SERVO_REPLY && BRIDGE_DEBUG_SIZE <= BRIDGE_MAX_SERVO_REPLY &&
               BRIDGE_IMU_SIZE <= BRIDGE_MAX_SERVO_REPLY && BRIDGE_RC_SIZE <= BRIDGE_MAX_SERVO_REPLY &&
               BRIDGE_SERVO_INFO_MAX_SIZE <= BRIDGE_MAX_SERVO_REPLY &&
               BRIDGE_BUS_DIAGNOSTICS_SIZE <= BRIDGE_MAX_SERVO_REPLY && BRIDGE_BUS_TRACE_MAX_SIZE <= BRIDGE_MAX_SERVO_REPLY &&
               BRIDGE_SWITCHES_SIZE <= BRIDGE_MAX_SERVO_REPLY && BRIDGE_AUX_PORT_SIZE <= BRIDGE_MAX_SERVO_REPLY &&
               BRIDGE_MODELS_SIZE <= BRIDGE_MAX_SERVO_REPLY && BRIDGE_CALIBRATE_MAX_SIZE <= BRIDGE_MAX_SERVO_REPLY &&
               BRIDGE_SOUND_MAX_SIZE <= BRIDGE_MAX_SERVO_REPLY,
               "every reply fits the reply buffer");

/* 一条命令的版本，这块板子没有这条命令时是 0：没分配过的编号，或者板子上没有的部件（它的处理函数
 * 是 NULL）。INFO 的命令表和 NO_COMMAND 都是这同一个答案，所以表里不会列出一条发了又被拒绝的命令，
 * 也不会漏掉一条能用的。 */
static uint8_t command_version(const bridge_t *bridge, uint8_t opcode)
{
    if (opcode >= BRIDGE_COMMAND_COUNT) { return 0u; }
    return spec[opcode].core || bridge->callbacks.handlers[opcode] != NULL ? spec[opcode].version : 0u;
}

/* 核心以外的命令：交给它的处理函数，给的地方是它最长的回复。比这个长，或者固定长度的不是那么长，
 * 是固件自己对不上。 */
static void run(bridge_t *bridge, uint8_t opcode, uint16_t sequence, const uint8_t *payload, size_t len)
{
    const spec_t *s = &spec[opcode];
    memset(bridge->reply, 0, s->reply);
    size_t count = 0u;
    bridge_reason_t why = bridge->callbacks.handlers[opcode](bridge->callbacks.user, payload, len, bridge->reply,
                                                             s->reply, &count);
    if (count > s->reply || (why == BRIDGE_DONE && s->exact && count != s->reply)) {
        why = BRIDGE_WHY_INTERNAL;
    }
    respond(bridge, opcode, sequence, why, bridge->reply, why == BRIDGE_DONE ? count : 0u);
}

/* DISARM 里这个口的那部分（走路状态机和别的口的租约 admit 已经停了）：结束自己的租约，广播断力。
 * 广播没有应答：DONE 是说断力发出去了，不是说舵机松了。 */
static bridge_reason_t disarm(bridge_t *bridge)
{
    const bridge_callbacks_t *c = &bridge->callbacks;
    bridge->armed = false;
    bridge->lease_started_ms = 0u;
    ++bridge->stop_attempts;
    return c->torque_off != NULL && c->torque_off(c->user) ? BRIDGE_DONE : BRIDGE_WHY_SERVO_BUS;
}

static void dispatch(bridge_t *bridge, const uint8_t *frame, uint32_t now_ms)
{
    const uint8_t opcode = frame[3];
    const uint16_t sequence = get_u16(frame + 4);
    const size_t len = get_u16(frame + 6);
    const uint8_t *payload = frame + 8;
    const bridge_callbacks_t *c = &bridge->callbacks;
    /* 先后（docs/protocol.md 第 4 节）：这个口复位了 → 急停 → 板子有没有这条命令 → 请求的长度 →
     * 现在行不行（第 5 节，taken）→ 命令自己的检查。 */
    bridge_reason_t why = c->admit != NULL ? c->admit(c->user, opcode) : BRIDGE_DONE;
    if (why == BRIDGE_DONE && opcode == BRIDGE_OP_DISARM) {
        /* 急停不挑格式：请求带了字节也整个做完，长度不对照样回 MALFORMED。不带数据。 */
        const bridge_reason_t sent = disarm(bridge);
        respond(bridge, opcode, sequence, len != 0u ? BRIDGE_WHY_MALFORMED : sent, NULL, 0u);
        return;
    }
    if (why == BRIDGE_DONE && command_version(bridge, opcode) == 0u) { why = BRIDGE_WHY_ABSENT; }
    if (why == BRIDGE_DONE && spec[opcode].request != ANY && len != spec[opcode].request) { why = BRIDGE_WHY_MALFORMED; }
    if (why == BRIDGE_DONE && c->taken != NULL) { why = c->taken(c->user, opcode, payload, len); }
    if (why != BRIDGE_DONE) {
        respond(bridge, opcode, sequence, why, NULL, 0u);
        return;
    }
    if (!spec[opcode].core) {
        run(bridge, opcode, sequence, payload, len);
        return;
    }
    switch (opcode) {
    case BRIDGE_OP_INFO: {
        /* 板子是谁、能做什么（docs/protocol.md 的 INFO）：先是头，然后每个命令号一个字节。
         * 偏移 1、2 说命令表从哪开始、有几格。这些在这次开机里都不变，每个口都一样。 */
        _Static_assert(4u + sizeof(duck_build_version) + 1u + sizeof(duck_build_commit) + BRIDGE_INFO_SERIAL_SIZE +
                       BRIDGE_INFO_BOARD_SIZE == BRIDGE_INFO_HEAD_SIZE &&
                       sizeof(duck_build_board) == BRIDGE_INFO_BOARD_SIZE, "INFO head layout");
        uint8_t info[BRIDGE_INFO_HEAD_SIZE + BRIDGE_COMMAND_COUNT] = {0};
        info[0] = BRIDGE_INFO_VERSION;
        info[1] = BRIDGE_INFO_HEAD_SIZE;
        info[2] = BRIDGE_COMMAND_COUNT;
        info[3] = bridge->config.reset_flags;
        memcpy(info + 4, duck_build_version, sizeof(duck_build_version));
        info[7] = duck_build_flags;
        memcpy(info + 8, duck_build_commit, sizeof(duck_build_commit));
        memcpy(info + 12, bridge->config.serial, BRIDGE_INFO_SERIAL_SIZE);
        memcpy(info + 24, duck_build_board, BRIDGE_INFO_BOARD_SIZE);
        for (unsigned n = 0u; n < BRIDGE_COMMAND_COUNT; ++n) {
            info[BRIDGE_INFO_HEAD_SIZE + n] = command_version(bridge, (uint8_t)n);
        }
        respond(bridge, opcode, sequence, BRIDGE_DONE, info, sizeof(info));
        break;
    }
    case BRIDGE_OP_EXCHANGE:
        exchange(bridge, opcode, sequence, payload, len, now_ms);
        break;
    case BRIDGE_OP_BUILD_INFO: {
        /* 这份镜像是哪里来的（build_info.h），分段读：请求为空从头读，带一个 u16 的偏移就从
         * 那里读。 */
        _Static_assert(BRIDGE_BUILD_INFO_HEADER_SIZE + BRIDGE_BUILD_INFO_CHUNK <= BRIDGE_MAX_SERVO_REPLY,
                       "a chunk fits one reply");
        const uint16_t total = duck_build_info_len;
        const uint16_t offset = len == 2u ? get_u16(payload) : 0u;
        if (len != 0u && len != 2u) {
            respond(bridge, opcode, sequence, BRIDGE_WHY_MALFORMED, NULL, 0u);
        } else if (offset > total) {
            respond(bridge, opcode, sequence, BRIDGE_WHY_VALUE, NULL, 0u);
        } else {
            uint8_t data[BRIDGE_BUILD_INFO_HEADER_SIZE + BRIDGE_BUILD_INFO_CHUNK];
            size_t count = (size_t)(total - offset);
            if (count > BRIDGE_BUILD_INFO_CHUNK) {
                count = BRIDGE_BUILD_INFO_CHUNK;
            }
            data[0] = BRIDGE_BUILD_INFO_VERSION;
            put_u16(data + 1, total);
            put_u16(data + 3, offset);
            memcpy(data + BRIDGE_BUILD_INFO_HEADER_SIZE, duck_build_info + offset, count);
            respond(bridge, opcode, sequence, BRIDGE_DONE, data, BRIDGE_BUILD_INFO_HEADER_SIZE + count);
        }
        break;
    }
    case BRIDGE_OP_ARM:
        if (memcmp(payload, "ARM!", 4u) != 0) {
            respond(bridge, opcode, sequence, BRIDGE_WHY_VALUE, NULL, 0u);
        } else {
            bridge->armed = true;
            bridge->lease_started_ms = now_ms;
            respond(bridge, opcode, sequence, BRIDGE_DONE, NULL, 0u);
        }
        break;
    case BRIDGE_OP_KEEPALIVE:
        if (!bridge->armed) {
            respond(bridge, opcode, sequence, BRIDGE_WHY_NOT_ARMED, NULL, 0u);
        } else {
            bridge->lease_started_ms = now_ms;
            respond(bridge, opcode, sequence, BRIDGE_DONE, NULL, 0u);
        }
        break;
    default:
        respond(bridge, opcode, sequence, BRIDGE_WHY_INTERNAL, NULL, 0u); /* spec 里 core 的只有上面这几条和 DISARM */
        break;
    }
}

static void discard_prefix(bridge_t *bridge, size_t count)
{
    bridge->input_len -= count;
    memmove(bridge->input, bridge->input + count, bridge->input_len);
}

static void parse_available(bridge_t *bridge, uint32_t now_ms)
{
    for (;;) {
        if (bridge->input_len == 0u) {
            return;
        }
        if (bridge->input[0] != BRIDGE_MAGIC0) {
            discard_prefix(bridge, 1u);
            continue;
        }
        if (bridge->input_len < 2u) {
            return;
        }
        if (bridge->input[1] != BRIDGE_MAGIC1) {
            discard_prefix(bridge, 1u);
            continue;
        }
        if (bridge->input_len < 8u) {
            return;
        }
        const size_t payload_len = get_u16(bridge->input + 6);
        /* 样子像回复的帧不回：对端要是把收到的原样送回来，两边会一直互相回下去。
         * 所以命令号是 0..127。 */
        const bool is_reply = (bridge->input[3] & 0x80u) != 0u;
        if (bridge->input[2] != BRIDGE_PROTOCOL_VERSION || payload_len > BRIDGE_MAX_PAYLOAD) {
            ++bridge->frames_rejected;
            if (!is_reply) {
                respond(bridge, bridge->input[3], get_u16(bridge->input + 4),
                        BRIDGE_WHY_FRAME, NULL, 0u);
            }
            discard_prefix(bridge, 1u);
            continue;
        }
        const size_t frame_len = payload_len + 10u;
        if (bridge->input_len < frame_len) {
            return;
        }
        if (bridge_crc16(bridge->input, frame_len - 2u) !=
            get_u16(bridge->input + frame_len - 2u)) {
            ++bridge->frames_rejected;
            if (!is_reply) {
                respond(bridge, bridge->input[3], get_u16(bridge->input + 4), BRIDGE_WHY_FRAME, NULL, 0u);
            }
            discard_prefix(bridge, 1u);
            continue;
        }
        if (is_reply) {
            ++bridge->frames_rejected;
            discard_prefix(bridge, frame_len);
            continue;
        }
        ++bridge->frames_received;
        dispatch(bridge, bridge->input, now_ms);
        discard_prefix(bridge, frame_len);
    }
}

void bridge_feed(bridge_t *bridge, const uint8_t *bytes, size_t len, uint32_t now_ms)
{
    bridge_tick(bridge, now_ms);
    for (size_t i = 0; i < len; ++i) {
        /* parse_available 每次要么把字节用掉，要么在等的最多是一个长度有上限的帧。 */
        if (bridge->input_len >= sizeof(bridge->input)) {
            ++bridge->frames_rejected;
            discard_prefix(bridge, 1u);
        }
        bridge->input[bridge->input_len++] = bytes[i];
        bridge->input_updated_ms = now_ms;
        parse_available(bridge, now_ms);
    }
}
