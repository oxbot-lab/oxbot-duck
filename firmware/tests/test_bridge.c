#include "bridge.h"
#include "build_info.h"
#include "joint_limits.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

#define ARRAY_SIZE(x) (sizeof(x) / sizeof((x)[0]))

typedef struct {
    bridge_t bridge;
    unsigned bus_calls;
    unsigned stop_calls;
    unsigned output_calls;
    unsigned diagnostic_calls;
    size_t diagnostic_length;
    unsigned imu_calls;
    size_t imu_length;
    unsigned rc_calls;
    size_t rc_length;
    unsigned trace_calls;
    size_t trace_length;
    uint8_t trace_data[BRIDGE_BUS_TRACE_MAX_SIZE];
    bridge_reason_t bus_status;
    bool auto_reply;
    bool emit_ok;
    bool stop_ok;
    bool report_overflow;
    uint8_t next_reply[BRIDGE_MAX_SERVO_REPLY];
    size_t next_reply_len;
    uint8_t sent[259];
    size_t sent_len;
    uint8_t output[BRIDGE_MAX_FRAME];
    size_t output_len;
} fixture_t;

/* The handlers' arguments for a snapshot: an empty request (the core checked it). */
#define SNAPSHOT_ARGS void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity, size_t *out_len
#define EMPTY_REQUEST() do { assert(len == 0u); (void)request; } while (0)

static bridge_reason_t diagnostics(SNAPSHOT_ARGS)
{
    fixture_t *f = user;
    EMPTY_REQUEST();
    assert(capacity == BRIDGE_BUS_DIAGNOSTICS_SIZE);
    ++f->diagnostic_calls;
    const uint8_t snapshot[BRIDGE_BUS_DIAGNOSTICS_SIZE] = {
        BRIDGE_BUS_DIAGNOSTICS_VERSION, 5u, 1u,
        0xc0u, 0u, 0u, 0u, 0x0cu, 0x20u, 0u, 0u,
        8u, 0u, 0u, 0u, 0x0fu, 0u, 0u, 0u,
        0x40u, 0u, 0u, 0u, 0u, 0x10u, 0u, 0u,
        0u, 0x20u, 0u, 0u,
        0x40u, 0u, 0u, 0u, 0u, 0u, 0u, 8u,
        0x40u, 0u, 0u, 0u, 84u, 0u, 0u, 0u,
        2u, 0u, 0u, 0u, 10u, 0u, 0u, 0u,
        100u, 0u, 0u, 0u, 0x80u, 0x20u, 5u, 0u,
        60u, 0u, 0u, 0u, 7u, 0u, 0u, 0u
    };
    memcpy(out, snapshot, sizeof(snapshot));
    *out_len = f->diagnostic_length;
    return BRIDGE_DONE;
}

static bridge_reason_t imu(SNAPSHOT_ARGS)
{
    fixture_t *f = user;
    EMPTY_REQUEST();
    assert(capacity == BRIDGE_IMU_SIZE);
    ++f->imu_calls;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i * 7u); }
    *out_len = f->imu_length;
    return BRIDGE_DONE;
}

static bridge_reason_t rc(SNAPSHOT_ARGS)
{
    fixture_t *f = user;
    EMPTY_REQUEST();
    assert(capacity == BRIDGE_RC_SIZE);
    ++f->rc_calls;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i * 5u + 1u); }
    *out_len = f->rc_length;
    return BRIDGE_DONE;
}

static bridge_reason_t trace(SNAPSHOT_ARGS)
{
    fixture_t *f = user;
    EMPTY_REQUEST();
    assert(capacity == BRIDGE_BUS_TRACE_MAX_SIZE);
    ++f->trace_calls;
    size_t count = f->trace_length > capacity ? capacity : f->trace_length;
    memcpy(out, f->trace_data, count);
    *out_len = f->trace_length;
    return BRIDGE_DONE;
}

static uint16_t u16(const uint8_t *p)
{
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t u32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static size_t servo_packet(uint8_t *out, uint8_t id, uint8_t instruction,
                           const uint8_t *params, size_t len)
{
    assert(len <= 253u);
    out[0] = 0xffu;
    out[1] = 0xffu;
    out[2] = id;
    out[3] = (uint8_t)(len + 2u);
    out[4] = instruction;
    if (len != 0u) {
        memcpy(out + 5, params, len);
    }
    uint8_t sum = 0u;
    for (size_t i = 2u; i < 5u + len; ++i) {
        sum = (uint8_t)(sum + out[i]);
    }
    out[5u + len] = (uint8_t)~sum;
    return len + 6u;
}

static size_t frame(uint8_t *out, uint8_t opcode, uint16_t seq,
                    const uint8_t *payload, size_t len)
{
    assert(len <= BRIDGE_MAX_PAYLOAD);
    out[0] = BRIDGE_MAGIC0;
    out[1] = BRIDGE_MAGIC1;
    out[2] = BRIDGE_PROTOCOL_VERSION;
    out[3] = opcode;
    out[4] = (uint8_t)seq;
    out[5] = (uint8_t)(seq >> 8);
    out[6] = (uint8_t)len;
    out[7] = (uint8_t)(len >> 8);
    if (len != 0u) {
        memcpy(out + 8, payload, len);
    }
    uint16_t crc = bridge_crc16(out, len + 8u);
    out[len + 8u] = (uint8_t)crc;
    out[len + 9u] = (uint8_t)(crc >> 8);
    return len + 10u;
}

static bool emit(void *user, const uint8_t *bytes, size_t len)
{
    fixture_t *f = user;
    assert(len >= 11u && len <= sizeof(f->output));
    assert(bytes[0] == BRIDGE_MAGIC0 && bytes[1] == BRIDGE_MAGIC1);
    assert(bytes[2] == 1u);
    assert(u16(bytes + 6) + 10u == len);
    assert(bridge_crc16(bytes, len - 2u) == u16(bytes + len - 2u));
    memcpy(f->output, bytes, len);
    f->output_len = len;
    ++f->output_calls;
    return f->emit_ok;
}

static bool stop(void *user)
{
    fixture_t *f = user;
    ++f->stop_calls;
    return f->stop_ok;
}

static bridge_reason_t bus(void *user, const uint8_t *tx, size_t tx_len,
                           uint8_t *rx, size_t capacity, size_t *rx_len,
                           uint16_t timeout, bool expect_reply)
{
    fixture_t *f = user;
    assert(timeout >= 1u && timeout <= 50u);
    assert(capacity == BRIDGE_MAX_SERVO_REPLY);
    assert(tx_len <= sizeof(f->sent));
    memcpy(f->sent, tx, tx_len);
    f->sent_len = tx_len;
    ++f->bus_calls;
    *rx_len = 0u;
    if (f->report_overflow) {
        *rx_len = capacity + 1u;
        return BRIDGE_DONE;
    }
    if (f->auto_reply && expect_reply) {
        uint8_t data[253] = {0};
        if (tx[4] == 0x82u) {
            for (size_t i = 7u; i < tx_len - 1u; ++i) {
                *rx_len += servo_packet(rx + *rx_len, tx[i], 0u, data, tx[6]);
            }
        } else {
            const size_t len = tx[4] == 2u ? tx[6] : 0u;
            *rx_len = servo_packet(rx, tx[2], 0u, data, len);
        }
    } else {
        assert(f->next_reply_len <= capacity);
        memcpy(rx, f->next_reply, f->next_reply_len);
        *rx_len = f->next_reply_len;
    }
    return f->bus_status;
}

static void init(fixture_t *f)
{
    memset(f, 0, sizeof(*f));
    f->auto_reply = true;
    f->emit_ok = true;
    f->stop_ok = true;
    f->diagnostic_length = BRIDGE_BUS_DIAGNOSTICS_SIZE;
    f->imu_length = BRIDGE_IMU_SIZE;
    f->rc_length = BRIDGE_RC_SIZE;
    f->trace_length = BRIDGE_BUS_TRACE_HEADER_SIZE;
    f->trace_data[0] = BRIDGE_BUS_TRACE_VERSION;
    f->trace_data[2] = 255u;
    /* reset flags 0x14: NRST with the firmware's own reset, as after flashing */
    const bridge_config_t config = {{0xa0u, 0xa1u, 0xa2u, 0xa3u, 0xa4u, 0xa5u, 0xa6u, 0xa7u, 0xa8u, 0xa9u, 0xaau, 0xabu}, 0x14u};
    const bridge_callbacks_t callbacks = {
        .user = f,
        .bus_exchange = bus,
        .torque_off = stop,
        .emit = emit,
        .handlers = {[BRIDGE_OP_BUS_DIAGNOSTICS] = diagnostics, [BRIDGE_OP_BUS_TRACE] = trace,
                     [BRIDGE_OP_IMU] = imu, [BRIDGE_OP_RC] = rc},
    };
    bridge_init(&f->bridge, &config, &callbacks);
}

/* One request and its reply: DONE, or the failure's reason. A failure is two bytes, its kind and
 * the reason of that kind; only EXCHANGE adds what the servos sent. */
static bridge_reason_t command(fixture_t *f, uint8_t opcode, const uint8_t *payload,
                               size_t len, uint32_t now)
{
    uint8_t bytes[BRIDGE_MAX_FRAME];
    const size_t frame_len = frame(bytes, opcode, 0x1234u, payload, len);
    const unsigned before = f->output_calls;
    bridge_feed(&f->bridge, bytes, frame_len, now);
    assert(f->output_calls == before + 1u);
    assert(f->output[3] == (uint8_t)(opcode | 0x80u));
    assert(u16(f->output + 4) == 0x1234u);
    if (f->output[8] == BRIDGE_OK) { return BRIDGE_DONE; }
    const bridge_reason_t why = (bridge_reason_t)f->output[9];
    assert(why != BRIDGE_DONE && f->output[8] == (uint8_t)bridge_status_of(why));
    assert(f->output_len == 12u || (opcode == BRIDGE_OP_EXCHANGE && f->output_len > 12u));
    return why;
}

/* A frame that gets no reply at all. */
static void command_unanswered(fixture_t *f, uint8_t opcode, const uint8_t *payload, size_t len, uint32_t now)
{
    uint8_t bytes[BRIDGE_MAX_FRAME];
    const size_t frame_len = frame(bytes, opcode, 0x1234u, payload, len);
    const unsigned before = f->output_calls;
    bridge_feed(&f->bridge, bytes, frame_len, now);
    assert(f->output_calls == before && f->bridge.input_len == 0u);
}

static bridge_reason_t exchange(fixture_t *f, uint8_t id, uint8_t instruction,
                                 const uint8_t *params, size_t len, bool expect_reply,
                                 uint32_t now)
{
    uint8_t payload[BRIDGE_MAX_PAYLOAD] = {0u, 20u, 0u};
    payload[0] = expect_reply ? 1u : 0u;
    size_t packet_len = servo_packet(payload + 3, id, instruction, params, len);
    return command(f, BRIDGE_OP_EXCHANGE, payload, packet_len + 3u, now);
}

static void arm(fixture_t *f, uint32_t now)
{
    assert(command(f, BRIDGE_OP_ARM, (const uint8_t *)"ARM!", 4u, now) == BRIDGE_DONE);
    assert(f->bridge.armed);
    assert(f->stop_calls == 0u);
}

static void test_crc_and_stream(void)
{
    assert(bridge_crc16((const uint8_t *)"123456789", 9u) == 0x29b1u);
    fixture_t f;
    init(&f);
    uint8_t bytes[BRIDGE_MAX_FRAME];
    size_t len = frame(bytes, BRIDGE_OP_INFO, 0xab12u, NULL, 0u);
    const uint8_t garbage[] = {0u, 0xffu, BRIDGE_MAGIC0, BRIDGE_MAGIC0};
    bridge_feed(&f.bridge, garbage, sizeof(garbage), 0u);
    for (size_t i = 0; i < len; ++i) {
        bridge_feed(&f.bridge, bytes + i, 1u, 0u);
        assert(f.output_calls == (i == len - 1u ? 1u : 0u));
    }
    assert(u16(f.output + 4) == 0xab12u);
    assert(f.output[8] == BRIDGE_OK && f.output[9] == BRIDGE_INFO_VERSION);
    assert(f.output[10] == BRIDGE_INFO_HEAD_SIZE && f.output[11] == BRIDGE_COMMAND_COUNT && f.output[12] == 0x14u);
    uint8_t combined[30];
    memcpy(combined, bytes, len);
    memcpy(combined + len, bytes, len);
    memcpy(combined + 2u * len, bytes, len);
    bridge_feed(&f.bridge, combined, sizeof(combined), 0u);
    assert(f.output_calls == 4u);
    assert(f.bus_calls == 0u);

    uint8_t ping[16] = {1u, 20u, 0u};
    size_t plen = servo_packet(ping + 3, 10u, 1u, NULL, 0u) + 3u;
    len = frame(bytes, BRIDGE_OP_EXCHANGE, 7u, ping, plen);
    bytes[len - 1u] ^= 1u;
    bridge_feed(&f.bridge, bytes, len, 0u);
    assert(f.output[8] == BRIDGE_BAD_FRAME && f.output[9] == BRIDGE_WHY_FRAME && f.output_len == 12u && f.bus_calls == 0u);
    bytes[len - 1u] ^= 1u;
    bridge_feed(&f.bridge, bytes, len, 0u);
    assert(f.output[8] == BRIDGE_OK && f.bus_calls == 1u);

    /* Invalid version and impossible length recover at the next magic. */
    const uint8_t bad_headers[][8] = {
        {BRIDGE_MAGIC0, BRIDGE_MAGIC1, 2u, 1u, 0u, 0u, 0u, 0u},
        {BRIDGE_MAGIC0, BRIDGE_MAGIC1, 1u, 1u, 0u, 0u, 1u, 2u}
    };
    for (size_t i = 0; i < ARRAY_SIZE(bad_headers); ++i) {
        bridge_feed(&f.bridge, bad_headers[i], sizeof(bad_headers[i]), 0u);
        assert(f.output[8] == BRIDGE_BAD_FRAME && f.output[9] == (i == 0u ? BRIDGE_WHY_FRAME : BRIDGE_WHY_FRAME));
        bridge_feed(&f.bridge, bytes, len, 0u);
        assert(f.output[8] == BRIDGE_OK);
    }
    assert(f.bridge.frames_rejected == 3u);
}

static void test_commands(void)
{
    fixture_t f;
    init(&f);
    assert(command(&f, BRIDGE_OP_ARM, (const uint8_t *)"arm!", 4u, 0u) == BRIDGE_WHY_VALUE);
    assert(command(&f, BRIDGE_OP_INFO, (const uint8_t *)"x", 1u, 0u) == BRIDGE_WHY_MALFORMED);
    assert(command(&f, BRIDGE_OP_KEEPALIVE, (const uint8_t *)"x", 1u, 0u) == BRIDGE_WHY_MALFORMED);
    /* An emergency stop is not picky (docs/protocol.md 6.12): one with a byte too many still ends the
     * lease and sends the torque-off, and says MALFORMED. */
    arm(&f, 0u);
    assert(command(&f, BRIDGE_OP_DISARM, (const uint8_t *)"x", 1u, 0u) == BRIDGE_WHY_MALFORMED);
    assert(!f.bridge.armed && f.stop_calls == 1u && f.output_len == 12u);
    f.stop_ok = false;
    assert(command(&f, BRIDGE_OP_DISARM, (const uint8_t *)"x", 1u, 0u) == BRIDGE_WHY_MALFORMED); /* the request first */
    f.stop_ok = true;
    f.stop_calls = 0u;
    command_unanswered(&f, 0x81u, NULL, 0u, 0u); /* looks like a reply: none */
    assert(command(&f, BRIDGE_OP_DISARM, NULL, 0u, 0u) == BRIDGE_DONE);
    assert(f.output_len == 11u); /* DONE and no data: the torque-off sent, not confirmed */
    assert(f.stop_calls == 1u && !f.bridge.armed);
    f.stop_ok = false;
    assert(command(&f, BRIDGE_OP_DISARM, NULL, 0u, 0u) == BRIDGE_WHY_SERVO_BUS);
    assert(f.output_len == 12u); /* a failure: no data */
}

static void test_read_only_and_write_allowlist(void)
{
    fixture_t f;
    init(&f);
    assert(exchange(&f, 10u, 1u, NULL, 0u, true, 0u) == BRIDGE_DONE);
    const uint8_t read[] = {56u, 2u};
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_DONE);
    const uint8_t sync_read[] = {56u, 2u, 10u, 20u, 30u};
    assert(exchange(&f, 254u, 0x82u, sync_read, sizeof(sync_read), true, 0u) == BRIDGE_DONE);
    assert(u16(f.output + 6) == 25u);
    const uint8_t on[] = {40u, 1u};
    const uint8_t off[] = {40u, 0u};
    assert(exchange(&f, 10u, 3u, on, sizeof(on), true, 0u) == BRIDGE_WHY_NOT_ARMED);
    assert(exchange(&f, 10u, 3u, off, sizeof(off), true, 0u) == BRIDGE_DONE);
    assert(exchange(&f, 254u, 3u, off, sizeof(off), false, 0u) == BRIDGE_DONE);
    assert(exchange(&f, 254u, 3u, off, sizeof(off), true, 0u) == BRIDGE_WHY_VALUE);
    const uint8_t sync_off[] = {40u, 1u, 10u, 0u, 20u, 0u};
    assert(exchange(&f, 254u, 0x83u, sync_off, sizeof(sync_off), false, 0u) == BRIDGE_DONE);
    const uint8_t mixed[] = {40u, 1u, 10u, 0u, 20u, 1u};
    assert(exchange(&f, 254u, 0x83u, mixed, sizeof(mixed), false, 0u) == BRIDGE_WHY_NOT_ARMED);
    assert(!f.bridge.armed);
    arm(&f, 10u);
    const uint8_t id[] = {5u, 11u};
    const uint8_t gains[] = {21u, 5u, 20u};
    const uint8_t goal[] = {42u, 0xffu, 7u, 0u, 0u, 0u, 0u};
    const uint8_t kp[] = {50u, 6u};
    const uint8_t kd[] = {51u, 20u};
    const uint8_t lock[] = {55u, 1u};
    const uint8_t unlock[] = {55u, 0u};
    const uint8_t *allowed[] = {id, gains, goal, kp, kd, lock, unlock, on};
    const size_t lengths[] = {sizeof(id), sizeof(gains), sizeof(goal), sizeof(kp),
                              sizeof(kd), sizeof(lock), sizeof(unlock), sizeof(on)};
    for (size_t i = 0; i < ARRAY_SIZE(allowed); ++i) {
        assert(exchange(&f, 10u, 3u, allowed[i], lengths[i], true, 100u) == BRIDGE_DONE);
    }
    assert(f.bridge.lease_started_ms == 100u);
    const uint8_t sync_goal[] = {42u, 6u, 10u, 0xffu, 7u, 0u, 0u, 0u, 0u,
                                20u, 0u, 8u, 0u, 0u, 0u, 0u};
    assert(exchange(&f, 254u, 0x83u, sync_goal, sizeof(sync_goal), false, 200u) == BRIDGE_DONE);
    assert(f.bridge.lease_started_ms == 200u);

    const uint8_t invalid[][8] = {
        {4u, 0u}, {5u, 0u}, {5u, 254u}, {21u, 5u}, {40u, 2u},
        {42u, 0u, 16u, 0u, 0u, 0u, 0u}, {42u, 0xffu, 7u, 1u, 0u, 0u, 0u},
        {42u, 0xffu, 7u, 0u, 0u, 1u, 0u}, {55u, 2u}, {50u, 6u, 20u}
    };
    const size_t invalid_len[] = {2u, 2u, 2u, 2u, 2u, 7u, 7u, 7u, 2u, 3u};
    unsigned calls = f.bus_calls;
    for (size_t i = 0; i < ARRAY_SIZE(invalid); ++i) {
        assert(exchange(&f, 10u, 3u, invalid[i], invalid_len[i], true, 201u) == BRIDGE_WHY_VALUE);
    }
    assert(exchange(&f, 254u, 3u, id, sizeof(id), false, 201u) == BRIDGE_WHY_VALUE);
    assert(exchange(&f, 10u, 6u, NULL, 0u, false, 201u) == BRIDGE_WHY_MALFORMED);
    assert(exchange(&f, 10u, 4u, gains, sizeof(gains), false, 201u) == BRIDGE_WHY_MALFORMED);
    assert(f.bus_calls == calls);
}

static void test_offset_write(void)
{
    fixture_t f;
    init(&f);
    const uint8_t offset[] = {31u, 0x51u, 0x0au};
    assert(exchange(&f, 21u, 3u, offset, sizeof(offset), true, 0u) == BRIDGE_WHY_NOT_ARMED);
    assert(f.bus_calls == 0u);
    arm(&f, 10u);
    assert(exchange(&f, 21u, 3u, offset, sizeof(offset), true, 100u) == BRIDGE_DONE);
    assert(f.bridge.lease_started_ms == 100u);
    const uint8_t largest[] = {31u, 0xffu, 0x0fu};
    assert(exchange(&f, 21u, 3u, largest, sizeof(largest), true, 100u) == BRIDGE_DONE);
    const unsigned calls = f.bus_calls;
    const uint8_t too_big[] = {31u, 0x00u, 0x10u};
    const uint8_t one_byte[] = {31u, 0x51u};
    const uint8_t high_byte[] = {32u, 0x0au};
    assert(exchange(&f, 21u, 3u, too_big, sizeof(too_big), true, 101u) == BRIDGE_WHY_VALUE);
    assert(exchange(&f, 21u, 3u, one_byte, sizeof(one_byte), true, 101u) == BRIDGE_WHY_VALUE);
    assert(exchange(&f, 21u, 3u, high_byte, sizeof(high_byte), true, 101u) == BRIDGE_WHY_VALUE);
    assert(exchange(&f, 254u, 3u, offset, sizeof(offset), false, 101u) == BRIDGE_WHY_VALUE);
    const uint8_t sync_offset[] = {31u, 2u, 10u, 0x51u, 0x0au, 20u, 0x51u, 0x0au};
    assert(exchange(&f, 254u, 0x83u, sync_offset, sizeof(sync_offset), false, 101u) == BRIDGE_WHY_VALUE);
    assert(f.bus_calls == calls && f.bridge.armed);
}

static void test_malformed_requests(void)
{
    fixture_t f;
    init(&f);
    uint8_t payload[32] = {1u, 20u, 0u};
    size_t len = servo_packet(payload + 3, 10u, 1u, NULL, 0u) + 3u;
    payload[len - 1u] ^= 1u;
    assert(command(&f, BRIDGE_OP_EXCHANGE, payload, len, 0u) == BRIDGE_WHY_MALFORMED);
    payload[len - 1u] ^= 1u;
    payload[0] = 2u;
    assert(command(&f, BRIDGE_OP_EXCHANGE, payload, len, 0u) == BRIDGE_WHY_VALUE);
    payload[0] = 1u;
    payload[1] = 0u;
    assert(command(&f, BRIDGE_OP_EXCHANGE, payload, len, 0u) == BRIDGE_WHY_VALUE);
    payload[1] = 51u;
    assert(command(&f, BRIDGE_OP_EXCHANGE, payload, len, 0u) == BRIDGE_WHY_VALUE);
    payload[1] = 20u;
    assert(command(&f, BRIDGE_OP_EXCHANGE, payload, len - 1u, 0u) == BRIDGE_WHY_MALFORMED);
    payload[6] = 3u; /* Servo packet length inconsistent with frame. */
    assert(command(&f, BRIDGE_OP_EXCHANGE, payload, len, 0u) == BRIDGE_WHY_MALFORMED);
    assert(exchange(&f, 254u, 1u, NULL, 0u, true, 0u) == BRIDGE_WHY_MALFORMED);
    assert(exchange(&f, 255u, 1u, NULL, 0u, true, 0u) == BRIDGE_WHY_MALFORMED);
    const uint8_t bad_read[][2] = {{56u, 0u}, {255u, 2u}, {0u, 254u}};
    for (size_t i = 0; i < ARRAY_SIZE(bad_read); ++i) {
        assert(exchange(&f, 10u, 2u, bad_read[i], 2u, true, 0u) == BRIDGE_WHY_MALFORMED);
    }
    const uint8_t duplicate_read[] = {56u, 2u, 10u, 10u};
    assert(exchange(&f, 254u, 0x82u, duplicate_read, sizeof(duplicate_read), true, 0u) == BRIDGE_WHY_MALFORMED);
    const uint8_t oversized_read[] = {0u, 253u, 10u, 20u};
    assert(exchange(&f, 254u, 0x82u, oversized_read, sizeof(oversized_read), true, 0u) == BRIDGE_WHY_MALFORMED);
    const uint8_t bad_sync[][9] = {
        {40u, 1u, 10u}, /* Missing value. */
        {40u, 0u, 10u, 0u}, /* Zero span. */
        {40u, 1u, 10u, 0u, 10u, 0u}, /* Duplicate ID. */
        {40u, 1u, 254u, 0u}, /* Broadcast entry. */
        {5u, 1u, 10u, 11u}, /* Renaming via sync forbidden. */
        {40u, 1u, 10u, 0u, 20u, 2u}, /* Invalid second value. */
        {42u, 6u, 10u, 0u, 16u, 0u, 0u, 0u, 0u} /* Invalid goal. */
    };
    const size_t sizes[] = {3u, 4u, 6u, 4u, 4u, 6u, 9u};
    /* The packet's own shape and IDs, then writes the list does not have. */
    const bridge_reason_t why[] = {BRIDGE_WHY_MALFORMED, BRIDGE_WHY_MALFORMED, BRIDGE_WHY_MALFORMED,
                                   BRIDGE_WHY_MALFORMED, BRIDGE_WHY_VALUE, BRIDGE_WHY_VALUE,
                                   BRIDGE_WHY_VALUE};
    for (size_t i = 0; i < ARRAY_SIZE(bad_sync); ++i) {
        assert(exchange(&f, 254u, 0x83u, bad_sync[i], sizes[i], false, 0u) == why[i]);
    }
    assert(f.bus_calls == 0u && f.stop_calls == 0u);
}

static void test_reply_validation(void)
{
    fixture_t f;
    const uint8_t read[] = {56u, 2u};
    const uint8_t data[] = {0xffu, 7u};
    init(&f);
    f.auto_reply = false;
    f.next_reply_len = servo_packet(f.next_reply, 10u, 0u, data, sizeof(data));
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_DONE);
    assert(f.output[9u + 5u] == 0xffu && f.output[9u + 6u] == 7u);
    f.next_reply[f.next_reply_len - 1u] ^= 1u;
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_WHY_SERVO_REPLY);
    f.next_reply_len = servo_packet(f.next_reply, 11u, 0u, data, sizeof(data));
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_WHY_SERVO_REPLY);
    f.next_reply_len = servo_packet(f.next_reply, 10u, 0u, data, 1u);
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_WHY_SERVO_REPLY);
    f.next_reply_len = servo_packet(f.next_reply, 10u, 0x80u, data, 2u);
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_WHY_SERVO_REPLY);
    f.next_reply_len = servo_packet(f.next_reply, 10u, 2u, read, sizeof(read));
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_WHY_SERVO_REPLY); /* Echo. */
    f.next_reply_len = servo_packet(f.next_reply, 10u, 1u, NULL, 0u);
    assert(exchange(&f, 10u, 1u, NULL, 0u, true, 0u) == BRIDGE_WHY_SERVO_REPLY); /* Ping echo. */
    f.next_reply_len = servo_packet(f.next_reply, 10u, 4u, NULL, 0u);
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_DONE);
    assert(f.output[13] == 4u); /* Error flag retained, transport OK only. */
    f.next_reply_len = servo_packet(f.next_reply, 10u, 4u, data, sizeof(data));
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_DONE);
    --f.next_reply_len;
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 0u) == BRIDGE_WHY_SERVO_REPLY);
    f.next_reply_len = 0u;
    assert(exchange(&f, 10u, 1u, NULL, 0u, true, 0u) == BRIDGE_WHY_SERVO_SILENT);
    assert(f.stop_calls == 0u);
    f.report_overflow = true;
    assert(exchange(&f, 10u, 1u, NULL, 0u, true, 0u) == BRIDGE_WHY_SERVO_REPLY);
    assert(f.output_len == 12u);

    init(&f);
    f.auto_reply = false;
    const uint8_t sync_read[] = {56u, 2u, 10u, 20u};
    f.next_reply_len = servo_packet(f.next_reply, 20u, 0u, data, sizeof(data));
    assert(exchange(&f, 254u, 0x82u, sync_read, sizeof(sync_read), true, 0u) == BRIDGE_WHY_SERVO_REPLY);
    f.next_reply_len += servo_packet(f.next_reply + f.next_reply_len, 10u, 0u, data, sizeof(data));
    assert(exchange(&f, 254u, 0x82u, sync_read, sizeof(sync_read), true, 0u) == BRIDGE_DONE);
    f.next_reply_len = servo_packet(f.next_reply, 20u, 0u, data, sizeof(data));
    f.next_reply_len += servo_packet(f.next_reply + f.next_reply_len, 20u, 0u, data, sizeof(data));
    assert(exchange(&f, 254u, 0x82u, sync_read, sizeof(sync_read), true, 0u) == BRIDGE_WHY_SERVO_REPLY);
}

static void test_lease_and_failures(void)
{
    fixture_t f;
    init(&f);
    bridge_tick(&f.bridge, 5000u);
    bridge_transport_reset(&f.bridge, 5000u);
    assert(f.stop_calls == 0u);
    arm(&f, 100u);
    bridge_tick(&f.bridge, 2099u);
    assert(f.bridge.armed);
    assert(command(&f, BRIDGE_OP_KEEPALIVE, NULL, 0u, 2099u) == BRIDGE_DONE);
    bridge_tick(&f.bridge, 4098u);
    assert(f.bridge.armed);
    bridge_tick(&f.bridge, 4099u);
    assert(!f.bridge.armed && f.stop_calls == 1u);
    bridge_tick(&f.bridge, 9999u);
    bridge_transport_reset(&f.bridge, 9999u);
    assert(f.stop_calls == 1u);
    assert(command(&f, BRIDGE_OP_KEEPALIVE, NULL, 0u, 9999u) == BRIDGE_WHY_NOT_ARMED);
    init(&f);
    const uint32_t near_wrap = UINT32_MAX - 999u;
    arm(&f, near_wrap);
    bridge_tick(&f.bridge, 999u);
    assert(f.bridge.armed);
    bridge_tick(&f.bridge, 1000u);
    assert(!f.bridge.armed && f.stop_calls == 1u);
    init(&f);
    arm(&f, 0u);
    uint8_t bytes[BRIDGE_MAX_FRAME];
    size_t len = frame(bytes, BRIDGE_OP_INFO, 3u, NULL, 0u);
    bridge_feed(&f.bridge, bytes, len - 1u, 100u);
    assert(f.bridge.input_len != 0u);
    bridge_transport_reset(&f.bridge, 101u);
    assert(f.bridge.input_len == 0u && !f.bridge.armed && f.stop_calls == 1u);
    bridge_feed(&f.bridge, bytes + len - 1u, 1u, 101u);
    assert(f.output_calls == 1u); /* Only original ARM response. */

    init(&f);
    f.bus_status = BRIDGE_WHY_SERVO_SILENT;
    f.auto_reply = false;
    f.next_reply[0] = 0xffu;
    f.next_reply_len = 1u;
    assert(exchange(&f, 10u, 1u, NULL, 0u, true, 0u) == BRIDGE_WHY_SERVO_SILENT);
    assert(f.stop_calls == 0u && f.output[10] == 0xffu); /* Raw diagnostic only. */
    arm(&f, 1u);
    assert(exchange(&f, 10u, 1u, NULL, 0u, true, 2u) == BRIDGE_WHY_SERVO_SILENT);
    assert(!f.bridge.armed && f.stop_calls == 1u);
    bridge_transport_reset(&f.bridge, 3u);
    assert(f.stop_calls == 1u);
    init(&f);
    arm(&f, 0u);
    f.bus_status = BRIDGE_WHY_SERVO_BUS;
    assert(exchange(&f, 10u, 1u, NULL, 0u, true, 1u) == BRIDGE_WHY_SERVO_BUS);
    assert(!f.bridge.armed && f.stop_calls == 1u);
    init(&f);
    arm(&f, 0u);
    f.emit_ok = false;
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 1u) == BRIDGE_DONE);
    assert(!f.bridge.armed && f.stop_calls == 1u && f.bridge.emit_failures == 1u);
}

static void test_random_stream_bounds(void)
{
    fixture_t f;
    init(&f);
    uint32_t rng = 0x9743u;
    uint8_t garbage[37];
    for (unsigned n = 0; n < 20000u; ++n) {
        for (size_t i = 0; i < sizeof(garbage); ++i) {
            rng = rng * 1664525u + 1013904223u;
            garbage[i] = (uint8_t)(rng >> 24);
        }
        bridge_feed(&f.bridge, garbage, sizeof(garbage), n);
        assert(f.bridge.input_len < BRIDGE_MAX_FRAME);
    }
    bridge_transport_reset(&f.bridge, 20000u);
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 20001u) == BRIDGE_DONE);
    assert(f.bus_calls == 0u && f.stop_calls == 0u);
}

static void test_incomplete_frame_timeout(void)
{
    fixture_t f;
    init(&f);
    /* A plausible corrupt length must not block later requests indefinitely. */
    const uint8_t incomplete[] = {BRIDGE_MAGIC0, BRIDGE_MAGIC1, 1u, 2u, 3u, 0u, 0u, 2u, 1u};
    bridge_feed(&f.bridge, incomplete, sizeof(incomplete), 100u);
    assert(f.bridge.input_len == sizeof(incomplete));
    bridge_tick(&f.bridge, 349u);
    assert(f.bridge.input_len == sizeof(incomplete));
    bridge_tick(&f.bridge, 350u);
    assert(f.bridge.input_len == 0u && f.bridge.frames_rejected == 1u);
    assert(f.output_calls == 0u && f.bus_calls == 0u && f.stop_calls == 0u);
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 350u) == BRIDGE_DONE);

    /* feed itself expires stale bytes before parsing a complete new request. */
    bridge_feed(&f.bridge, incomplete, sizeof(incomplete), 500u);
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 750u) == BRIDGE_DONE);
    assert(f.bridge.input_len == 0u && f.bridge.frames_rejected == 2u);

    /* Unsigned subtraction handles the millisecond counter wrapping. */
    bridge_feed(&f.bridge, incomplete, sizeof(incomplete), UINT32_MAX - 99u);
    bridge_tick(&f.bridge, 149u);
    assert(f.bridge.input_len == sizeof(incomplete));
    bridge_tick(&f.bridge, 150u);
    assert(f.bridge.input_len == 0u && f.bridge.frames_rejected == 3u);

    /* The limit is idle time, not total frame duration. */
    uint8_t bytes[BRIDGE_MAX_FRAME];
    size_t len = frame(bytes, BRIDGE_OP_INFO, 9u, NULL, 0u);
    unsigned emitted = f.output_calls;
    for (size_t i = 0; i < len; ++i) {
        bridge_feed(&f.bridge, bytes + i, 1u, (uint32_t)(1000u + i * 200u));
    }
    assert(f.output_calls == emitted + 1u && f.output[8] == BRIDGE_OK);
    assert(f.bridge.input_len == 0u && f.bridge.frames_rejected == 3u);
}

static void test_read_only_diagnostics(void)
{
    fixture_t f;
    init(&f);
    assert(command(&f, BRIDGE_OP_BUS_DIAGNOSTICS, NULL, 0u, 0u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_BUS_DIAGNOSTICS) && u16(f.output + 6) == 1u + BRIDGE_BUS_DIAGNOSTICS_SIZE);
    assert(f.output_len == 9u + 79u + 2u && f.diagnostic_calls == 1u); /* 79: the battery at the last servo failure at the end */
    assert(f.output[9] == BRIDGE_BUS_DIAGNOSTICS_VERSION && f.output[10] == 5u);
    assert(f.output[11] == 1u); /* the pin; the 17 words right after it (no reserved byte) */
    const uint32_t words[] = {
        0xc0u, 0x200cu, 8u, 15u, 0x40u, 0x1000u, 0x2000u,
        0x40u, 0x08000000u, 0x40u, 84u,
        2u, 10u, 100u, 336000u, 60u, 7u
    };
    for (size_t i = 0u; i < ARRAY_SIZE(words); ++i) {
        assert(u32(f.output + 12u + 4u * i) == words[i]);
    }
    assert(f.bus_calls == 0u && f.stop_calls == 0u && !f.bridge.armed);
    assert(command(&f, BRIDGE_OP_BUS_DIAGNOSTICS, (const uint8_t *)"x", 1u, 1u) == BRIDGE_WHY_MALFORMED);
    assert(f.diagnostic_calls == 1u && f.bus_calls == 0u && f.stop_calls == 0u);

    f.bridge.callbacks.handlers[BRIDGE_OP_BUS_DIAGNOSTICS] = NULL;
    assert(command(&f, BRIDGE_OP_BUS_DIAGNOSTICS, NULL, 0u, 2u) == BRIDGE_WHY_ABSENT);
    assert(f.diagnostic_calls == 1u);
    f.bridge.callbacks.handlers[BRIDGE_OP_BUS_DIAGNOSTICS] = diagnostics;
    f.diagnostic_length = BRIDGE_BUS_DIAGNOSTICS_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_BUS_DIAGNOSTICS, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    assert(f.output_len == 12u && f.diagnostic_calls == 2u);
    f.diagnostic_length = BRIDGE_BUS_DIAGNOSTICS_SIZE - 1u;
    assert(command(&f, BRIDGE_OP_BUS_DIAGNOSTICS, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);
    assert(f.output_len == 12u && f.bus_calls == 0u && f.stop_calls == 0u);

    init(&f);
    arm(&f, 100u);
    assert(command(&f, BRIDGE_OP_BUS_DIAGNOSTICS, NULL, 0u, 1000u) == BRIDGE_DONE);
    assert(command(&f, BRIDGE_OP_BUS_DIAGNOSTICS, NULL, 0u, 2099u) == BRIDGE_DONE);
    assert(f.bridge.armed && f.bridge.lease_started_ms == 100u);
    assert(f.diagnostic_calls == 2u && f.bus_calls == 0u && f.stop_calls == 0u);
    bridge_tick(&f.bridge, 2100u);
    assert(!f.bridge.armed && f.stop_calls == 1u);
}

static void test_read_only_trace(void)
{
    fixture_t f;
    init(&f);
    assert(command(&f, BRIDGE_OP_BUS_TRACE, NULL, 0u, 0u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_BUS_TRACE) && u16(f.output + 6) == BRIDGE_BUS_TRACE_HEADER_SIZE + 1u);
    assert(f.output_len == BRIDGE_BUS_TRACE_HEADER_SIZE + 11u && f.trace_calls == 1u);
    assert(memcmp(f.output + 9u, f.trace_data, f.trace_length) == 0);
    assert(f.bus_calls == 0u && f.stop_calls == 0u && f.diagnostic_calls == 0u);
    assert(!f.bridge.armed);
    assert(command(&f, BRIDGE_OP_BUS_TRACE, (const uint8_t *)"x", 1u, 1u) == BRIDGE_WHY_MALFORMED);
    assert(f.trace_calls == 1u);
    f.bridge.callbacks.handlers[BRIDGE_OP_BUS_TRACE] = NULL;
    assert(command(&f, BRIDGE_OP_BUS_TRACE, NULL, 0u, 2u) == BRIDGE_WHY_ABSENT);
    assert(f.trace_calls == 1u);
    f.bridge.callbacks.handlers[BRIDGE_OP_BUS_TRACE] = trace;

    /* The core relays variable binary data exactly; the host interprets the schema. */
    for (size_t i = 0u; i < sizeof(f.trace_data); ++i) {
        f.trace_data[i] = (uint8_t)(i * 13u);
    }
    const size_t lengths[] = {0u, 1u, BRIDGE_BUS_TRACE_HEADER_SIZE, 33u, BRIDGE_BUS_TRACE_MAX_SIZE};
    for (size_t i = 0u; i < ARRAY_SIZE(lengths); ++i) {
        f.trace_length = lengths[i];
        assert(command(&f, BRIDGE_OP_BUS_TRACE, NULL, 0u, 3u) == BRIDGE_DONE);
        assert(u16(f.output + 6) == lengths[i] + 1u);
        assert(f.output_len == lengths[i] + 11u);
        assert(memcmp(f.output + 9u, f.trace_data, lengths[i]) == 0);
    }
    f.trace_length = BRIDGE_BUS_TRACE_MAX_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_BUS_TRACE, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);
    assert(f.output_len == 12u);
    assert(f.bus_calls == 0u && f.stop_calls == 0u && !f.bridge.armed);

    init(&f);
    arm(&f, 100u);
    assert(command(&f, BRIDGE_OP_BUS_TRACE, NULL, 0u, 1000u) == BRIDGE_DONE);
    assert(command(&f, BRIDGE_OP_BUS_TRACE, NULL, 0u, 2099u) == BRIDGE_DONE);
    assert(f.bridge.armed && f.bridge.lease_started_ms == 100u);
    assert(f.bus_calls == 0u && f.stop_calls == 0u && f.trace_calls == 2u);
    bridge_tick(&f.bridge, 2100u);
    assert(!f.bridge.armed && f.stop_calls == 1u);
}

static void test_read_only_rc(void)
{
    fixture_t f;
    init(&f);
    assert(command(&f, BRIDGE_OP_RC, NULL, 0u, 0u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_RC) && f.output_len == 9u + BRIDGE_RC_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_RC_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i * 5u + 1u)); }
    assert(f.rc_calls == 1u && f.bus_calls == 0u && f.stop_calls == 0u);
    assert(command(&f, BRIDGE_OP_RC, (const uint8_t *)"x", 1u, 1u) == BRIDGE_WHY_MALFORMED);
    assert(f.rc_calls == 1u);
    f.bridge.callbacks.handlers[BRIDGE_OP_RC] = NULL; /* A build without the onboard receiver. */
    assert(command(&f, BRIDGE_OP_RC, NULL, 0u, 2u) == BRIDGE_WHY_ABSENT);
    f.bridge.callbacks.handlers[BRIDGE_OP_RC] = rc;
    f.rc_length = BRIDGE_RC_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_RC, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    f.rc_length = BRIDGE_RC_SIZE - 1u;
    assert(command(&f, BRIDGE_OP_RC, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);
    /* Reading the receiver neither renews nor needs the write lease. */
    init(&f);
    arm(&f, 100u);
    assert(command(&f, BRIDGE_OP_RC, NULL, 0u, 2099u) == BRIDGE_DONE);
    assert(f.bridge.armed && f.bridge.lease_started_ms == 100u);
    bridge_tick(&f.bridge, 2100u);
    assert(!f.bridge.armed && f.stop_calls == 1u);
}

static unsigned status_calls, debug_calls, bootloader_calls;
static size_t status_length, debug_length;
static bool bootloader_ok;

static bridge_reason_t status(SNAPSHOT_ARGS)
{
    (void)user;
    EMPTY_REQUEST();
    assert(capacity == BRIDGE_STATUS_SIZE);
    ++status_calls;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i * 3u + 2u); }
    *out_len = status_length;
    return BRIDGE_DONE;
}

static bridge_reason_t debug(SNAPSHOT_ARGS)
{
    (void)user;
    EMPTY_REQUEST();
    assert(capacity == BRIDGE_DEBUG_SIZE);
    ++debug_calls;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i * 5u + 3u); }
    *out_len = debug_length;
    return BRIDGE_DONE;
}

static bridge_reason_t bootloader(void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                                  size_t *out_len)
{
    (void)user; (void)request; (void)out; (void)out_len;
    assert(len == 4u && capacity == 0u); /* four bytes, the core checked; no reply data */
    ++bootloader_calls;
    return bootloader_ok ? BRIDGE_DONE : BRIDGE_WHY_WALKING;
}

static void test_status_and_bootloader(void)
{
    fixture_t f;
    init(&f);
    status_calls = bootloader_calls = 0u;
    status_length = BRIDGE_STATUS_SIZE;
    assert(command(&f, BRIDGE_OP_STATUS, NULL, 0u, 0u) == BRIDGE_WHY_ABSENT); /* no walker */
    f.bridge.callbacks.handlers[BRIDGE_OP_STATUS] = status;
    assert(command(&f, BRIDGE_OP_STATUS, NULL, 0u, 1u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_STATUS) && f.output_len == 9u + BRIDGE_STATUS_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_STATUS_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i * 3u + 2u)); }
    assert(status_calls == 1u && f.bus_calls == 0u && f.stop_calls == 0u);
    assert(command(&f, BRIDGE_OP_STATUS, (const uint8_t *)"x", 1u, 2u) == BRIDGE_WHY_MALFORMED);
    status_length = BRIDGE_STATUS_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_STATUS, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    status_length = BRIDGE_STATUS_SIZE - 1u;
    assert(command(&f, BRIDGE_OP_STATUS, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);

    /* DEBUG: the whole control cycle, passed through as STATUS is, and its own size. */
    debug_calls = 0u;
    debug_length = BRIDGE_DEBUG_SIZE;
    assert(command(&f, BRIDGE_OP_DEBUG, NULL, 0u, 4u) == BRIDGE_WHY_ABSENT); /* no walker */
    f.bridge.callbacks.handlers[BRIDGE_OP_DEBUG] = debug;
    assert(command(&f, BRIDGE_OP_DEBUG, NULL, 0u, 4u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_DEBUG) && f.output_len == 9u + BRIDGE_DEBUG_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_DEBUG_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i * 5u + 3u)); }
    assert(debug_calls == 1u && status_calls == 3u && f.bus_calls == 0u && f.stop_calls == 0u);
    assert(command(&f, BRIDGE_OP_DEBUG, (const uint8_t *)"x", 1u, 4u) == BRIDGE_WHY_MALFORMED);
    debug_length = BRIDGE_DEBUG_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_DEBUG, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);
    debug_length = BRIDGE_DEBUG_SIZE - 1u;
    assert(command(&f, BRIDGE_OP_DEBUG, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);
    debug_length = BRIDGE_DEBUG_SIZE;
    _Static_assert(BRIDGE_STATUS_SIZE + 11u <= 120u, "STATUS fits one Bluetooth notification (about 120 bytes)");

    /* BOOTLOADER's four bytes are the core's to check; the word (DFU!) and when are host.c's. */
    assert(command(&f, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU!", 4u, 5u) == BRIDGE_WHY_ABSENT);
    f.bridge.callbacks.handlers[BRIDGE_OP_BOOTLOADER] = bootloader;
    assert(command(&f, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU", 3u, 6u) == BRIDGE_WHY_MALFORMED);
    assert(bootloader_calls == 0u);
    bootloader_ok = false;
    assert(command(&f, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU!", 4u, 8u) == BRIDGE_WHY_WALKING);
    bootloader_ok = true;
    assert(command(&f, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU!", 4u, 9u) == BRIDGE_DONE && f.output_len == 11u);
    assert(bootloader_calls == 2u);
}

static unsigned models_calls;
static size_t models_length, models_request_len;
static bridge_reason_t models_status;

static bridge_reason_t models(void *user, const uint8_t *request, size_t len, uint8_t *out,
                              size_t capacity, size_t *out_len)
{
    (void)user;
    (void)request;
    assert(capacity == BRIDGE_MODELS_SIZE);
    ++models_calls;
    models_request_len = len;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i + 9u); }
    *out_len = models_length;
    return models_status;
}

static void test_models(void)
{
    fixture_t f;
    init(&f);
    models_calls = 0u;
    assert(command(&f, BRIDGE_OP_MODELS, NULL, 0u, 0u) == BRIDGE_WHY_ABSENT); /* not in this firmware */
    f.bridge.callbacks.handlers[BRIDGE_OP_MODELS] = models;
    models_length = BRIDGE_MODELS_SIZE;
    models_status = BRIDGE_DONE;
    assert(command(&f, BRIDGE_OP_MODELS, (const uint8_t *)"\x04", 1u, 1u) == BRIDGE_DONE);
    assert(models_request_len == 1u && f.output_len == 9u + BRIDGE_MODELS_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_MODELS_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i + 9u)); }
    /* A refusal carries no data. */
    models_status = BRIDGE_WHY_FLASH_BUSY;
    assert(command(&f, BRIDGE_OP_MODELS, NULL, 0u, 2u) == BRIDGE_WHY_FLASH_BUSY);
    assert(models_request_len == 0u && f.output_len == 12u);
    models_status = BRIDGE_DONE;
    models_length = BRIDGE_MODELS_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_MODELS, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    assert(models_calls == 3u && f.bus_calls == 0u && f.stop_calls == 0u);
}

static unsigned controls_calls;
static size_t controls_length, controls_request_len;

static bridge_reason_t controls(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                size_t capacity, size_t *out_len)
{
    (void)user;
    (void)request;
    assert(capacity == BRIDGE_SWITCHES_SIZE);
    ++controls_calls;
    controls_request_len = len;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i + 3u); }
    *out_len = controls_length;
    return BRIDGE_DONE;
}

/* SWITCHES goes to its own callback, with its own reply size. */
static void test_controls(void)
{
    fixture_t f;
    init(&f);
    controls_calls = models_calls = 0u;
    assert(command(&f, BRIDGE_OP_SWITCHES, NULL, 0u, 0u) == BRIDGE_WHY_ABSENT); /* not in this firmware */
    f.bridge.callbacks.handlers[BRIDGE_OP_MODELS] = models;
    assert(command(&f, BRIDGE_OP_SWITCHES, NULL, 0u, 1u) == BRIDGE_WHY_ABSENT && models_calls == 0u);
    f.bridge.callbacks.handlers[BRIDGE_OP_SWITCHES] = controls;
    controls_length = BRIDGE_SWITCHES_SIZE;
    assert(command(&f, BRIDGE_OP_SWITCHES, (const uint8_t *)"\x07\x06\x0a\x09", 4u, 2u) == BRIDGE_DONE);
    assert(controls_request_len == 4u && f.output_len == 9u + BRIDGE_SWITCHES_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_SWITCHES_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i + 3u)); }
    controls_length = BRIDGE_SWITCHES_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_SWITCHES, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    assert(controls_calls == 2u && models_calls == 0u && f.bus_calls == 0u && f.stop_calls == 0u);
}

static unsigned drive_calls;
static size_t drive_length, drive_request_len;

static bridge_reason_t drive(void *user, const uint8_t *request, size_t len, uint8_t *out,
                             size_t capacity, size_t *out_len)
{
    (void)user;
    (void)request;
    assert(capacity == BRIDGE_STATUS_SIZE); /* the reply is a STATUS */
    ++drive_calls;
    drive_request_len = len;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i + 5u); }
    *out_len = drive_length;
    return BRIDGE_DONE;
}

/* DRIVE goes to its own callback, with its own reply size, and never touches the bus. */
static void test_drive(void)
{
    fixture_t f;
    init(&f);
    drive_calls = controls_calls = 0u;
    assert(command(&f, BRIDGE_OP_DRIVE, NULL, 0u, 0u) == BRIDGE_WHY_ABSENT); /* not on this endpoint */
    f.bridge.callbacks.handlers[BRIDGE_OP_SWITCHES] = controls;
    assert(command(&f, BRIDGE_OP_DRIVE, NULL, 0u, 1u) == BRIDGE_WHY_ABSENT && controls_calls == 0u);
    f.bridge.callbacks.handlers[BRIDGE_OP_DRIVE] = drive;
    drive_length = BRIDGE_STATUS_SIZE;
    assert(command(&f, BRIDGE_OP_DRIVE, (const uint8_t *)"\x01\x64\x00\x9c", 4u, 2u) == BRIDGE_DONE);
    assert(drive_request_len == 4u && f.output_len == 9u + BRIDGE_STATUS_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_STATUS_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i + 5u)); }
    drive_length = BRIDGE_STATUS_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_DRIVE, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    assert(drive_calls == 2u && controls_calls == 0u && f.bus_calls == 0u && f.stop_calls == 0u && !f.bridge.armed);
}

static unsigned aux_port_calls;
static size_t aux_port_length, aux_port_request_len;

static bridge_reason_t aux_port(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                size_t capacity, size_t *out_len)
{
    (void)user;
    (void)request;
    assert(capacity == BRIDGE_AUX_PORT_SIZE);
    ++aux_port_calls;
    aux_port_request_len = len;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i + 7u); }
    *out_len = aux_port_length;
    return BRIDGE_DONE;
}

/* AUX_PORT goes to its own callback, with its own reply size, and never touches the bus. */
static void test_aux_port(void)
{
    fixture_t f;
    init(&f);
    aux_port_calls = drive_calls = 0u;
    assert(command(&f, BRIDGE_OP_AUX_PORT, NULL, 0u, 0u) == BRIDGE_WHY_ABSENT); /* not on this endpoint */
    f.bridge.callbacks.handlers[BRIDGE_OP_DRIVE] = drive;
    assert(command(&f, BRIDGE_OP_AUX_PORT, NULL, 0u, 1u) == BRIDGE_WHY_ABSENT && drive_calls == 0u);
    f.bridge.callbacks.handlers[BRIDGE_OP_AUX_PORT] = aux_port;
    aux_port_length = BRIDGE_AUX_PORT_SIZE;
    assert(command(&f, BRIDGE_OP_AUX_PORT, (const uint8_t *)"\x03\x00\xc2\x01\x00", 5u, 2u) == BRIDGE_DONE);
    assert(aux_port_request_len == 5u && f.output_len == 9u + BRIDGE_AUX_PORT_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_AUX_PORT_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i + 7u)); }
    aux_port_length = BRIDGE_AUX_PORT_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_AUX_PORT, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    assert(aux_port_calls == 2u && drive_calls == 0u && f.bus_calls == 0u && f.stop_calls == 0u && !f.bridge.armed);
}

static unsigned servo_info_calls;
static size_t servo_info_length;
static bridge_reason_t servo_info_status;

static bridge_reason_t servo_info(SNAPSHOT_ARGS)
{
    (void)user;
    EMPTY_REQUEST();
    assert(capacity == BRIDGE_SERVO_INFO_MAX_SIZE);
    ++servo_info_calls;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i * 11u + 5u); }
    *out_len = servo_info_length;
    return servo_info_status;
}

/* SERVO_INFO: an empty request, the handler's status and data passed through,
 * and nothing on the bus from the core itself. */
static void test_servo_info(void)
{
    fixture_t f;
    init(&f);
    servo_info_calls = 0u;
    servo_info_length = BRIDGE_SERVO_INFO_MAX_SIZE;
    servo_info_status = BRIDGE_DONE;
    assert(BRIDGE_SERVO_INFO_MAX_SIZE == 257u && BRIDGE_SERVO_INFO_MAX_SIZE <= BRIDGE_MAX_SERVO_REPLY);
    assert(command(&f, BRIDGE_OP_SERVO_INFO, NULL, 0u, 0u) == BRIDGE_WHY_ABSENT); /* not in this firmware */
    f.bridge.callbacks.handlers[BRIDGE_OP_SERVO_INFO] = servo_info;
    assert(command(&f, BRIDGE_OP_SERVO_INFO, NULL, 0u, 1u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_SERVO_INFO) && f.output_len == 9u + BRIDGE_SERVO_INFO_MAX_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_SERVO_INFO_MAX_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i * 11u + 5u)); }
    /* BUSY (the walker or a lease holds the bus) carries no data. */
    servo_info_status = BRIDGE_WHY_WALKING;
    assert(command(&f, BRIDGE_OP_SERVO_INFO, NULL, 0u, 2u) == BRIDGE_WHY_WALKING && f.output_len == 12u);
    servo_info_status = BRIDGE_DONE;
    assert(command(&f, BRIDGE_OP_SERVO_INFO, (const uint8_t *)"x", 1u, 3u) == BRIDGE_WHY_MALFORMED);
    servo_info_length = BRIDGE_SERVO_INFO_MAX_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_SERVO_INFO, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);
    assert(servo_info_calls == 3u && f.bus_calls == 0u && f.stop_calls == 0u);
}

static unsigned calibrate_calls;
static size_t calibrate_length, calibrate_request_len;
static bridge_reason_t calibrate_status;

static bridge_reason_t calibrate(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                 size_t capacity, size_t *out_len)
{
    (void)user;
    (void)request;
    assert(capacity == BRIDGE_CALIBRATE_MAX_SIZE);
    ++calibrate_calls;
    calibrate_request_len = len;
    for (size_t i = 0; i < capacity; ++i) { out[i] = (uint8_t)(i * 3u + 1u); }
    *out_len = calibrate_length;
    return calibrate_status;
}

/* CALIBRATE: its own callback and reply size, status and data passed
 * through, BUSY without data, and the core never on the bus for it. */
static void test_calibrate(void)
{
    fixture_t f;
    init(&f);
    calibrate_calls = models_calls = controls_calls = 0u;
    assert(BRIDGE_CALIBRATE_MAX_SIZE == 281u && BRIDGE_CALIBRATE_MAX_SIZE <= BRIDGE_MAX_SERVO_REPLY);
    assert(command(&f, BRIDGE_OP_CALIBRATE, (const uint8_t *)"\x00\x00", 2u, 0u) == BRIDGE_WHY_ABSENT); /* not here */
    f.bridge.callbacks.handlers[BRIDGE_OP_MODELS] = models;
    f.bridge.callbacks.handlers[BRIDGE_OP_SWITCHES] = controls;
    assert(command(&f, BRIDGE_OP_CALIBRATE, NULL, 0u, 1u) == BRIDGE_WHY_ABSENT && models_calls == 0u && controls_calls == 0u);
    f.bridge.callbacks.handlers[BRIDGE_OP_CALIBRATE] = calibrate;
    calibrate_length = BRIDGE_CALIBRATE_MAX_SIZE;
    calibrate_status = BRIDGE_DONE;
    assert(command(&f, BRIDGE_OP_CALIBRATE, (const uint8_t *)"\x00\x03", 2u, 2u) == BRIDGE_DONE);
    assert(calibrate_request_len == 2u && f.output[3] == (0x80u | BRIDGE_OP_CALIBRATE) && f.output_len == 9u + BRIDGE_CALIBRATE_MAX_SIZE + 2u);
    for (size_t i = 0; i < BRIDGE_CALIBRATE_MAX_SIZE; ++i) { assert(f.output[9u + i] == (uint8_t)(i * 3u + 1u)); }
    calibrate_status = BRIDGE_WHY_SAMPLING;
    assert(command(&f, BRIDGE_OP_CALIBRATE, (const uint8_t *)"\x01\xff\x7f\x00", 4u, 3u) == BRIDGE_WHY_SAMPLING && f.output_len == 12u);
    calibrate_status = BRIDGE_WHY_VALUE;
    assert(command(&f, BRIDGE_OP_CALIBRATE, NULL, 0u, 4u) == BRIDGE_WHY_VALUE && f.output_len == 12u);
    calibrate_status = BRIDGE_DONE;
    calibrate_length = BRIDGE_CALIBRATE_MAX_SIZE + 1u;
    assert(command(&f, BRIDGE_OP_CALIBRATE, NULL, 0u, 5u) == BRIDGE_WHY_INTERNAL);
    assert(calibrate_calls == 4u && models_calls == 0u && controls_calls == 0u && f.bus_calls == 0u && f.stop_calls == 0u);
}

static unsigned rx_bind_calls;
static bridge_reason_t rx_bind_status;

static bridge_reason_t rx_bind(SNAPSHOT_ARGS)
{
    (void)user; (void)out; (void)out_len;
    EMPTY_REQUEST();
    assert(capacity == 0u);
    ++rx_bind_calls;
    return rx_bind_status;
}

/* RX_BIND: an empty request, the callback's status without data,
 * BAD_COMMAND without a receiver, and the core never on the servo bus for it. */
static void test_rx_bind(void)
{
    fixture_t f;
    init(&f);
    rx_bind_calls = 0u;
    rx_bind_status = BRIDGE_DONE;
    assert(command(&f, BRIDGE_OP_RX_BIND, NULL, 0u, 0u) == BRIDGE_WHY_ABSENT); /* no receiver in this build */
    f.bridge.callbacks.handlers[BRIDGE_OP_RX_BIND] = rx_bind;
    assert(command(&f, BRIDGE_OP_RX_BIND, NULL, 0u, 1u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_RX_BIND) && f.output_len == 11u);
    rx_bind_status = BRIDGE_WHY_LEASED;
    assert(command(&f, BRIDGE_OP_RX_BIND, NULL, 0u, 2u) == BRIDGE_WHY_LEASED && f.output_len == 12u);
    rx_bind_status = BRIDGE_DONE;
    assert(command(&f, BRIDGE_OP_RX_BIND, (const uint8_t *)"x", 1u, 3u) == BRIDGE_WHY_MALFORMED);
    assert(rx_bind_calls == 2u && f.bus_calls == 0u && f.stop_calls == 0u);
}

static unsigned sound_calls;
static size_t sound_request_len;
static uint8_t sound_request[8];

static bridge_reason_t sound(void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                             size_t *out_len)
{
    (void)user;
    ++sound_calls;
    sound_request_len = len;
    memcpy(sound_request, request, len < sizeof(sound_request) ? len : sizeof(sound_request));
    assert(capacity == BRIDGE_SOUND_MAX_SIZE);
    out[0] = 0x7eu;
    out[1] = 0xefu;
    *out_len = 2u;
    return BRIDGE_DONE;
}

/* SOUND: the request reaches the callback unchanged and its bytes come
 * back; BAD_COMMAND without an audio board; never the servo bus. */
static void test_sound(void)
{
    fixture_t f;
    init(&f);
    sound_calls = 0u;
    const uint8_t play[] = {0x03u, 0x01u, 0x00u, 0x00u};
    assert(command(&f, BRIDGE_OP_SOUND, play, sizeof(play), 0u) == BRIDGE_WHY_ABSENT); /* no audio board in this build */
    f.bridge.callbacks.handlers[BRIDGE_OP_SOUND] = sound;
    assert(command(&f, BRIDGE_OP_SOUND, play, sizeof(play), 1u) == BRIDGE_DONE);
    assert(sound_request_len == 4u && memcmp(sound_request, play, 4u) == 0);
    assert(f.output_len == 13u && f.output[9] == 0x7eu && f.output[10] == 0xefu);
    assert(command(&f, BRIDGE_OP_SOUND, NULL, 0u, 2u) == BRIDGE_DONE && sound_request_len == 0u);
    assert(sound_calls == 2u && f.bus_calls == 0u && f.stop_calls == 0u);
}

/* The Bluetooth chip's MSP request, sent on UART1 every ~300 ms while no phone
 * is connected (2026-11-11): the parser drops it without a reply and stays in
 * step for the frames around it, also when a frame comes in pieces. */
static void test_bluetooth_msp_noise(void)
{
    static const uint8_t msp[] = {0x24u, 0x58u, 0x3cu, 0x00u, 0x02u, 0x00u, 0x00u, 0x00u, 0x8au};
    fixture_t f;
    init(&f);
    uint8_t bytes[BRIDGE_MAX_FRAME];
    const size_t len = frame(bytes, BRIDGE_OP_INFO, 0x55aau, NULL, 0u);
    for (unsigned round = 0; round < 50u; ++round) {
        bridge_feed(&f.bridge, msp, sizeof(msp), round * 300u);
        assert(f.output_calls == round);
        bridge_feed(&f.bridge, bytes, 3u, round * 300u);
        bridge_feed(&f.bridge, bytes + 3u, len - 3u, round * 300u + 1u);
        assert(f.output_calls == round + 1u && f.output[8] == BRIDGE_OK && u16(f.output + 4) == 0x55aau);
    }
    for (unsigned i = 0; i < 100u; ++i) { bridge_feed(&f.bridge, msp, sizeof(msp), 20000u + i * 300u); }
    assert(f.output_calls == 50u && f.bridge.input_len == 0u && f.bridge.frames_rejected == 0u);
    assert(f.bridge.frames_received == 50u && f.bus_calls == 0u && f.stop_calls == 0u);
}

static void test_read_only_imu(void)
{
    fixture_t f;
    init(&f);
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 0u) == BRIDGE_DONE);
    assert(f.output[3] == (0x80u | BRIDGE_OP_IMU) && f.output_len == 51u);
    for (size_t i = 0; i < 40u; ++i) { assert(f.output[9u + i] == (uint8_t)(i * 7u)); }
    assert(f.imu_calls == 1u && f.bus_calls == 0u && f.stop_calls == 0u);
    assert(command(&f, BRIDGE_OP_IMU, (const uint8_t *)"x", 1u, 1u) == BRIDGE_WHY_MALFORMED);
    assert(f.imu_calls == 1u);
    f.bridge.callbacks.handlers[BRIDGE_OP_IMU] = NULL;
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 2u) == BRIDGE_WHY_ABSENT);
    f.bridge.callbacks.handlers[BRIDGE_OP_IMU] = imu;
    f.imu_length = 41u;
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 3u) == BRIDGE_WHY_INTERNAL);
    f.imu_length = 39u;
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 4u) == BRIDGE_WHY_INTERNAL);
    init(&f);
    arm(&f, 100u);
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 2099u) == BRIDGE_DONE);
    assert(f.bridge.armed && f.bridge.lease_started_ms == 100u);
    assert(f.bus_calls == 0u && f.stop_calls == 0u);
    bridge_tick(&f.bridge, 2100u);
    assert(!f.bridge.armed && f.stop_calls == 1u);
}

static void test_calibrated_goal_window(void)
{
    fixture_t f;
    init(&f);
    arm(&f, 10u);
    const uint8_t low[] = {42u, 0xe8u, 3u, 0u, 0u, 0u, 0u};        /* 1000 */
    const uint8_t high[] = {42u, 0xb8u, 0x0bu, 0u, 0u, 0u, 0u};    /* 3000 */
    const uint8_t below[] = {42u, 0xe7u, 3u, 0u, 0u, 0u, 0u};      /* 999 */
    const uint8_t above[] = {42u, 0xb9u, 0x0bu, 0u, 0u, 0u, 0u};   /* 3001 */
    const uint8_t plain_max[] = {42u, 0xffu, 0x0fu, 0u, 0u, 0u, 0u}; /* 4095 */
    const uint8_t sign_bit[] = {42u, 0x10u, 0x80u, 0u, 0u, 0u, 0u};  /* -16 */
    assert(exchange(&f, 10u, 3u, low, sizeof(low), true, 20u) == BRIDGE_DONE);
    assert(exchange(&f, 10u, 3u, high, sizeof(high), true, 20u) == BRIDGE_DONE);
    const unsigned calls = f.bus_calls;
    assert(exchange(&f, 10u, 3u, below, sizeof(below), true, 21u) == BRIDGE_WHY_VALUE);
    assert(exchange(&f, 10u, 3u, above, sizeof(above), true, 21u) == BRIDGE_WHY_VALUE);
    assert(exchange(&f, 10u, 3u, sign_bit, sizeof(sign_bit), true, 21u) == BRIDGE_WHY_VALUE);
    assert(exchange(&f, 254u, 3u, low, sizeof(low), false, 21u) == BRIDGE_WHY_VALUE);
    /* One out-of-window entry rejects the whole sync write; ID20 -> 1499. */
    const uint8_t sync_mixed[] = {42u, 6u, 10u, 0xe8u, 3u, 0u, 0u, 0u, 0u,
                                  20u, 0xdbu, 5u, 0u, 0u, 0u, 0u};
    assert(exchange(&f, 254u, 0x83u, sync_mixed, sizeof(sync_mixed), false, 21u) == BRIDGE_WHY_VALUE);
    assert(f.bus_calls == calls && f.bridge.armed);
    /* Uncalibrated IDs keep the plain 0..4095 goal range. */
    assert(exchange(&f, 50u, 3u, plain_max, sizeof(plain_max), true, 22u) == BRIDGE_DONE);
    assert(exchange(&f, 50u, 3u, sign_bit, sizeof(sign_bit), true, 23u) == BRIDGE_WHY_VALUE);

    assert(f.bridge.lease_started_ms == 22u && f.bus_calls == calls + 1u);
    /* The table itself is CALIBRATE's read 0 (test_calib.c); the command that also sent it is gone
     *, and nothing past the last number is a command. */
    assert(command(&f, BRIDGE_COMMAND_COUNT, NULL, 0u, 30u) == BRIDGE_WHY_ABSENT);

    /* A stored calibration in force: its windows and values, then the compiled ones again. */
    const joint_limit_t stored[] = {{10u, -1, 2100u, 1200u, 2900u}, {20u, 1, 2000u, 1500u, 2500u}};
    joint_limits_use(stored, 2u, 20261111u);
    assert(exchange(&f, 10u, 3u, low, sizeof(low), true, 24u) == BRIDGE_WHY_VALUE);
    const uint8_t inside[] = {42u, 0xb0u, 4u, 0u, 0u, 0u, 0u}; /* 1200 */
    assert(exchange(&f, 10u, 3u, inside, sizeof(inside), true, 25u) == BRIDGE_DONE);
    joint_limits_use(NULL, 0u, 0u);
    assert(exchange(&f, 10u, 3u, low, sizeof(low), true, 26u) == BRIDGE_DONE);
}

/* BUILD_INFO: the image's own text in chunks of at most BRIDGE_BUILD_INFO_CHUNK bytes. */
static void test_build_info(void)
{
    fixture_t f;
    init(&f);
    const size_t total = duck_build_info_len;
    assert(total == strlen(duck_build_info) && total > BRIDGE_BUILD_INFO_CHUNK);
    char text[2048];
    assert(total <= sizeof(text));
    size_t got = 0u;
    unsigned replies = 0u;
    uint32_t now = 0u;
    while (got < total) {
        const uint8_t offset[2] = {(uint8_t)got, (uint8_t)(got >> 8)};
        /* the first request is empty: it reads from the start */
        assert(command(&f, BRIDGE_OP_BUILD_INFO, got ? offset : NULL, got ? 2u : 0u, now++) == BRIDGE_DONE);
        const uint8_t *data = f.output + 9;
        const size_t n = (size_t)u16(f.output + 6) - 1u - BRIDGE_BUILD_INFO_HEADER_SIZE;
        assert(data[0] == BRIDGE_BUILD_INFO_VERSION && u16(data + 1) == total && u16(data + 3) == got);
        assert(n > 0u && n <= BRIDGE_BUILD_INFO_CHUNK && got + n <= total);
        memcpy(text + got, data + BRIDGE_BUILD_INFO_HEADER_SIZE, n);
        got += n;
        ++replies;
    }
    assert(replies == (total + BRIDGE_BUILD_INFO_CHUNK - 1u) / BRIDGE_BUILD_INFO_CHUNK);
    assert(memcmp(text, duck_build_info, total) == 0);
    /* At the end: an empty chunk. Past it, or a malformed request: refused. */
    const uint8_t end[2] = {(uint8_t)total, (uint8_t)(total >> 8)};
    assert(command(&f, BRIDGE_OP_BUILD_INFO, end, 2u, now++) == BRIDGE_DONE);
    assert(u16(f.output + 6) == 1u + BRIDGE_BUILD_INFO_HEADER_SIZE);
    const uint8_t past[2] = {(uint8_t)(total + 1u), (uint8_t)((total + 1u) >> 8)};
    assert(command(&f, BRIDGE_OP_BUILD_INFO, past, 2u, now++) == BRIDGE_WHY_VALUE);
    assert(command(&f, BRIDGE_OP_BUILD_INFO, (const uint8_t *)"x", 1u, now++) == BRIDGE_WHY_MALFORMED);
    assert(command(&f, BRIDGE_OP_BUILD_INFO, (const uint8_t *)"xyz", 3u, now++) == BRIDGE_WHY_MALFORMED);
    assert(f.bus_calls == 0u && f.stop_calls == 0u);
}

/* The order in which the core checks a frame (docs/protocol.md section 4): the endpoint's
 * own (admit), whether the board has the command, the request's length, whether the duck can take it
 * now (taken, given the request), then the command. A refusal is answered alone; nothing after it runs. */
static unsigned admit_calls, taken_calls;
static uint8_t taken_opcode;
static size_t taken_len;
static bridge_reason_t admit_why, taken_why;
static bridge_reason_t fake_admit(void *user, uint8_t opcode)
{
    (void)user; (void)opcode;
    ++admit_calls;
    return admit_why;
}
static bridge_reason_t fake_taken(void *user, uint8_t opcode, const uint8_t *request, size_t len)
{
    (void)user; (void)request;
    ++taken_calls;
    taken_opcode = opcode;
    taken_len = len;
    return taken_why;
}

static void test_order(void)
{
    fixture_t f;
    init(&f);
    f.bridge.callbacks.admit = fake_admit;
    f.bridge.callbacks.taken = fake_taken;
    admit_calls = taken_calls = 0u;
    /* admit first, for any number, one the board does not have too */
    admit_why = BRIDGE_WHY_LINK_RESET;
    taken_why = BRIDGE_WHY_WALKING;
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 1u) == BRIDGE_WHY_LINK_RESET && admit_calls == 1u);
    assert(command(&f, 100u, NULL, 0u, 1u) == BRIDGE_WHY_LINK_RESET && taken_calls == 0u && f.imu_calls == 0u);
    admit_why = BRIDGE_DONE;
    /* a command the board does not have, a length wrong for the command: never asked about */
    assert(command(&f, BRIDGE_OP_MODELS, NULL, 0u, 2u) == BRIDGE_WHY_ABSENT);
    assert(command(&f, BRIDGE_OP_ARM, (const uint8_t *)"ARM", 3u, 3u) == BRIDGE_WHY_MALFORMED);
    assert(command(&f, BRIDGE_OP_IMU, (const uint8_t *)"x", 1u, 3u) == BRIDGE_WHY_MALFORMED && taken_calls == 0u);
    /* then taken, with the request; its no stops the core's own commands and the handlers' alike */
    assert(command(&f, BRIDGE_OP_ARM, (const uint8_t *)"ARM?", 4u, 4u) == BRIDGE_WHY_WALKING && !f.bridge.armed);
    assert(taken_calls == 1u && taken_opcode == BRIDGE_OP_ARM && taken_len == 4u);
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 5u) == BRIDGE_WHY_WALKING && taken_calls == 2u && f.imu_calls == 0u);
    /* its yes, and the command checks what it checks */
    taken_why = BRIDGE_DONE;
    assert(command(&f, BRIDGE_OP_ARM, (const uint8_t *)"ARM?", 4u, 6u) == BRIDGE_WHY_VALUE && taken_calls == 3u);
    assert(command(&f, BRIDGE_OP_IMU, NULL, 0u, 7u) == BRIDGE_DONE && f.imu_calls == 1u);
    assert(admit_calls == 9u && f.bus_calls == 0u && f.stop_calls == 0u);
}

static void test_transport_streams_do_not_merge(void)
{
    fixture_t usb, uart;
    init(&usb);
    init(&uart);
    uint8_t first[BRIDGE_MAX_FRAME], second[BRIDGE_MAX_FRAME];
    size_t a = frame(first, BRIDGE_OP_INFO, 0x101u, NULL, 0u);
    size_t b = frame(second, BRIDGE_OP_INFO, 0x202u, NULL, 0u);
    bridge_feed(&usb.bridge, first, 5u, 0u);
    bridge_feed(&uart.bridge, first + 5u, a - 5u, 0u);
    assert(usb.output_calls == 0u && uart.output_calls == 0u);
    bridge_feed(&uart.bridge, second, b, 1u);
    assert(uart.output_calls == 1u && usb.output_calls == 0u);
    assert(u16(uart.output + 4u) == 0x202u);
    bridge_feed(&usb.bridge, first + 5u, a - 5u, 2u);
    assert(usb.output_calls == 1u && uart.output_calls == 1u);
    assert(u16(usb.output + 4u) == 0x101u);

    /* One endpoint reset drops only its own pending frame. */
    bridge_feed(&usb.bridge, first, 5u, 3u);
    bridge_feed(&uart.bridge, second, 5u, 3u);
    bridge_transport_reset(&usb.bridge, 4u);
    bridge_feed(&usb.bridge, first + 5u, a - 5u, 4u);
    bridge_feed(&uart.bridge, second + 5u, b - 5u, 4u);
    assert(usb.output_calls == 1u && uart.output_calls == 2u);
    assert(exchange(&usb, 22u, 1u, NULL, 0u, true, 5u) == BRIDGE_DONE);
    const uint8_t read[] = {56u, 2u};
    assert(exchange(&uart, 22u, 2u, read, sizeof(read), true, 6u) == BRIDGE_DONE);
    assert(usb.bus_calls == 1u && uart.bus_calls == 1u);
}

/* INFO: who the board is, and the command table. The table and BAD_COMMAND are one
 * answer: every command number, asked for real, is refused as unknown exactly when its place in
 * the table is 0 or past the table's end. */
static void info_table(fixture_t *f, uint8_t table[BRIDGE_COMMAND_COUNT], uint32_t now)
{
    assert(command(f, BRIDGE_OP_INFO, NULL, 0u, now) == BRIDGE_DONE);
    const uint8_t *info = f->output + 9;
    assert(f->output_len == 9u + BRIDGE_INFO_HEAD_SIZE + BRIDGE_COMMAND_COUNT + 2u);
    assert(info[0] == BRIDGE_INFO_VERSION && info[1] == BRIDGE_INFO_HEAD_SIZE && info[2] == BRIDGE_COMMAND_COUNT);
    memcpy(table, info + info[1], info[2]);
}

static void check_table_against_replies(fixture_t *f, const uint8_t table[BRIDGE_COMMAND_COUNT])
{
    for (unsigned opcode = 0u; opcode < 256u; ++opcode) {
        const bool listed = opcode < BRIDGE_COMMAND_COUNT && table[opcode] != 0u;
        if (opcode >= 0x80u) { /* a reply's number: no command, and no answer */
            assert(!listed);
            command_unanswered(f, (uint8_t)opcode, NULL, 0u, 1000u + opcode);
            continue;
        }
        const bridge_reason_t why = command(f, (uint8_t)opcode, NULL, 0u, 1000u + opcode);
        if ((bridge_status_of(why) != BRIDGE_NO_COMMAND) != listed) {
            fprintf(stderr, "opcode %u: the table says %s, the reply's reason is %d\n", opcode,
                    listed ? "there" : "not there", (int)why);
            assert(false);
        }
        /* A command the board does not have is not there whatever comes with it. */
        if (!listed) {
            assert(bridge_status_of(command(f, (uint8_t)opcode, (const uint8_t *)"x", 1u, 1000u + opcode)) == BRIDGE_NO_COMMAND);
        }
    }
}

/* the bytes of a failure, the kind each range of reasons belongs to, and the frames
 * that look like replies. The numbers are the protocol: tools and the configurator hold the same. */
static void test_failures_and_reply_frames(void)
{
    fixture_t f;
    init(&f);
    /* KEEPALIVE without a lease: NOT_NOW (4), NOT_ARMED (66), nothing after them. */
    assert(command(&f, BRIDGE_OP_KEEPALIVE, NULL, 0u, 0u) == BRIDGE_WHY_NOT_ARMED);
    assert(u16(f.output + 6) == 2u && f.output[8] == 4u && f.output[9] == 66u && f.output_len == 12u);
    /* A success is still 0 and the data. */
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 0u) == BRIDGE_DONE && f.output[8] == 0u && f.output[9] == BRIDGE_INFO_VERSION);
    _Static_assert(BRIDGE_OK == 0 && BRIDGE_BAD_FRAME == 1 && BRIDGE_NO_COMMAND == 2 && BRIDGE_BAD_REQUEST == 3 &&
                   BRIDGE_NOT_NOW == 4 && BRIDGE_FAILED == 5, "the kinds' numbers");
    /* each kind's range from where it always started, the numbers in it without gaps. */
    _Static_assert(BRIDGE_WHY_FRAME == 1 && BRIDGE_WHY_ABSENT == 16 && BRIDGE_WHY_MALFORMED == 32 &&
                   BRIDGE_WHY_MODEL_KIND == 36 && BRIDGE_WHY_WALKING == 64 && BRIDGE_WHY_SOUND_FULL == 70 &&
                   BRIDGE_WHY_INTERNAL == 96 && BRIDGE_WHY_SERVO_REPLY == 100 && BRIDGE_WHY_FLASH == 102 &&
                   BRIDGE_WHY_CAPTURE_TORQUE == 103 && BRIDGE_WHY_CANCELLED == 115, "the reasons' numbers");
    for (unsigned why = 0u; why < 256u; ++why) {
        const bridge_status_t kind = bridge_status_of((bridge_reason_t)why);
        assert(kind == (why == 0u ? BRIDGE_OK : why < 16u ? BRIDGE_BAD_FRAME : why < 32u ? BRIDGE_NO_COMMAND
                        : why < 64u ? BRIDGE_BAD_REQUEST : why < 96u ? BRIDGE_NOT_NOW : BRIDGE_FAILED));
    }

    /* An EXCHANGE that fails keeps what the servos sent, after the two bytes. */
    const uint8_t read[] = {56u, 2u};
    f.auto_reply = false;
    f.next_reply[0] = 0xffu; f.next_reply[1] = 0xffu; f.next_reply[2] = 10u;
    f.next_reply_len = 3u; /* half a status packet */
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 1u) == BRIDGE_WHY_SERVO_REPLY);
    assert(f.output_len == 12u + 3u && f.output[8] == BRIDGE_FAILED && f.output[10] == 0xffu && f.output[12] == 10u);
    /* As many as the buffer holds still fit a frame: two bytes of failure leave room for 510. */
    f.next_reply_len = BRIDGE_MAX_SERVO_REPLY;
    memset(f.next_reply, 0x55, sizeof(f.next_reply));
    assert(exchange(&f, 10u, 2u, read, sizeof(read), true, 2u) == BRIDGE_WHY_SERVO_REPLY);
    assert(u16(f.output + 6) == BRIDGE_MAX_PAYLOAD && f.output_len == BRIDGE_MAX_FRAME && f.output[10] == 0x55u);

    /* A frame whose number has the reply bit gets no answer, valid or not: the board's own reply
     * sent back to it, a reply-like frame with a wrong CRC, one with an impossible header. An
     * echoing peer cannot make the two answer each other. */
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 3u) == BRIDGE_DONE);
    uint8_t echo[BRIDGE_MAX_FRAME];
    const size_t echo_len = f.output_len;
    memcpy(echo, f.output, echo_len);
    unsigned before = f.output_calls;
    const uint32_t rejected = f.bridge.frames_rejected;
    bridge_feed(&f.bridge, echo, echo_len, 4u);
    assert(f.output_calls == before && f.bridge.input_len == 0u && f.bridge.frames_rejected == rejected + 1u);
    echo[echo_len - 1u] ^= 1u;
    bridge_feed(&f.bridge, echo, echo_len, 5u);
    assert(f.output_calls == before);
    const uint8_t reply_header[8] = {BRIDGE_MAGIC0, BRIDGE_MAGIC1, 2u, 0x81u, 0u, 0u, 0u, 0u};
    bridge_feed(&f.bridge, reply_header, sizeof(reply_header), 6u);
    assert(f.output_calls == before);
    /* And a request right after them is answered as usual. */
    bridge_transport_reset(&f.bridge, 7u);
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 8u) == BRIDGE_DONE && f.output_calls == before + 1u);
}

static void test_info(void)
{
    fixture_t f;
    init(&f);
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 5u) == BRIDGE_DONE);
    const uint8_t *info = f.output + 9;
    assert(f.output_len == 9u + 62u + 2u && BRIDGE_INFO_HEAD_SIZE == 40u && BRIDGE_COMMAND_COUNT == 22u);
    assert(info[0] == 1u && info[1] == 40u && info[2] == 22u); /* every command version 1 until the release */
    assert(info[3] == 0x14u); /* this boot's reset flags, as the board gave them */
    /* The image, as tests/build_info_fixture.c has it: 1.2.3-dev, uncommitted changes, commit 01234567. */
    assert(info[4] == 1u && info[5] == 2u && info[6] == 3u);
    assert(info[7] == (DUCK_BUILD_DEV | DUCK_BUILD_DIRTY));
    assert(info[8] == 0x01u && info[9] == 0x23u && info[10] == 0x45u && info[11] == 0x67u);
    /* The chip's unique ID as the board gave it. */
    for (unsigned i = 0u; i < BRIDGE_INFO_SERIAL_SIZE; ++i) { assert(info[12u + i] == 0xa0u + i); }
    /* The board's name, zero-padded. */
    assert(memcmp(info + 24, "test-board\0\0\0\0\0\0", BRIDGE_INFO_BOARD_SIZE) == 0);

    /* The table with what init() gives the core: the four snapshots, none of the optional parts. */
    static const uint8_t bare[BRIDGE_COMMAND_COUNT] = {
        [BRIDGE_OP_INFO] = 1u, [BRIDGE_OP_EXCHANGE] = 1u, [BRIDGE_OP_ARM] = 1u, [BRIDGE_OP_KEEPALIVE] = 1u,
        [BRIDGE_OP_DISARM] = 1u, [BRIDGE_OP_BUS_DIAGNOSTICS] = 1u, [BRIDGE_OP_BUS_TRACE] = 1u,
        [BRIDGE_OP_IMU] = 1u, [BRIDGE_OP_RC] = 1u, [BRIDGE_OP_BUILD_INFO] = 1u,
    };
    assert(memcmp(info + 40, bare, sizeof(bare)) == 0);
    uint8_t table[BRIDGE_COMMAND_COUNT];
    info_table(&f, table, 6u);
    check_table_against_replies(&f, table);

    /* Nothing in it changes during the boot: a lease, time, other requests leave it as it was. */
    init(&f);
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 90u) == BRIDGE_DONE);
    uint8_t before[9u + BRIDGE_INFO_HEAD_SIZE + BRIDGE_COMMAND_COUNT];
    memcpy(before, f.output, sizeof(before));
    arm(&f, 100u);
    assert(command(&f, BRIDGE_OP_INFO, NULL, 0u, 350u) == BRIDGE_DONE);
    assert(memcmp(f.output + 8, before + 8, sizeof(before) - 8u) == 0);

    /* Every part there: only 0 stays empty (the numbers have no gaps in this protocol), and each version
     * is the header's. */
    init(&f);
    status_length = BRIDGE_STATUS_SIZE;
    debug_length = BRIDGE_DEBUG_SIZE;
    f.bridge.callbacks.handlers[BRIDGE_OP_STATUS] = status;
    f.bridge.callbacks.handlers[BRIDGE_OP_DEBUG] = debug;
    f.bridge.callbacks.handlers[BRIDGE_OP_BOOTLOADER] = bootloader;
    f.bridge.callbacks.handlers[BRIDGE_OP_MODELS] = models;
    f.bridge.callbacks.handlers[BRIDGE_OP_SWITCHES] = controls;
    f.bridge.callbacks.handlers[BRIDGE_OP_SERVO_INFO] = servo_info;
    f.bridge.callbacks.handlers[BRIDGE_OP_CALIBRATE] = calibrate;
    f.bridge.callbacks.handlers[BRIDGE_OP_RX_BIND] = rx_bind;
    f.bridge.callbacks.handlers[BRIDGE_OP_SOUND] = sound;
    f.bridge.callbacks.handlers[BRIDGE_OP_DRIVE] = drive;
    f.bridge.callbacks.handlers[BRIDGE_OP_AUX_PORT] = aux_port;
    /* reads 1-9, settings 10-11, done at once 12-14, slow 15-16, sent again and again 17-19,
     * passed on 20-21; INFO 1 and BOOTLOADER 12 as always. */
    static const uint8_t full[BRIDGE_COMMAND_COUNT] = {
        0u, BRIDGE_INFO_VERSION, BRIDGE_STATUS_VERSION, BRIDGE_DEBUG_VERSION, BRIDGE_BUILD_INFO_VERSION,
        BRIDGE_IMU_VERSION, BRIDGE_RC_VERSION, BRIDGE_SERVO_INFO_VERSION, BRIDGE_BUS_DIAGNOSTICS_VERSION,
        BRIDGE_BUS_TRACE_VERSION,
        BRIDGE_SWITCHES_VERSION, BRIDGE_AUX_PORT_VERSION,
        BRIDGE_BOOTLOADER_VERSION, BRIDGE_DISARM_VERSION, BRIDGE_RX_BIND_VERSION,
        BRIDGE_MODELS_VERSION, BRIDGE_CALIBRATE_VERSION,
        BRIDGE_ARM_VERSION, BRIDGE_KEEPALIVE_VERSION, BRIDGE_DRIVE_VERSION,
        BRIDGE_EXCHANGE_VERSION, BRIDGE_SOUND_VERSION,
    };
    _Static_assert(BRIDGE_OP_INFO == 1 && BRIDGE_OP_BOOTLOADER == 12 && BRIDGE_COMMAND_COUNT == 22u,
                   "INFO and BOOTLOADER keep their numbers: any host can tell a firmware and send it to DFU");
    info_table(&f, table, 7u);
    assert(memcmp(table, full, sizeof(full)) == 0);
    for (unsigned opcode = 1u; opcode < BRIDGE_COMMAND_COUNT; ++opcode) { assert(table[opcode] != 0u); }
    check_table_against_replies(&f, table);

    /* One part taken away is one place emptied, and that command refused. */
    f.bridge.callbacks.handlers[BRIDGE_OP_SOUND] = NULL;
    info_table(&f, table, 8u);
    assert(table[BRIDGE_OP_SOUND] == 0u && table[BRIDGE_OP_DRIVE] == BRIDGE_DRIVE_VERSION);
    check_table_against_replies(&f, table);
}

int main(void)
{
    test_crc_and_stream();
    test_info();
    test_commands();
    test_read_only_and_write_allowlist();
    test_offset_write();
    test_malformed_requests();
    test_reply_validation();
    test_lease_and_failures();
    test_random_stream_bounds();
    test_incomplete_frame_timeout();
    test_read_only_diagnostics();
    test_read_only_trace();
    test_read_only_imu();
    test_models();
    test_controls();
    test_drive();
    test_aux_port();
    test_servo_info();
    test_calibrate();
    test_rx_bind();
    test_sound();
    test_bluetooth_msp_noise();
    test_read_only_rc();
    test_status_and_bootloader();
    test_failures_and_reply_frames();
    test_build_info();
    test_calibrated_goal_window();
    test_transport_streams_do_not_merge();
    test_order();
    puts("bridge: all protocol, framing, safety, timing and reply-validation tests passed");
    return 0;
}
