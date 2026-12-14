/* The three host endpoints (src/protocol/host.c) as the firmware wires them, with the real bridge
 * core, walker, skill models, calibration and sounds (src/control/sound.c) behind them and a scripted board. All three may ask
 * the same: every request there is must really work on each of them , and
 * the servo bus is one owner's at a time, the walker's or one endpoint's. */
#include "attitude.h"
#include "aux_port.h"
#include "host.h"
#include "factory_audio_ids.h"
#include "joint_limits.h"
#include "actions.h"
#include "servo_io.h"
#include "settings.h"
#include "skill_models.h"
#include "sound.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

enum { USB = 0, UART7 = 1, PHONE = 2, ENDPOINTS = 3 };
static const char *const endpoint_name[ENDPOINTS] = {"USB", "UART7", "phone"};

/* A byte link: what the host sent waits in rx, the replies collect in tx. */
typedef struct {
    uint8_t rx[1200], tx[1200];
    size_t rx_len, rx_pos, tx_len;
    bool reset;
} port_t;
static port_t ports[ENDPOINTS];

static bool port_emit(port_t *p, const uint8_t *bytes, size_t len)
{
    assert(p->tx_len + len <= sizeof(p->tx));
    memcpy(p->tx + p->tx_len, bytes, len);
    p->tx_len += len;
    return true;
}
static bool port_read(port_t *p, uint8_t *byte)
{
    if (p->rx_pos == p->rx_len) { return false; }
    *byte = p->rx[p->rx_pos++];
    return true;
}
static bool port_take_reset(port_t *p)
{
    const bool was = p->reset;
    p->reset = false;
    return was;
}
#define PORT(n)                                                                                              \
    static uint32_t epoch##n(void) { return 0u; }                                                            \
    static bool emit##n(void *user, const uint8_t *b, size_t len) { (void)user; return port_emit(&ports[n], b, len); } \
    static bool read##n(uint8_t *byte) { return port_read(&ports[n], byte); }                                \
    static size_t free##n(void) { return 4096u; }                                                            \
    static bool reset##n(void) { return port_take_reset(&ports[n]); }                                        \
    static const host_port_t port##n = {epoch##n, NULL, BRIDGE_DIAG_UART_SESSION_CHANGED,                    \
                                        emit##n, read##n, free##n, reset##n};
PORT(0)
PORT(1)
PORT(2)

/* The board: a clock, a servo bus that answers every packet with a status packet, and counters. */
static uint32_t now;
static unsigned bus_calls, torque_offs, servo_infos, binds, sounds, limps;
static uint8_t last_packet[64];
static size_t last_packet_len;

static uint32_t board_now(void) { return now; }
static bool usb_open;
static bool board_usb_open(void) { return usb_open; }
static bridge_reason_t board_bus(void *link, const uint8_t *tx, size_t tx_len, uint8_t *rx, size_t capacity,
                                 size_t *rx_len, uint16_t timeout_ms, bool expect_reply)
{
    (void)timeout_ms;
    assert(link != NULL && tx_len <= sizeof(last_packet));
    ++bus_calls;
    memcpy(last_packet, tx, tx_len);
    last_packet_len = tx_len;
    *rx_len = 0u;
    if (expect_reply) {
        assert(capacity >= 6u);
        const uint8_t reply[6] = {0xffu, 0xffu, tx[2], 2u, 0u, (uint8_t)~(tx[2] + 2u)};
        memcpy(rx, reply, sizeof(reply));
        *rx_len = sizeof(reply);
    }
    return BRIDGE_DONE;
}
static bool board_stop(void *user) { (void)user; ++torque_offs; return true; }
static size_t snapshot(uint8_t *out, size_t capacity, size_t size)
{
    assert(capacity >= size);
    memset(out, 0, size);
    return size;
}
static size_t board_diag(void *user, uint8_t *out, size_t capacity) { (void)user; return snapshot(out, capacity, BRIDGE_BUS_DIAGNOSTICS_SIZE); }
static size_t board_trace_(void *user, uint8_t *out, size_t capacity) { (void)user; return snapshot(out, capacity, BRIDGE_BUS_TRACE_HEADER_SIZE); }
static size_t board_imu_(void *user, uint8_t *out, size_t capacity) { (void)user; return snapshot(out, capacity, BRIDGE_IMU_SIZE); }
static size_t board_rc_(void *user, uint8_t *out, size_t capacity) { (void)user; return snapshot(out, capacity, BRIDGE_RC_SIZE); }
static size_t board_servos(uint8_t *out) { ++servo_infos; memset(out, 0, SERVO_INFO_SIZE); return SERVO_INFO_SIZE; }
static bool board_bind(const uint8_t *bytes, size_t len) { (void)bytes; assert(len == 9u); ++binds; return true; }
static uint8_t sound_frame[10];
static bool board_sound(const uint8_t *bytes, size_t len, bool swap)
{
    (void)swap;
    assert(len <= sizeof(sound_frame));
    memcpy(sound_frame, bytes, len);
    ++sounds;
    return true;
}
static size_t board_heard(uint8_t *out, size_t capacity) { (void)out; (void)capacity; return 0u; }
/* As main.c's: the clock, and the stored models' part from the real skill models. */
static void board_status(status_board_t *board) { board->now_ms = now; skill_models_status(board); }

/* The external flash. Absent, it never answers: every slot reads as "no flash", which is all most
 * requests here need. Present, it is a 1 MiB chip that keeps what was written across a restart,
 * for the settings (test_model_store.c has the chip with its faults). */
#define CHIP_BYTES (1u << 21) /* three slots of 512 KiB: slots 3 and up, the walk model's too, are past it */
#define CHIP_SETTINGS (CHIP_BYTES - 4096u) /* the settings log: the chip's last sector */
static uint8_t chip[CHIP_BYTES];
static bool chip_present, chip_write_enabled;
static uint32_t chip_address(const uint8_t *cmd) { return (uint32_t)cmd[1] << 16 | (uint32_t)cmd[2] << 8 | cmd[3]; }
static bool chip_transfer(void *u, const uint8_t *cmd, size_t cmd_len, const uint8_t *tx, uint8_t *rx, size_t len)
{
    (void)u;
    if (!chip_present) { return false; }
    assert(cmd_len >= 1u);
    switch (cmd[0]) {
    case 0x9f: /* JEDEC ID: 2^20 bytes */
        assert(len == 3u);
        rx[0] = 0xefu; rx[1] = 0x40u; rx[2] = 0x15u;
        return true;
    case 0x05: /* status: never busy */
        assert(len == 1u);
        rx[0] = chip_write_enabled ? 2u : 0u;
        return true;
    case 0x06:
        chip_write_enabled = true;
        return true;
    case 0x20:
    case 0xd8: { /* erase a sector, a block */
        const uint32_t size = cmd[0] == 0x20 ? 4096u : 65536u, a = chip_address(cmd);
        assert(cmd_len == 4u && chip_write_enabled && a % size == 0u && a < CHIP_BYTES);
        memset(chip + a, 0xff, size);
        chip_write_enabled = false;
        return true;
    }
    case 0x02: { /* program: bits only clear */
        const uint32_t a = chip_address(cmd);
        assert(cmd_len == 4u && chip_write_enabled && tx != NULL && a % 256u + len <= 256u && a < CHIP_BYTES);
        for (size_t i = 0; i < len; ++i) { chip[a + i] &= tx[i]; }
        chip_write_enabled = false;
        return true;
    }
    case 0x0b: /* read */
        assert(cmd_len == 5u && rx != NULL && chip_address(cmd) + len <= CHIP_BYTES);
        memcpy(rx, chip + chip_address(cmd), len);
        return true;
    default:
        assert(!"unexpected flash command");
        return false;
    }
}
static uint32_t flash_millis(void *u) { (void)u; return now; }
static uint32_t flash_cycles(void *u) { (void)u; return 0u; }
/* Nothing here reads in the background: no slot holds a model. */
static bool no_read_start(void *u, const uint8_t *cmd, size_t cmd_len, uint8_t *rx, size_t len)
{ (void)u; (void)cmd; (void)cmd_len; (void)rx; (void)len; return false; }
static int no_read_poll(void *u) { (void)u; return -1; }
static void no_read_stop(void *u) { (void)u; }
static const ext_flash_io_t flash = {.transfer = chip_transfer, .millis = flash_millis, .cycles = flash_cycles,
                                     .read_start = no_read_start, .read_poll = no_read_poll, .read_stop = no_read_stop};
static _Alignas(16) uint8_t arena[4096];

/* The walker, limp: no radio, no feedback. */
static walker_t walker;
static bool no_rc(void *u, uint16_t us[WALKER_CHANNELS], uint32_t *age) { (void)u; (void)us; (void)age; return false; }
static bool no_joints(void *u, int32_t p[JOINT_COUNT], int32_t s[JOINT_COUNT])
{ (void)u; (void)p; (void)s; return false; }
static bool recovered_joints(void *u, int32_t p[JOINT_COUNT], int32_t s[JOINT_COUNT])
{
    (void)u;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { p[i] = 2048; s[i] = 0; }
    return true;
}
static bool no_imu(void *u, int16_t a[3], int16_t g[3]) { (void)u; (void)a; (void)g; return false; }
static bool no_arm(void *u, const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ (void)u; (void)hold; (void)speed; return false; }
static bool no_write_speed(void *u, const uint16_t goals[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ (void)u; (void)goals; (void)speed; return false; }
static bool no_write(void *u, const uint16_t goals[JOINT_COUNT]) { (void)u; (void)goals; return false; }
static void walker_limp(void *u) { (void)u; ++limps; }
static uint32_t walker_millis(void *u) { (void)u; return now; }

static calib_t calib;
static bool calib_no_joints(void *u, int32_t p[JOINT_COUNT]) { (void)u; (void)p; return false; }
static bool calib_no_imu(void *u, int16_t a[3], int16_t g[3], uint32_t *seq) { (void)u; (void)a; (void)g; (void)seq; return false; }
static int calib_no_save(void *u, const uint8_t *record, size_t len) { (void)u; (void)record; (void)len; return (int)MODEL_NO_CHIP; }
static void calib_applied(void *u) { (void)u; }
#define CYCLES_PER_US 288u /* the board's 288 MHz: MODELS reports microseconds */

/* Start-up in main.c's order. audio: 1 or 0 hands the audio board's functions over or not,
 * whatever the setting; -1 goes by the AUX_PORT setting, as main.c does. */
static aux_port_t aux; /* what the GPS connector is for since this start */
static bool receiver = true; /* the board carries one (host_io_t.rc_send) */
static const uint8_t chip_serial[BRIDGE_INFO_SERIAL_SIZE] = {0x12u, 0x34u, 0x56u, 0x78u, 0x9au, 0xbcu,
                                                             0xdeu, 0xf0u, 0x0du, 0x81u, 0x17u, 0x04u};
static void start(int audio)
{
    memset(ports, 0, sizeof(ports));
    now = 1000u;
    usb_open = false;
    bus_calls = torque_offs = servo_infos = binds = sounds = limps = 0u;
    skill_models_boot(&flash, arena, sizeof(arena), CYCLES_PER_US);
    settings_boot(skill_models_store());
    const calib_io_t cio = {.busy = host_bus_taken, .read_joints = calib_no_joints, .read_imu = calib_no_imu,
                            .save = calib_no_save, .applied = calib_applied};
    calib_init(&calib, &cio);
    static uint8_t page[EXT_FLASH_PAGE];
    uint8_t found = MODEL_CALIB_NONE;
    const model_result_t r = model_store_calib_load(skill_models_store(), page, &found);
    calib_boot(&calib, (int)r, found, page);
    actions_boot(skill_models_store());
    aux = aux_port_boot();
    const bool sound = audio < 0 ? aux.role == AUX_PORT_AUDIO : audio != 0;
    const sound_io_t sio = {.millis = board_now, .usb_open = board_usb_open,
                            .audio_send = sound ? board_sound : NULL, .audio_take = sound ? board_heard : NULL};
    sound_init(&sio, &walker);
    host_io_t io = {
        .audio_board = sound,
        .millis = board_now, .exchange = board_bus, .torque_off = board_stop,
        .bus_diagnostics = board_diag, .bus_trace = board_trace_, .imu = board_imu_, .rc = board_rc_,
        .servo_info = board_servos, .rc_send = receiver ? board_bind : NULL,
        .status = board_status,
    };
    memcpy(io.serial, chip_serial, sizeof(io.serial));
    io.reset_flags = 0x24u; /* the watchdog, with NRST */
    host_init(&io, &port0, &port1, &port2, &walker, &calib);
    const walker_io_t wio = {
        .read_rc = no_rc, .read_app = host_read_app, .read_joints = no_joints, .read_imu = no_imu, .arm = no_arm,
        .write_goals = no_write, .write_goals_speed = no_write_speed, .disarm = walker_limp, .bus_free = host_bus_free, .millis = walker_millis,
        .prepare_model = skill_models_prepare
    };
    walker_init(&walker, &wio, true);
    skill_models_attach(&walker);
}
/* Without an external flash, the audio board there or not. */
static void setup(bool audio)
{
    chip_present = false;
    start(audio ? 1 : 0);
}
/* A power cycle with the external flash keeping what it holds. */
static void restart(void)
{
    chip_present = true;
    chip_write_enabled = false;
    start(-1);
}

/* Networks in the slots, by fingerprint (0 none), as skill_models tells actions.h after an install
 *; the walker takes their switch channels. The test chip holds no real action models. */
static void models_in(const uint32_t network[WALKER_SLOTS])
{
    actions_set_models(network);
    uint8_t channel[WALKER_SLOTS];
    actions_channels(channel);
    assert(walker_set_channels(&walker, channel));
}

/* A reply: OK and the data, or a failure's kind and its reason, with nothing after
 * them (EXCHANGE alone may add what the servos sent). */
typedef struct {
    bridge_status_t status;
    bridge_reason_t why;
    const uint8_t *data;
    size_t len;
} reply_t;

static uint16_t sequence;
/* One request into one endpoint, through the main loop's two calls. */
static void tell(int who, uint8_t opcode, const uint8_t *payload, size_t len)
{
    port_t *p = &ports[who];
    uint8_t *f = p->rx;
    assert(len + 10u <= sizeof(p->rx));
    ++sequence;
    f[0] = BRIDGE_MAGIC0; f[1] = BRIDGE_MAGIC1; f[2] = BRIDGE_PROTOCOL_VERSION; f[3] = opcode;
    f[4] = (uint8_t)sequence; f[5] = (uint8_t)(sequence >> 8);
    f[6] = (uint8_t)len; f[7] = (uint8_t)(len >> 8);
    if (len != 0u) { memcpy(f + 8, payload, len); }
    const uint16_t crc = bridge_crc16(f, 8u + len);
    f[8u + len] = (uint8_t)crc; f[9u + len] = (uint8_t)(crc >> 8);
    p->rx_len = len + 10u;
    p->rx_pos = 0u;
    for (int each = 0; each < ENDPOINTS; ++each) { ports[each].tx_len = 0u; }
    while (p->rx_pos < p->rx_len) {
        host_tick();
        host_read();
    }
}

/* One request on one endpoint and its one reply. */
static reply_t ask(int who, uint8_t opcode, const uint8_t *payload, size_t len)
{
    tell(who, opcode, payload, len);
    const port_t *p = &ports[who];
    const uint8_t *t = p->tx;
    assert(p->tx_len >= 11u); /* exactly one reply */
    const size_t count = (size_t)(t[6] | t[7] << 8);
    assert(p->tx_len == count + 10u && count >= 1u);
    assert(t[0] == BRIDGE_MAGIC0 && t[1] == BRIDGE_MAGIC1 && t[2] == BRIDGE_PROTOCOL_VERSION);
    assert(t[3] == (opcode | 0x80u) && t[4] == (uint8_t)sequence && t[5] == (uint8_t)(sequence >> 8));
    const uint16_t reply_crc = bridge_crc16(t, 8u + count);
    assert(t[8u + count] == (uint8_t)reply_crc && t[9u + count] == (uint8_t)(reply_crc >> 8));
    for (int other = 0; other < ENDPOINTS; ++other) { assert(other == who || ports[other].tx_len == 0u); }
    if (t[8] == BRIDGE_OK) { return (reply_t){BRIDGE_OK, BRIDGE_DONE, t + 9, count - 1u}; }
    assert(count >= 2u && t[9] != BRIDGE_DONE && t[8] == (uint8_t)bridge_status_of((bridge_reason_t)t[9]));
    assert(count == 2u || opcode == BRIDGE_OP_EXCHANGE);
    return (reply_t){(bridge_status_t)t[8], (bridge_reason_t)t[9], t + 10, count - 2u};
}
/* A frame with a reply's number: no endpoint says anything. */
static void tell_unanswered(int who, uint8_t opcode)
{
    tell(who, opcode, NULL, 0u);
    for (int each = 0; each < ENDPOINTS; ++each) { assert(ports[each].tx_len == 0u); }
}
static reply_t ask_empty(int who, uint8_t opcode) { return ask(who, opcode, NULL, 0u); }

/* EXCHANGE's payload: flags, timeout, then a servo packet FF FF id len instruction params checksum. */
static size_t exchange(uint8_t *out, bool expect_reply, uint8_t id, uint8_t instruction, const uint8_t *params, size_t count)
{
    out[0] = expect_reply ? 1u : 0u; out[1] = 20u; out[2] = 0u;
    uint8_t *p = out + 3;
    p[0] = 0xffu; p[1] = 0xffu; p[2] = id; p[3] = (uint8_t)(count + 2u); p[4] = instruction;
    uint8_t sum = (uint8_t)(id + p[3] + instruction);
    for (size_t i = 0; i < count; ++i) { p[5u + i] = params[i]; sum = (uint8_t)(sum + params[i]); }
    p[5u + count] = (uint8_t)~sum;
    return count + 9u;
}
static reply_t ask_ping(int who)
{
    uint8_t payload[16];
    return ask(who, BRIDGE_OP_EXCHANGE, payload, exchange(payload, true, 20u, 1u, NULL, 0u));
}
static reply_t ask_write(int who, uint8_t id, const uint8_t *address_and_value, size_t count)
{
    uint8_t payload[32];
    return ask(who, BRIDGE_OP_EXCHANGE, payload, exchange(payload, true, id, 3u, address_and_value, count));
}
static reply_t ask_arm(int who) { return ask(who, BRIDGE_OP_ARM, (const uint8_t *)"ARM!", 4u); }
#define INFO_SIZE (BRIDGE_INFO_HEAD_SIZE + BRIDGE_COMMAND_COUNT)
/* Who has the servo bus, as this endpoint's STATUS says (byte 4). */
static uint8_t bus_user(int who)
{
    const reply_t r = ask_empty(who, BRIDGE_OP_STATUS);
    assert(r.status == BRIDGE_OK && r.len == BRIDGE_STATUS_SIZE);
    return r.data[4];
}
static bool armed(int who) { return bus_user(who) == BRIDGE_BUS_THIS_LEASE; }
/* A DRIVE that changes nothing on a limp duck: the stand-up off, the sticks centred. */
static const uint8_t drive_off[BRIDGE_DRIVE_REQUEST_SIZE] = {0u, 0u, 0u, 0u, 0u};
/* INFO's command table as this endpoint gets it: a command's version, 0 when the board has none. */
static void command_table(int who, uint8_t table[BRIDGE_COMMAND_COUNT])
{
    const reply_t r = ask_empty(who, BRIDGE_OP_INFO);
    assert(r.status == BRIDGE_OK && r.len == INFO_SIZE);
    assert(r.data[0] == BRIDGE_INFO_VERSION && r.data[1] == BRIDGE_INFO_HEAD_SIZE && r.data[2] == BRIDGE_COMMAND_COUNT);
    memcpy(table, r.data + r.data[1], r.data[2]);
}

/* A request of each opcode that succeeds when the endpoint may send it, asked in opcode order:
 * ARM comes before KEEPALIVE, DISARM after both. */
static reply_t ask_plain(int who, uint8_t opcode)
{
    static const uint8_t models_info[2] = {0u, 0u}, calibrate_read[2] = {0u, 0u};
    switch (opcode) {
    case BRIDGE_OP_EXCHANGE: return ask_ping(who);
    case BRIDGE_OP_ARM: return ask(who, opcode, (const uint8_t *)"ARM!", 4u);
    case BRIDGE_OP_BOOTLOADER: return ask(who, opcode, (const uint8_t *)"DFU!", 4u);
    case BRIDGE_OP_MODELS: return ask(who, opcode, models_info, sizeof(models_info));
    case BRIDGE_OP_CALIBRATE: return ask(who, opcode, calibrate_read, sizeof(calibrate_read));
    case BRIDGE_OP_DRIVE: return ask(who, opcode, drive_off, sizeof(drive_off));
    default: return ask_empty(who, opcode);
    }
}

/* What an endpoint may send: every request there is, the same on all three; SOUND
 * only with an audio board, RX_BIND only with a receiver. Written out here, not read from the
 * firmware: INFO's command table is checked against it below. */
static bool may(unsigned opcode, bool audio)
{
    if (opcode < 1u || opcode > 21u) { return false; } /* 1..21 without a gap */
    if (opcode == BRIDGE_OP_RX_BIND) { return receiver; }
    return opcode != BRIDGE_OP_SOUND || audio;
}

/* The requests whose reply starts with a version byte that the real part behind this test writes
 * (the snapshots and SERVO_INFO come from the scripted board here). */
static bool versioned(unsigned opcode)
{
    return opcode == BRIDGE_OP_INFO || opcode == BRIDGE_OP_STATUS ||
           opcode == BRIDGE_OP_MODELS || opcode == BRIDGE_OP_SWITCHES || opcode == BRIDGE_OP_CALIBRATE ||
           opcode == BRIDGE_OP_BUILD_INFO || opcode == BRIDGE_OP_AUX_PORT || opcode == BRIDGE_OP_DEBUG;
}

static void test_every_request_on_every_endpoint(bool audio)
{
    for (int who = 0; who < ENDPOINTS; ++who) {
        setup(audio);
        /* INFO first, as a host would: its table has to say what then happens. */
        uint8_t table[BRIDGE_COMMAND_COUNT];
        command_table(who, table);
        for (unsigned opcode = 0u; opcode < 256u; ++opcode) {
            const bool listed = opcode < BRIDGE_COMMAND_COUNT && table[opcode] != 0u;
            if (listed != may(opcode, audio)) {
                fprintf(stderr, "%s, opcode %u: INFO's table says %s\n", endpoint_name[who], opcode,
                        listed ? "there, but there is no such request" : "not there, but it is a request");
                assert(false);
            }
        }
        for (unsigned opcode = 0u; opcode < 256u; ++opcode) {
            const unsigned bus = bus_calls, stops = torque_offs, servos = servo_infos, bound = binds, played = sounds;
            uint32_t at;
            const bool dfu = host_dfu_requested(&at);
            const bool allowed = may(opcode, audio);
            if (opcode >= 0x80u) { /* a reply's number: not a request, and not answered */
                assert(!allowed);
                tell_unanswered(who, (uint8_t)opcode);
                assert(bus_calls == bus && torque_offs == stops && servo_infos == servos && binds == bound &&
                       sounds == played && host_dfu_requested(&at) == dfu);
                continue;
            }
            const reply_t r = ask_plain(who, (uint8_t)opcode);
            if (r.status != (allowed ? BRIDGE_OK : BRIDGE_NO_COMMAND)) {
                fprintf(stderr, "%s, opcode %u: status %d (reason %d), %s\n", endpoint_name[who], opcode, (int)r.status,
                        (int)r.why, allowed ? "but it is a request" : "but there is no such request");
                assert(false);
            }
            /* Why it is not there: the two parts a board may lack say so, the rest is no such number. */
            if (!allowed) {
                assert(r.why == (opcode == BRIDGE_OP_SOUND ? BRIDGE_WHY_ABSENT
                                 : opcode == BRIDGE_OP_RX_BIND ? BRIDGE_WHY_ABSENT : BRIDGE_WHY_ABSENT));
            }
            /* What the request is for happened, once, or not at all. */
            assert(bus_calls == bus + (allowed && opcode == BRIDGE_OP_EXCHANGE ? 1u : 0u));
            assert(torque_offs == stops + (allowed && opcode == BRIDGE_OP_DISARM ? 1u : 0u));
            assert(servo_infos == servos + (allowed && opcode == BRIDGE_OP_SERVO_INFO ? 1u : 0u));
            assert(binds == bound + (allowed && opcode == BRIDGE_OP_RX_BIND ? 1u : 0u));
            assert(sounds == played); /* an empty SOUND only collects */
            assert(host_dfu_requested(&at) == (dfu || (allowed && opcode == BRIDGE_OP_BOOTLOADER)));
            if (!allowed) { assert(r.len == 0u); }
            /* The reply's version byte is the table's number for the command. */
            if (allowed && versioned(opcode)) { assert(r.len >= 1u && r.data[0] == table[opcode]); }
        }
        /* ARM (17) comes after DISARM (13) in the numbers: the sweep leaves the lease held, and a DISARM
         * ends it */
        assert(armed(who) && !host_bus_free(NULL));
        assert(ask_plain(who, BRIDGE_OP_DISARM).status == BRIDGE_OK);
        /* the walker still may not stand: the sweep's BOOTLOADER (12) is waiting for its reboot */
        assert(!armed(who) && !host_bus_free(NULL));
    }
}

/* INFO: the same on every endpoint and for the whole boot; who has the servo
 * bus is STATUS's. */
static void test_info(void)
{
    setup(true);
    reply_t r = ask_empty(USB, BRIDGE_OP_INFO);
    assert(r.status == BRIDGE_OK && r.len == INFO_SIZE && r.data[3] == 0x24u); /* this boot's reset flags */
    assert(memcmp(r.data + 12, chip_serial, sizeof(chip_serial)) == 0); /* the board's serial number */
    uint8_t usb[INFO_SIZE];
    memcpy(usb, r.data, sizeof(usb));
    for (int who = 0; who < ENDPOINTS; ++who) {
        r = ask_empty(who, BRIDGE_OP_INFO);
        assert(r.status == BRIDGE_OK && r.len == INFO_SIZE && memcmp(r.data, usb, sizeof(usb)) == 0);
    }
    assert(ask(PHONE, BRIDGE_OP_INFO, (const uint8_t *)"x", 1u).why == BRIDGE_WHY_MALFORMED);
    /* A lease is not in INFO; STATUS says whose it is: "this" on the endpoint that holds it, "another"
     * on the others, nobody's once any endpoint's DISARM ended it. */
    for (int who = 0; who < ENDPOINTS; ++who) { assert(bus_user(who) == BRIDGE_BUS_FREE); }
    assert(ask_arm(PHONE).status == BRIDGE_OK);
    for (int who = 0; who < ENDPOINTS; ++who) {
        r = ask_empty(who, BRIDGE_OP_INFO);
        assert(r.status == BRIDGE_OK && memcmp(r.data, usb, sizeof(usb)) == 0);
        assert(bus_user(who) == (who == PHONE ? BRIDGE_BUS_THIS_LEASE : BRIDGE_BUS_OTHER_LEASE));
    }
    assert(ask_empty(USB, BRIDGE_OP_DISARM).status == BRIDGE_OK);
    for (int who = 0; who < ENDPOINTS; ++who) { assert(bus_user(who) == BRIDGE_BUS_FREE); }

    /* What the table follows: the GPS connector's setting (SOUND) and the board's parts (RX_BIND). */
    uint8_t table[BRIDGE_COMMAND_COUNT];
    command_table(UART7, table);
    assert(table[BRIDGE_OP_SOUND] == BRIDGE_SOUND_VERSION && table[BRIDGE_OP_RX_BIND] == BRIDGE_RX_BIND_VERSION);
    setup(false);
    command_table(UART7, table);
    assert(table[BRIDGE_OP_SOUND] == 0u && ask_empty(UART7, BRIDGE_OP_SOUND).why == BRIDGE_WHY_ABSENT);
    receiver = false;
    test_every_request_on_every_endpoint(true); /* a board without a receiver: the table says so, RX_BIND is refused */
    receiver = true;
}

static void test_reply_sizes(void)
{
    static const uint8_t models_info[2] = {0u, 0u}, calibrate_read[2] = {0u, 0u};
    setup(true);
    assert(ask_empty(USB, BRIDGE_OP_INFO).len == INFO_SIZE);
    assert(ask_empty(USB, BRIDGE_OP_STATUS).len == BRIDGE_STATUS_SIZE);
    assert(ask_empty(PHONE, BRIDGE_OP_DEBUG).len == BRIDGE_DEBUG_SIZE);
    assert(ask(PHONE, BRIDGE_OP_MODELS, models_info, 2u).len == BRIDGE_MODELS_SIZE);
    assert(ask_empty(PHONE, BRIDGE_OP_SWITCHES).len == BRIDGE_SWITCHES_SIZE);
    assert(ask_empty(UART7, BRIDGE_OP_SERVO_INFO).len == SERVO_INFO_SIZE);
    assert(ask(PHONE, BRIDGE_OP_CALIBRATE, calibrate_read, 2u).len == CALIB_HEADER_SIZE + CALIB_SET_SIZE);
    assert(ask(UART7, BRIDGE_OP_DRIVE, drive_off, sizeof(drive_off)).len == BRIDGE_STATUS_SIZE);
    assert(ask_empty(PHONE, BRIDGE_OP_AUX_PORT).len == BRIDGE_AUX_PORT_SIZE);
    /* The servo's own reply comes back whole. */
    const reply_t ping = ask_ping(PHONE);
    assert(ping.status == BRIDGE_OK && ping.len == 6u && ping.data[2] == 20u);
    assert(last_packet_len == 6u && last_packet[2] == 20u && last_packet[4] == 1u);
}

/* Servo writes: the same on every endpoint. Under a lease they reach the bus, torque on
 * and a goal inside the joint's window too; what the core refuses it refuses everywhere, before
 * the bus. */
static void test_servo_writes(void)
{
    static const uint8_t set_id[2] = {5u, 21u}, torque_on[2] = {40u, 1u}, torque_off[2] = {40u, 0u};
    static const uint8_t baud[2] = {6u, 0u}; /* not a register EXCHANGE writes */
    for (int who = 0; who < ENDPOINTS; ++who) {
        setup(false);
        /* The joint table in use, from CALIBRATE's read 0 (9, CALIBRATION, is gone): the
         * first joint's ID and zero, after the head and the set's kinds, date and IMU ID. */
        static const uint8_t in_use[2] = {0u, 0u};
        const reply_t table = ask(who, BRIDGE_OP_CALIBRATE, in_use, sizeof(in_use));
        assert(table.status == BRIDGE_OK && table.len == CALIB_HEADER_SIZE + CALIB_SET_SIZE);
        const uint8_t *joint = table.data + CALIB_HEADER_SIZE + 9u;
        const uint8_t id = joint[0];
        const uint8_t goal[7] = {42u, joint[2], joint[3], 0u, 0u, 0u, 0u}; /* the joint's zero: inside its window */

        assert(ask_write(who, id, torque_on, 2u).why == BRIDGE_WHY_NOT_ARMED && bus_calls == 0u);
        assert(ask_arm(who).status == BRIDGE_OK && armed(who) && !host_bus_free(NULL));
        assert(ask_write(who, id, set_id, 2u).status == BRIDGE_OK && bus_calls == 1u);
        assert(last_packet[2] == id && last_packet[4] == 3u && last_packet[5] == 5u && last_packet[6] == 21u);
        assert(ask_write(who, id, torque_on, 2u).status == BRIDGE_OK && bus_calls == 2u);
        assert(last_packet[5] == 40u && last_packet[6] == 1u);
        assert(ask_write(who, id, goal, 7u).status == BRIDGE_OK && bus_calls == 3u);
        assert(last_packet[5] == 42u && last_packet[6] == goal[1] && last_packet[7] == goal[2]);
        assert(ask_write(who, id, baud, 2u).why == BRIDGE_WHY_VALUE && bus_calls == 3u);
        assert(ask_write(who, id, torque_off, 2u).status == BRIDGE_OK && bus_calls == 4u);
        assert(ask_empty(who, BRIDGE_OP_DISARM).status == BRIDGE_OK && host_bus_free(NULL) && !armed(who));
    }
}

/* DISARM: from any endpoint it stops the walker, with the one reason for a host's DISARM
 * whichever endpoint sent it, and ends every lease, another endpoint's too. The reply has
 * no data. */
static void test_disarm(void);

/* BOOTLOADER's OK means the reboot comes (docs/protocol.md 6.11): from then on the walker's
 * bus_free says no, so the remote's switch or DRIVE's stand bit in the 0.1 s before it does not stand
 * the duck up (stop reason 11), and main.c never waits for a walk to end. The requests that want no
 * lease still go by the leases alone. */
static void test_bootloader_keeps_the_duck_down(void)
{
    for (int who = 0; who < ENDPOINTS; ++who) {
        setup(false);
        uint32_t at;
        assert(host_bus_free(NULL) && !host_dfu_requested(&at));
        assert(ask(who, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU!", 4u).status == BRIDGE_OK);
        assert(host_dfu_requested(&at) && !host_bus_free(NULL));
        assert(ask_empty(who, BRIDGE_OP_SERVO_INFO).status == BRIDGE_OK && servo_infos == 1u);
        assert(ask_empty(who, BRIDGE_OP_KEEPALIVE).why == BRIDGE_WHY_NOT_ARMED);
    }
}

static void test_disarm(void)
{
    for (int who = 0; who < ENDPOINTS; ++who) {
        setup(false);
        walker.state = WALKER_WALKING;
        const reply_t r = ask_empty(who, BRIDGE_OP_DISARM);
        assert(r.status == BRIDGE_OK && r.len == 0u);
        assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_HOST && limps == 1u && torque_offs == 1u);
        for (int holder = 0; holder < ENDPOINTS; ++holder) {
            setup(false);
            assert(ask_arm(holder).status == BRIDGE_OK && armed(holder));
            assert(ask_empty(who, BRIDGE_OP_DISARM).status == BRIDGE_OK);
            assert(!armed(holder) && host_bus_free(NULL) && torque_offs >= 1u);
            /* Not picky: with a byte it does not take, it stops all the same, the sender's own lease
             * too, and says MALFORMED (docs/protocol.md 6.12). */
            setup(false);
            assert(ask_arm(holder).status == BRIDGE_OK);
            static const uint8_t extra[1] = {0u};
            assert(ask(who, BRIDGE_OP_DISARM, extra, sizeof(extra)).why == BRIDGE_WHY_MALFORMED);
            assert(!armed(holder) && host_bus_free(NULL) && torque_offs >= 1u);
        }
        setup(false);
        walker.state = WALKER_WALKING;
        static const uint8_t extra[4] = {'D', 'F', 'U', '!'};
        assert(ask(who, BRIDGE_OP_DISARM, extra, sizeof(extra)).why == BRIDGE_WHY_MALFORMED);
        assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_HOST && torque_offs == 1u);
    }
}

/* From the stand-up to the stop the walker alone has the bus, whichever endpoint asks; also while it
 * waits limp to try the stand-up once more (state 7). host.c's needs is the one place that says so,
 * asked after the request's length and before the command's own checks. */
static void test_walker_owns_the_bus(void)
{
    static const uint8_t channels[WALKER_SLOTS] = {0u, 7u, 10u, 0u, 6u, 9u}, models_info[2] = {0u, 0u};
    static const uint8_t unused[5] = {AUX_PORT_UNUSED, 0u, 0u, 0u, 0u}, nonsense[5] = {9u, 0u, 0u, 0u, 0u};
    static const uint8_t clear[2] = {MODELS_CLEAR, 1u}, sample[1] = {CALIB_SAMPLE_LEVEL};
    static const uint8_t sounds_on[3] = {1u, 1u, 20u}, notices[2] = {3u, 7u};
    static uint8_t cues[1u + MOTION_CUES_BYTES] = {5u};
    static const walker_state_t holding[] = {WALKER_STANDING_UP, WALKER_WALKING, WALKER_ACTING, WALKER_FALLEN,
                                             WALKER_STALL_RETRY};
    uint8_t begin[2u + MODEL_HEADER_BYTES] = {1u, 0u};
    for (size_t h = 0; h < sizeof(holding) / sizeof(holding[0]); ++h) for (int who = 0; who < ENDPOINTS; ++who) {
        setup(true);
        walker.state = holding[h];
        assert(ask_ping(who).why == BRIDGE_WHY_WALKING);
        assert(ask_arm(who).why == BRIDGE_WHY_WALKING);
        assert(ask_empty(who, BRIDGE_OP_KEEPALIVE).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU!", 4u).why == BRIDGE_WHY_WALKING);
        assert(ask_empty(who, BRIDGE_OP_SERVO_INFO).why == BRIDGE_WHY_WALKING);
        assert(ask_empty(who, BRIDGE_OP_RX_BIND).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_MODELS, begin, sizeof(begin)).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_MODELS, clear, sizeof(clear)).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_SWITCHES, channels, sizeof(channels)).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_AUX_PORT, unused, sizeof(unused)).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_CALIBRATE, sample, sizeof(sample)).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_SOUND, sounds_on, sizeof(sounds_on)).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_SOUND, notices, sizeof(notices)).why == BRIDGE_WHY_WALKING);
        assert(ask(who, BRIDGE_OP_SOUND, cues, sizeof(cues)).why == BRIDGE_WHY_WALKING);
        /* The order: a length wrong for the command first, then whether the duck can take it now, then
         * what the command checks itself. */
        assert(ask(who, BRIDGE_OP_ARM, (const uint8_t *)"ARM", 3u).why == BRIDGE_WHY_MALFORMED);
        assert(ask(who, BRIDGE_OP_AUX_PORT, nonsense, sizeof(nonsense)).why == BRIDGE_WHY_WALKING);
        /* Reading goes on, and so does the audio board. That the walker has the bus is STATUS's byte
         * 4 (the walker's driver, set by the walker itself), no flag: bit 4 is the stored calibration's,
         * and nothing is stored here. */
        const reply_t st = ask_empty(who, BRIDGE_OP_STATUS);
        assert(st.status == BRIDGE_OK && (st.data[3] & STATUS_CALIBRATION_STORED) == 0u);
        assert(ask(who, BRIDGE_OP_MODELS, models_info, sizeof(models_info)).status == BRIDGE_OK);
        assert(ask_empty(who, BRIDGE_OP_SWITCHES).status == BRIDGE_OK);
        assert(ask_empty(who, BRIDGE_OP_AUX_PORT).status == BRIDGE_OK);
        assert(ask_empty(who, BRIDGE_OP_SOUND).status == BRIDGE_OK);
        assert(ask(who, BRIDGE_OP_DRIVE, drive_off, sizeof(drive_off)).status == BRIDGE_OK);
        uint32_t at;
        assert(bus_calls == 0u && servo_infos == 0u && binds == 0u && !host_dfu_requested(&at) && !armed(who));
        assert(calib.state == CALIB_CAPTURE_NONE);
    }
}

/* One endpoint's lease: the servo bus is that endpoint's alone until the lease runs
 * out or its link drops. The others get BUSY for what uses the bus, and still read. */
static void test_lease_elsewhere(void)
{
    static const uint8_t models_info[2] = {0u, 0u};
    for (int holder = 0; holder < ENDPOINTS; ++holder) {
        for (int other = 0; other < ENDPOINTS; ++other) {
            if (other == holder) { continue; }
            setup(false);
            assert(ask_arm(holder).status == BRIDGE_OK && !host_bus_free(NULL));
            assert(ask_arm(other).why == BRIDGE_WHY_LEASED && !armed(other));
            assert(ask_ping(other).why == BRIDGE_WHY_LEASED);
            assert(ask_empty(other, BRIDGE_OP_KEEPALIVE).why == BRIDGE_WHY_LEASED);
            assert(ask(other, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU!", 4u).why == BRIDGE_WHY_LEASED);
            assert(ask_empty(other, BRIDGE_OP_SERVO_INFO).why == BRIDGE_WHY_LEASED);
            assert(ask_empty(other, BRIDGE_OP_RX_BIND).why == BRIDGE_WHY_LEASED);
            static const uint8_t sample[1] = {CALIB_SAMPLE_LEVEL};
            assert(ask(other, BRIDGE_OP_CALIBRATE, sample, sizeof(sample)).why == BRIDGE_WHY_LEASED);
            /* These want nobody's lease, the holder's own neither. */
            assert(ask(holder, BRIDGE_OP_CALIBRATE, sample, sizeof(sample)).why == BRIDGE_WHY_LEASED);
            assert(ask(holder, BRIDGE_OP_BOOTLOADER, (const uint8_t *)"DFU!", 4u).why == BRIDGE_WHY_LEASED);
            assert(ask_empty(holder, BRIDGE_OP_SERVO_INFO).why == BRIDGE_WHY_LEASED && calib.state == CALIB_CAPTURE_NONE);
            uint32_t at;
            assert(bus_calls == 0u && servo_infos == 0u && binds == 0u && torque_offs == 0u && !host_dfu_requested(&at));
            /* Reading goes on. */
            assert(ask_empty(other, BRIDGE_OP_STATUS).status == BRIDGE_OK);
            assert(ask(other, BRIDGE_OP_MODELS, models_info, sizeof(models_info)).status == BRIDGE_OK);
            assert(ask(other, BRIDGE_OP_DRIVE, drive_off, sizeof(drive_off)).status == BRIDGE_OK);
            /* The holder goes on; nothing the other asked renewed or ended its lease. */
            assert(armed(holder) && ask_ping(holder).status == BRIDGE_OK && bus_calls == 1u);
            now += BRIDGE_ARM_LEASE_MS;
            host_tick();
            assert(host_bus_free(NULL) && torque_offs == 1u);
            assert(ask_empty(other, BRIDGE_OP_SERVO_INFO).status == BRIDGE_OK && servo_infos == 1u);

            /* Now the other may take it, and the first waits in turn. */
            assert(ask_arm(other).status == BRIDGE_OK && armed(other));
            assert(ask_arm(holder).why == BRIDGE_WHY_LEASED && !armed(holder));
            ports[other].reset = true; /* its link dropped its queues */
            host_tick();
            assert(host_bus_free(NULL) && torque_offs == 2u);
        }
    }
}

/* KEEPALIVE renews the lease, on every endpoint. */
static void test_keepalive(void)
{
    for (int who = 0; who < ENDPOINTS; ++who) {
        setup(false);
        assert(ask_empty(who, BRIDGE_OP_KEEPALIVE).why == BRIDGE_WHY_NOT_ARMED);
        assert(ask_arm(who).status == BRIDGE_OK);
        now += BRIDGE_ARM_LEASE_MS - 1u;
        assert(ask_empty(who, BRIDGE_OP_KEEPALIVE).status == BRIDGE_OK);
        now += BRIDGE_ARM_LEASE_MS - 1u;
        host_tick();
        assert(armed(who) && torque_offs == 0u);
        now += 1u;
        host_tick();
        assert(host_bus_free(NULL) && torque_offs == 1u);
    }
}

/* DRIVE: one endpoint's remote at a time, handed to the walker with its age. */
static void test_drive(void)
{
    walker_app_t app;
    uint32_t age;
    setup(false);
    assert(!host_read_app(NULL, &app, &age));
    const uint8_t stand_and_pick[5] = {1u, 1u, 50u, (uint8_t)-20, 100u}; /* the stand-up, the action in slot 1 */
    reply_t r = ask(USB, BRIDGE_OP_DRIVE, stand_and_pick, 5u);
    /* The reply is the asking endpoint's STATUS, byte for byte. */
    uint8_t reply[BRIDGE_STATUS_SIZE];
    assert(r.status == BRIDGE_OK && r.len == BRIDGE_STATUS_SIZE);
    memcpy(reply, r.data, sizeof(reply));
    assert(reply[0] == BRIDGE_STATUS_VERSION && reply[1] == (uint8_t)walker.state && reply[4] == BRIDGE_BUS_FREE);
    r = ask_empty(USB, BRIDGE_OP_STATUS);
    assert(r.status == BRIDGE_OK && memcmp(r.data, reply, sizeof(reply)) == 0);
    now += 300u;
    assert(host_read_app(NULL, &app, &age) && age == 300u);
    assert(app.on && !app.mouth && app.action == 1u);
    assert(app.forward == 50 && app.left == -20 && app.turn == 100);

    /* Another endpoint waits until this one has been quiet for a second; an empty DRIVE, which read
     * who drives in the previous protocol, is a wrong length now and changes nothing: STATUS says who drives. */
    const uint8_t sit[5] = {0u, 4u, 0u, 0u, 0u}; /* the action in slot 4 */
    assert(ask(PHONE, BRIDGE_OP_DRIVE, sit, 5u).why == BRIDGE_WHY_DRIVEN_ELSEWHERE);
    assert(ask_empty(PHONE, BRIDGE_OP_DRIVE).why == BRIDGE_WHY_MALFORMED);
    assert(host_read_app(NULL, &app, &age) && app.on);
    now += WALKER_RC_LOST_LIMP_MS;
    walker.app_off = true;
    assert(ask(UART7, BRIDGE_OP_DRIVE, sit, 5u).status == BRIDGE_OK);
    assert(!walker.app_off); /* the new remote's switch must be seen off first, too */
    assert(host_read_app(NULL, &app, &age) && age == 0u && !app.on && app.action == 4u);

    /* STATUS says who has the bus as the asking endpoint sees it: nobody while limp, then
     * the walker's driver, "this" only on the endpoint that sent the DRIVE; DRIVE's reply the same. */
    for (int who = 0; who < ENDPOINTS; ++who) { assert(bus_user(who) == BRIDGE_BUS_FREE); }
    walker.driver = WALKER_BY_APP; /* as when UART7's stand-up was taken */
    for (int who = 0; who < ENDPOINTS; ++who) {
        assert(bus_user(who) == (who == UART7 ? BRIDGE_BUS_THIS_DRIVES : BRIDGE_BUS_OTHER_DRIVES));
    }
    r = ask(UART7, BRIDGE_OP_DRIVE, sit, 5u);
    assert(r.status == BRIDGE_OK && r.data[4] == BRIDGE_BUS_THIS_DRIVES);
    walker.driver = WALKER_BY_REMOTE;
    for (int who = 0; who < ENDPOINTS; ++who) { assert(bus_user(who) == BRIDGE_BUS_REMOTE); }
    walker.driver = WALKER_BY_NONE;

    const uint8_t too_far[5] = {1u, 0u, 101u, 0u, 0u}, unknown_switch[5] = {0x04u, 0u, 0u, 0u, 0u};
    const uint8_t no_slot[5] = {1u, WALKER_SLOTS, 0u, 0u, 0u};
    assert(ask(UART7, BRIDGE_OP_DRIVE, too_far, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(UART7, BRIDGE_OP_DRIVE, unknown_switch, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(UART7, BRIDGE_OP_DRIVE, no_slot, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(UART7, BRIDGE_OP_DRIVE, sit, 4u).why == BRIDGE_WHY_MALFORMED); /* the form in the previous model format */
    assert(host_read_app(NULL, &app, &age) && app.action == 4u && app.forward == 0);
}

static uint32_t get32(const uint8_t *p);

/* STATUS and DEBUG through the wiring: the same on every endpoint, the walker's state and
 * the board's clock in both. */
static void test_status_and_debug(void)
{
    restart();
    now += 77u;
    uint8_t status[BRIDGE_STATUS_SIZE], debug[BRIDGE_DEBUG_SIZE];
    for (int who = 0; who < ENDPOINTS; ++who) {
        const reply_t s = ask_empty(who, BRIDGE_OP_STATUS);
        assert(s.status == BRIDGE_OK && s.len == BRIDGE_STATUS_SIZE);
        if (who == 0) { memcpy(status, s.data, sizeof(status)); }
        assert(memcmp(status, s.data, sizeof(status)) == 0);
        const reply_t d = ask_empty(who, BRIDGE_OP_DEBUG);
        assert(d.status == BRIDGE_OK && d.len == BRIDGE_DEBUG_SIZE);
        if (who == 0) { memcpy(debug, d.data, sizeof(debug)); }
        assert(memcmp(debug, d.data, sizeof(debug)) == 0);
    }
    assert(status[0] == BRIDGE_STATUS_VERSION && status[1] == (uint8_t)walker.state && status[2] == (uint8_t)walker.last_stop);
    assert((status[3] & 0xc0u) == 0u && status[4] == BRIDGE_BUS_FREE); /* flags 6 and 7 unused */
    /* The flags' numbers are the protocol (STATUS version 5): tools/onboard.py and the
     * configurator read these bits. */
    _Static_assert(STATUS_READY == 0x01u && STATUS_RC_VALID == 0x02u && STATUS_SWITCH_ON == 0x04u &&
                   STATUS_IMU_VALID == 0x08u && STATUS_CALIBRATION_STORED == 0x10u && STATUS_CALIBRATION_PROBLEM == 0x20u,
                   "STATUS flags, version 5");
    /* So are the states and the stop reasons, numbered without gaps since STATUS version 6. */
    _Static_assert(WALKER_BOOT == 0 && WALKER_IDLE == 1 && WALKER_STANDING_UP == 2 && WALKER_WALKING == 3 &&
                       WALKER_WAIT_OFF == 4 && WALKER_ACTING == 5 && WALKER_FALLEN == 6,
                   "STATUS states, version 8");
    _Static_assert(WALKER_STOP_HOST == 8 && WALKER_STOP_NOT_FINITE == 12 && WALKER_STOP_ACTION_TIMEOUT == 13 &&
                       WALKER_STOP_APP_LOST == 14 && WALKER_STOP_APP_OFF == 15 && WALKER_STOP_TURN_UNKNOWN == 16 &&
                       WALKER_STOP_RETURN_FAILED == 17,
                   "STATUS stop reasons, version 6");
    /* Version 8: byte 5 the acting slot, then the fifteen slots' states, half a byte each.
     * 9: the battery at the end, the number the undervoltage protection goes by. */
    assert(BRIDGE_STATUS_VERSION == 1u && BRIDGE_STATUS_SIZE == 102u && status[5] == 0u);
    assert((uint16_t)(status[100] | status[101] << 8) == walker.board_voltage_mv);
    assert(get32(status + 44) == now && get32(status + 48) == UINT32_MAX); /* the clock; no remote yet */
    assert(debug[0] == BRIDGE_DEBUG_VERSION && debug[1] == status[1] && debug[2] == status[2] && debug[3] == status[3]);
    assert(get32(debug + 4) == now);
    /* The radio counts as there for WALKER_RC_LOST_LIMP_MS after its last channels, the rule of stop 3
     * (walker_rc_connected): one heard once and gone is not, and neither is its last CH5. */
    walker.t.rc_valid = true;
    for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { walker.t.channels_us[i] = 2000u; }
    walker.t.rc_age_ms = WALKER_RC_LOST_LIMP_MS;
    uint8_t flags = ask_empty(PHONE, BRIDGE_OP_STATUS).data[3];
    assert((flags & (STATUS_RC_VALID | STATUS_SWITCH_ON)) == (STATUS_RC_VALID | STATUS_SWITCH_ON));
    assert(ask_empty(USB, BRIDGE_OP_DEBUG).data[3] == flags);
    walker.t.rc_age_ms = WALKER_RC_LOST_LIMP_MS + 1u;
    flags = ask_empty(PHONE, BRIDGE_OP_STATUS).data[3];
    assert((flags & (STATUS_RC_VALID | STATUS_SWITCH_ON)) == 0u);
    assert(ask_empty(USB, BRIDGE_OP_DEBUG).data[3] == flags);
    /* DEBUG version 3: it ends with the network's outputs, the actions' counters are MODELS's. */
    assert(BRIDGE_DEBUG_VERSION == 1u && BRIDGE_DEBUG_SIZE == 424u + 4u * POLICY_ACTIONS);
    assert(ask(UART7, BRIDGE_OP_DEBUG, (const uint8_t *)"x", 1u).why == BRIDGE_WHY_MALFORMED);
}

static float getf(const uint8_t *p)
{
    const uint32_t v = get32(p);
    float f;
    memcpy(&f, &v, sizeof(f));
    return f;
}

/* MODELS's reply: the progress head (the last BEGIN's erase), the upload, the asked
 * slot's file, its model, the store, its parameters. A slot's model is its own counters. */
static void test_models_reply(void)
{
    memset(chip, 0xff, sizeof(chip));
    restart();
    /* every slot's counters different from every other's */
    for (unsigned s = 0u; s < WALKER_SLOTS; ++s) {
        walker_slot_stats_t *st = &walker.t.slot[s];
        st->loads = 10u + s;
        st->load_failures = 20u + s;
        st->done = 30u + s;
        st->timeouts = 40u + s;
        st->load_cycles = CYCLES_PER_US * (1000u + s);
    }
    skill_models_store()->load_cycles = CYCLES_PER_US * 75000u;
    for (uint8_t slot = 0u; slot < WALKER_SLOTS + 1u; ++slot) {
        const uint8_t info[2] = {0u, slot};
        const reply_t r = ask(slot % ENDPOINTS, BRIDGE_OP_MODELS, info, sizeof(info));
        assert(r.status == BRIDGE_OK && r.len == BRIDGE_MODELS_SIZE);
        const uint8_t *d = r.data;
        /* nothing begun since the start: no progress, no upload */
        assert(BRIDGE_MODELS_VERSION == 1u && d[0] == 1u && d[1] == BRIDGE_PROGRESS_NONE && d[2] == 0u);
        assert(get32(d + 4) == 0u && get32(d + 8) == 0u && get32(d + 12) == 0u && get32(d + 16) == 0u);
        /* the slot asked about: empty, or past this small chip (unreadable) */
        assert(d[20] == slot && d[21] == (slot < skill_models_store()->slots ? 0u : 4u));
        const uint8_t *m = d + 70;
        if (slot < WALKER_SLOTS) {
            assert(getf(m) < 0.0f); /* no self-test: nothing stored */
            assert(get32(m + 4) == 10u + slot && get32(m + 8) == 20u + slot && get32(m + 12) == 30u + slot &&
                   get32(m + 16) == 40u + slot);
            assert(get32(m + 20) == 1000u + slot); /* microseconds */
        } else {
            for (unsigned i = 0u; i < 24u; ++i) { assert(m[i] == 0u); } /* no model of the walker's */
        }
        /* the store: the chip's JEDEC ID, the arena, the reads into it */
        /* the arena is the walk model's, slot 0 */
        assert(d[94] == 0xefu && d[95] == 0x40u && d[96] == 0x15u && d[98] == 0u);
        assert(get32(d + 103) == skill_models_store()->load_failures && get32(d + 107) == 75000u);
        for (unsigned i = 111u; i < BRIDGE_MODELS_SIZE; ++i) { assert(d[i] == 0u); } /* no model, no parameters */
    }
    /* The erase BEGIN starts, as the progress head: running, then done, in bytes; a failure says why. */
    model_store_t *store = skill_models_store();
    store->erase = BRIDGE_PROGRESS_RUNNING;
    store->upload_slot = 3u;
    store->blocks = 4u;
    store->erased = 2u;
    store->erase_waiting = true;
    const uint8_t info3[2] = {0u, 3u};
    reply_t r = ask(PHONE, BRIDGE_OP_MODELS, info3, sizeof(info3));
    assert(r.data[1] == BRIDGE_PROGRESS_RUNNING && r.data[2] == 0u && r.data[3] == 3u);
    assert(get32(r.data + 4) == 65536u && get32(r.data + 8) == 4u * 65536u);
    store->erase = BRIDGE_PROGRESS_FAILED;
    store->erase_result = MODEL_TIMEOUT;
    r = ask(UART7, BRIDGE_OP_MODELS, info3, sizeof(info3));
    assert(r.data[1] == BRIDGE_PROGRESS_FAILED && r.data[2] == BRIDGE_WHY_FLASH);
    memset(chip, 0xff, sizeof(chip));
    restart();
}

/* SWITCHES: a channel for each slot, 0 without a switch, in the request and in the
 * reply. A channel is the slot's model's, kept by its network's fingerprint (actions.h): it goes with
 * the model to another slot, and a slot given another model has none. */
enum { NET_A = 0x0a0a0a0au, NET_B = 0x0b0b0b0bu, NET_C = 0x0c0c0c0cu, NET_D = 0x0d0d0d0du };
static void expect_switches(reply_t r, uint8_t source, const uint8_t ch[WALKER_SLOTS])
{
    assert(r.status == BRIDGE_OK && r.len == BRIDGE_SWITCHES_SIZE && r.data[0] == BRIDGE_SWITCHES_VERSION);
    assert(r.data[1] == source && memcmp(r.data + 2, ch, WALKER_SLOTS) == 0);
    assert((r.data[17] | r.data[18] << 8) == 0xff60u); /* CH6, CH7, CH9..CH16 */
}
static void test_controls(void)
{
    assert(BRIDGE_SWITCHES_VERSION == 1u && BRIDGE_SWITCHES_SIZE == 19u);
    static const uint8_t none[WALKER_SLOTS] = {0};
    memset(chip, 0xff, sizeof(chip));
    restart();
    /* nothing installed, nothing saved: no switches at all (no defaults by slot any more) */
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_DEFAULT, none);
    /* A in slot 1, B in 2, C in 4: new models, no switches */
    const uint32_t first[WALKER_SLOTS] = {[1] = NET_A, [2] = NET_B, [4] = NET_C};
    models_in(first);
    expect_switches(ask_empty(UART7, BRIDGE_OP_SWITCHES), SETTINGS_FROM_DEFAULT, none);
    static const uint8_t mine[WALKER_SLOTS] = {0u, 7u, 10u, 0u, 6u};
    expect_switches(ask(PHONE, BRIDGE_OP_SWITCHES, mine, sizeof(mine)), SETTINGS_FROM_SAVED, mine);
    assert(walker.channel[1] == 6u && walker.channel[2] == 9u && walker.channel[3] == WALKER_NO_CHANNEL &&
           walker.channel[4] == 5u);
    /* a switch for an empty slot or the walk model, two switches on one channel, one that is not a
     * switch's, one past CH16, or a short request: refused, nothing changed */
    uint8_t empty_slot[WALKER_SLOTS] = {0u, 7u, 10u, 9u, 6u}, walk[WALKER_SLOTS] = {7u};
    uint8_t twice[WALKER_SLOTS] = {0u, 7u, 7u}, steering[WALKER_SLOTS] = {0u, 4u}, past[WALKER_SLOTS] = {0u, 17u};
    assert(ask(USB, BRIDGE_OP_SWITCHES, empty_slot, WALKER_SLOTS).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_SWITCHES, walk, WALKER_SLOTS).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_SWITCHES, twice, WALKER_SLOTS).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_SWITCHES, steering, WALKER_SLOTS).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_SWITCHES, past, WALKER_SLOTS).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_SWITCHES, mine, 4u).why == BRIDGE_WHY_MALFORMED);
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_SAVED, mine);

    /* kept over a restart, for the same models */
    restart();
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_SAVED, none); /* nothing installed yet */
    models_in(first);
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_SAVED, mine);
    /* B moved to slot 6 and D, a model new to the board, put in slot 2: B's switch went with it,
     * slot 2 has none */
    const uint32_t moved[WALKER_SLOTS] = {[1] = NET_A, [2] = NET_D, [4] = NET_C, [6] = NET_B};
    models_in(moved);
    static const uint8_t after[WALKER_SLOTS] = {0u, 7u, 0u, 0u, 6u, 0u, 10u};
    expect_switches(ask_empty(PHONE, BRIDGE_OP_SWITCHES), SETTINGS_FROM_SAVED, after);
    assert(walker.channel[6] == 9u && walker.channel[2] == WALKER_NO_CHANNEL);
    /* the same network in two slots: one setting; the switch the lower slot's */
    const uint32_t twice_a[WALKER_SLOTS] = {[1] = NET_A, [3] = NET_A};
    models_in(twice_a);
    static const uint8_t lower[WALKER_SLOTS] = {0u, 7u};
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_SAVED, lower);
    /* two models saved with one channel, now both installed: the lower slot keeps it */
    const uint32_t only_d[WALKER_SLOTS] = {[5] = NET_D};
    models_in(only_d);
    static const uint8_t d_on_7[WALKER_SLOTS] = {[5] = 7u};
    expect_switches(ask(USB, BRIDGE_OP_SWITCHES, d_on_7, WALKER_SLOTS), SETTINGS_FROM_SAVED, d_on_7);
    const uint32_t both[WALKER_SLOTS] = {[1] = NET_D, [2] = NET_A};
    models_in(both);
    static const uint8_t d_first[WALKER_SLOTS] = {0u, 7u};
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_SAVED, d_first);
    /* a switch taken off: the model is forgotten unless it has sounds */
    expect_switches(ask(USB, BRIDGE_OP_SWITCHES, none, WALKER_SLOTS), SETTINGS_FROM_SAVED, none);
    models_in(first);
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_SAVED, (const uint8_t[WALKER_SLOTS]){0u, 0u, 10u, 0u, 6u});

    /* More models than the table holds: the ones not installed make room, the newest stays. */
    for (uint32_t n = 1u; n <= ACTIONS_MAX + 5u; ++n) {
        const uint32_t one[WALKER_SLOTS] = {[1] = 0x100u + n};
        models_in(one);
        static const uint8_t on_9[WALKER_SLOTS] = {0u, 9u};
        assert(ask(USB, BRIDGE_OP_SWITCHES, on_9, WALKER_SLOTS).status == BRIDGE_OK);
    }
    restart();
    const uint32_t newest[WALKER_SLOTS] = {[1] = 0x100u + ACTIONS_MAX + 5u}, oldest[WALKER_SLOTS] = {[1] = 0x101u};
    models_in(newest);
    assert(walker.channel[1] == 8u);
    models_in(oldest);
    assert(walker.channel[1] == WALKER_NO_CHANNEL);

    /* a damaged record: nothing saved, and the reply says so */
    const uint32_t actions_log = CHIP_BYTES - 3u * 4096u;
    for (uint32_t a = actions_log; a < actions_log + 4096u; a += 256u) {
        if (chip[a] != 0xffu) { chip[a + 20] ^= 0x01u; }
    }
    restart();
    models_in(newest);
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_DAMAGED, none);
    /* no external flash: nothing to save them in */
    setup(true);
    expect_switches(ask_empty(USB, BRIDGE_OP_SWITCHES), SETTINGS_FROM_NO_FLASH, none);
    models_in(first);
    assert(ask(USB, BRIDGE_OP_SWITCHES, mine, WALKER_SLOTS).why == BRIDGE_WHY_FLASH);
    memset(chip, 0xff, sizeof(chip));
    restart();
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}
/* AUX_PORT's reply (docs/protocol.md, version 2): what the connector is for since boot and what
 * is saved for the next start, where the first came from, and the baud rates offered. */
static void expect_aux(reply_t r, uint8_t in_use, uint32_t in_use_baud, uint8_t saved, uint32_t saved_baud, uint8_t source)
{
    assert(r.status == BRIDGE_OK && r.len == BRIDGE_AUX_PORT_SIZE && BRIDGE_AUX_PORT_SIZE == 37u);
    const uint8_t *d = r.data;
    assert(d[0] == BRIDGE_AUX_PORT_VERSION && d[1] == in_use && d[2] == saved && d[3] == source);
    assert(get32(d + 4) == in_use_baud && get32(d + 8) == saved_baud && d[12] == AUX_PORT_BAUDS);
    for (unsigned i = 0u; i < AUX_PORT_BAUDS; ++i) { assert(get32(d + 13u + 4u * i) == aux_port_bauds[i]); }
}
static bool settings_blank(void)
{
    for (unsigned i = 0u; i < 4096u; ++i) {
        if (chip[CHIP_SETTINGS + i] != 0xffu) { return false; }
    }
    return true;
}

/* AUX_PORT: what the GPS connector is for is kept in the external flash's settings
 * record and decided once, at the start. */
static void test_aux_port(void)
{
    static const uint8_t audio[5] = {AUX_PORT_AUDIO, 0u, 0u, 0u, 0u}, unused[5] = {AUX_PORT_UNUSED, 0u, 0u, 0u, 0u};
    static const uint8_t slow[5] = {AUX_PORT_COMPUTER, 0x00u, 0xc2u, 0x01u, 0x00u};  /* 115200 */
    static const uint8_t radxa[5] = {AUX_PORT_COMPUTER, 0x60u, 0xe3u, 0x16u, 0x00u}; /* 1500000 */

    /* A new duck: nothing saved, so the audio board. */
    memset(chip, 0xff, sizeof(chip));
    restart();
    assert(aux.role == AUX_PORT_AUDIO && aux.baud == 0u);
    expect_aux(ask_empty(USB, BRIDGE_OP_AUX_PORT), AUX_PORT_AUDIO, 0u, AUX_PORT_AUDIO, 0u, SETTINGS_FROM_DEFAULT);
    assert(ask_empty(USB, BRIDGE_OP_SOUND).status == BRIDGE_OK);

    /* What makes no sense is refused and nothing is written. */
    static const uint8_t no_role[5] = {0u, 0u, 0u, 0u, 0u}, unknown_role[5] = {4u, 0u, 0u, 0u, 0u};
    static const uint8_t odd_baud[5] = {AUX_PORT_COMPUTER, 0x80u, 0x25u, 0u, 0u}; /* 9600: not offered */
    static const uint8_t no_baud[5] = {AUX_PORT_COMPUTER, 0u, 0u, 0u, 0u};
    static const uint8_t audio_baud[5] = {AUX_PORT_AUDIO, 0x00u, 0xc2u, 0x01u, 0x00u};
    assert(ask(USB, BRIDGE_OP_AUX_PORT, no_role, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_AUX_PORT, unknown_role, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_AUX_PORT, odd_baud, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_AUX_PORT, no_baud, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_AUX_PORT, audio_baud, 5u).why == BRIDGE_WHY_VALUE);
    assert(ask(USB, BRIDGE_OP_AUX_PORT, slow, 4u).why == BRIDGE_WHY_MALFORMED);
    assert(ask(USB, BRIDGE_OP_AUX_PORT, slow, 1u).why == BRIDGE_WHY_MALFORMED);
    assert(settings_blank());

    /* The phone picks a computer: saved now, used from the next start. */
    reply_t r = ask(PHONE, BRIDGE_OP_AUX_PORT, slow, 5u);
    expect_aux(r, AUX_PORT_AUDIO, 0u, AUX_PORT_COMPUTER, 115200u, SETTINGS_FROM_DEFAULT); /* in use: still the default */
    assert(!settings_blank());
    assert(ask_empty(USB, BRIDGE_OP_SOUND).status == BRIDGE_OK); /* still the audio board's */
    restart();
    assert(aux.role == AUX_PORT_COMPUTER && aux.baud == 115200u);
    expect_aux(ask_empty(USB, BRIDGE_OP_AUX_PORT), AUX_PORT_COMPUTER, 115200u, AUX_PORT_COMPUTER, 115200u,
               SETTINGS_FROM_SAVED);
    assert(ask_empty(USB, BRIDGE_OP_SOUND).why == BRIDGE_WHY_ABSENT && sounds == 0u); /* no audio board now */
    assert(ask_empty(PHONE, BRIDGE_OP_SOUND).why == BRIDGE_WHY_ABSENT);
    /* The computer on the connector reads and changes what its own port is for like the others
     *; as for them, the change counts from the next start. */
    expect_aux(ask_empty(UART7, BRIDGE_OP_AUX_PORT), AUX_PORT_COMPUTER, 115200u, AUX_PORT_COMPUTER, 115200u,
               SETTINGS_FROM_SAVED);
    expect_aux(ask(UART7, BRIDGE_OP_AUX_PORT, radxa, 5u), AUX_PORT_COMPUTER, 115200u, AUX_PORT_COMPUTER, 1500000u,
               SETTINGS_FROM_SAVED);
    restart();
    assert(aux.role == AUX_PORT_COMPUTER && aux.baud == 1500000u);
    assert(ask(UART7, BRIDGE_OP_AUX_PORT, slow, 5u).status == BRIDGE_OK);
    restart();
    assert(aux.role == AUX_PORT_COMPUTER && aux.baud == 115200u);

    expect_aux(ask(USB, BRIDGE_OP_AUX_PORT, radxa, 5u), AUX_PORT_COMPUTER, 115200u, AUX_PORT_COMPUTER, 1500000u,
               SETTINGS_FROM_SAVED);
    restart();
    assert(aux.role == AUX_PORT_COMPUTER && aux.baud == 1500000u);

    /* Unused: neither the audio board nor a computer. */
    expect_aux(ask(USB, BRIDGE_OP_AUX_PORT, unused, 5u), AUX_PORT_COMPUTER, 1500000u, AUX_PORT_UNUSED, 0u,
               SETTINGS_FROM_SAVED);
    restart();
    assert(aux.role == AUX_PORT_UNUSED && aux.baud == 0u);
    assert(ask_empty(USB, BRIDGE_OP_SOUND).why == BRIDGE_WHY_ABSENT);
    /* And back to the audio board; the last save before the start counts. */
    assert(ask(USB, BRIDGE_OP_AUX_PORT, slow, 5u).status == BRIDGE_OK);
    expect_aux(ask(USB, BRIDGE_OP_AUX_PORT, audio, 5u), AUX_PORT_UNUSED, 0u, AUX_PORT_AUDIO, 0u, SETTINGS_FROM_SAVED);
    restart();
    assert(aux.role == AUX_PORT_AUDIO && ask_empty(PHONE, BRIDGE_OP_SOUND).status == BRIDGE_OK);

    /* A record of version 3 (switch channels by slot before this setting) is not read: the
     * audio board. The record is version 4, the setting right after the version byte. */
    memset(chip, 0xff, sizeof(chip));
    restart();
    static const uint8_t v3[MODEL_SETTINGS_BYTES] = {[0] = 3u, [1] = 7u, [16] = AUX_PORT_UNUSED};
    assert(model_store_settings_save(skill_models_store(), v3) == MODEL_OK);
    restart();
    assert(aux.role == AUX_PORT_AUDIO);
    expect_aux(ask_empty(USB, BRIDGE_OP_AUX_PORT), AUX_PORT_AUDIO, 0u, AUX_PORT_AUDIO, 0u, SETTINGS_FROM_DEFAULT);
    assert(ask(USB, BRIDGE_OP_AUX_PORT, unused, 5u).status == BRIDGE_OK);
    assert(chip[CHIP_SETTINGS + 32u] == 4u && chip[CHIP_SETTINGS + 33u] == AUX_PORT_UNUSED);

    /* A record whose setting makes no sense: the audio board, and the reply says so. */
    static const uint8_t bad[2][MODEL_SETTINGS_BYTES] = {
        {[0] = 4u, [1] = 9u},                                                      /* no such role */
        {[0] = 4u, [1] = AUX_PORT_COMPUTER, [2] = 0x80u, [3] = 0x25u},             /* a computer at 9600 */
    };
    for (unsigned i = 0u; i < 2u; ++i) {
        assert(model_store_settings_save(skill_models_store(), bad[i]) == MODEL_OK);
        restart();
        assert(aux.role == AUX_PORT_AUDIO && aux.baud == 0u);
        expect_aux(ask_empty(USB, BRIDGE_OP_AUX_PORT), AUX_PORT_AUDIO, 0u, AUX_PORT_AUDIO, 0u, SETTINGS_FROM_DAMAGED);
    }

    /* No limit on saves: a save that finds the settings log full erases it and goes on, and
     * what was saved last holds after a restart. */
    expect_aux(ask(USB, BRIDGE_OP_AUX_PORT, radxa, 5u), AUX_PORT_AUDIO, 0u, AUX_PORT_COMPUTER, 1500000u,
               SETTINGS_FROM_DAMAGED); /* in use: the default, for what was saved at the start */
    for (unsigned i = 0u; i <= MODEL_SETTINGS_ENTRIES + 2u; ++i) {
        r = ask(USB, BRIDGE_OP_AUX_PORT, i % 2u == 0u ? unused : radxa, 5u);
        assert(r.status == BRIDGE_OK && r.data[2] == (i % 2u == 0u ? AUX_PORT_UNUSED : AUX_PORT_COMPUTER));
    }
    static const uint8_t no_switches[WALKER_SLOTS] = {0};
    assert(ask(USB, BRIDGE_OP_SWITCHES, no_switches, WALKER_SLOTS).status == BRIDGE_OK);
    restart();
    assert(aux.role == AUX_PORT_UNUSED && aux.baud == 0u);
    r = ask(USB, BRIDGE_OP_AUX_PORT, audio, 5u);
    expect_aux(r, AUX_PORT_UNUSED, 0u, AUX_PORT_AUDIO, 0u, SETTINGS_FROM_SAVED);

    /* No external flash: the audio board, and a save fails and says why (FAILED, FLASH_ABSENT),
     * for the connector as for the switch channels; nothing is saved. */
    setup(true);
    assert(aux.role == AUX_PORT_AUDIO);
    r = ask(USB, BRIDGE_OP_AUX_PORT, radxa, 5u);
    assert(r.status == BRIDGE_FAILED && r.why == BRIDGE_WHY_FLASH && r.len == 0u);
    assert(ask(USB, BRIDGE_OP_SWITCHES, no_switches, WALKER_SLOTS).why == BRIDGE_WHY_FLASH);
    /* where the setting came from, as SWITCHES says it: the flash could not be read */
    expect_aux(ask_empty(USB, BRIDGE_OP_AUX_PORT), AUX_PORT_AUDIO, 0u, AUX_PORT_AUDIO, 0u, SETTINGS_FROM_NO_FLASH);
    assert(ask_empty(USB, BRIDGE_OP_SWITCHES).data[1] == SETTINGS_FROM_NO_FLASH);
}

/* MODELS: a step that does not happen is a failure with its reason, on whichever
 * endpoint; a reply that says OK means it happened. */
static void test_models_failures(void)
{
    static const uint8_t info0[2] = {0u, 0u}, commit[1] = {3u};
    static const uint8_t write0[9] = {2u, 0u, 0u, 0u, 0u, 1u, 2u, 3u, 4u};
    uint8_t begin[2u + MODEL_HEADER_BYTES] = {1u, 1u}; /* slot 1, and a header that is all zero: no model file */
    memset(chip, 0xff, sizeof(chip));
    restart();
    assert(ask_empty(USB, BRIDGE_OP_MODELS).why == BRIDGE_WHY_MALFORMED);
    assert(ask(USB, BRIDGE_OP_MODELS, info0, 1u).why == BRIDGE_WHY_MALFORMED);
    assert(ask(USB, BRIDGE_OP_MODELS, (const uint8_t *)"\x05", 1u).why == BRIDGE_WHY_MALFORMED);
    assert(ask(USB, BRIDGE_OP_MODELS, (const uint8_t *)"\x04", 1u).why == BRIDGE_WHY_MALFORMED); /* CLEAR needs its slot */
    assert(ask(PHONE, BRIDGE_OP_MODELS, write0, sizeof(write0)).why == BRIDGE_WHY_ORDER); /* nothing begun */
    assert(ask(UART7, BRIDGE_OP_MODELS, commit, 1u).why == BRIDGE_WHY_ORDER);
    reply_t r = ask(USB, BRIDGE_OP_MODELS, begin, sizeof(begin));
    assert(r.status == BRIDGE_BAD_REQUEST && r.why == BRIDGE_WHY_MODEL_FILE && r.len == 0u);
    begin[1] = 200u; /* a slot past the chip: a value the board does not take */
    assert(ask(USB, BRIDGE_OP_MODELS, begin, sizeof(begin)).why == BRIDGE_WHY_VALUE);
    /* The slot's info is one more request away: nothing was begun, nothing ended badly. */
    r = ask(USB, BRIDGE_OP_MODELS, info0, 2u);
    assert(r.status == BRIDGE_OK && r.len == BRIDGE_MODELS_SIZE && r.data[0] == BRIDGE_MODELS_VERSION);
    assert(r.data[1] == BRIDGE_PROGRESS_NONE && r.data[2] == BRIDGE_DONE && get32(r.data + 16) == 0u);
    /* How an erase ended is a reason of the same table (the progress head's byte 2). */
    skill_models_store()->erase = BRIDGE_PROGRESS_FAILED;
    skill_models_store()->erase_result = (uint8_t)MODEL_CRC_MISMATCH;
    r = ask(USB, BRIDGE_OP_MODELS, info0, 2u);
    assert(r.status == BRIDGE_OK && r.data[1] == BRIDGE_PROGRESS_FAILED && r.data[2] == BRIDGE_WHY_FLASH);
    skill_models_store()->erase_result = (uint8_t)MODEL_SPI_ERROR;
    assert(ask(USB, BRIDGE_OP_MODELS, info0, 2u).data[2] == BRIDGE_WHY_FLASH);

    /* Without the chip every upload step fails the same way, and reading still answers. */
    setup(true);
    begin[1] = 1u;
    r = ask(USB, BRIDGE_OP_MODELS, begin, sizeof(begin));
    assert(r.status == BRIDGE_FAILED && r.why == BRIDGE_WHY_FLASH && r.len == 0u);
    assert(ask(USB, BRIDGE_OP_MODELS, info0, 2u).status == BRIDGE_OK);
}

/* test_host replies, for tools/check_status.py: MODELS, SWITCHES, AUX_PORT and CALIBRATE
 * as the firmware packs them, every field first set to a value of its own, each as "NAME HEX" and
 * then "NAMEref KEY=VALUE ...", the values onboard.py must decode them to (a dotted key is nested,
 * a comma list a list). */
static void put_hex(const char *name, reply_t r)
{
    assert(r.status == BRIDGE_OK);
    printf("%s ", name);
    for (size_t i = 0u; i < r.len; ++i) { printf("%02x", r.data[i]); }
    printf("\n");
}

static void replies_models(void)
{
    for (unsigned s = 0u; s < WALKER_SLOTS; ++s) {
        walker_slot_stats_t *st = &walker.t.slot[s];
        st->loads = 100u + s;
        st->load_failures = 200u + s;
        st->done = 300u + s;
        st->timeouts = 400u + s;
        st->load_cycles = CYCLES_PER_US * (5000u + s);
    }
    model_store_t *store = skill_models_store();
    store->erase = BRIDGE_PROGRESS_RUNNING;
    store->upload = MODEL_UPLOAD_ERASING;
    store->upload_slot = 3u;
    store->blocks = 4u;
    store->erased = 3u;
    store->erase_waiting = true;
    store->written = 1234u;
    store->upload_header.payload_bytes = 200000u;
    store->loads = 7u;
    store->load_failures = 2u;
    store->load_cycles = CYCLES_PER_US * 1500u;
    /* the asked slot's header, as the store keeps it while it reads the slot back */
    store->resident_slot = 3u;
    store->resident_known = true;
    store->holds = MODEL_HOLDS_READING;
    const walker_params_t params = {.command = WALKER_COMMAND_HOLD, .trigger = WALKER_BY_HAND, .flags = 7u, .tilt_deg = 25u,
                                    .steps = 300u, .min_steps = 12u, .phase_steps = 0u, .mouth_steps = 3u,
                                    .leg_alpha = 0.375f, .head_alpha = 0.5f};
    store->resident = (model_header_t){.params = params, .weights = 2u, .selftest_count = 7u, .payload_bytes = 123456u,
                                       .payload_crc = 0xdeadbeefu, .onnx_sha_prefix = 0x12345678u, .name = "sit-test"};
    static const uint8_t sit[2] = {0u, 3u};
    put_hex("models", ask(USB, BRIDGE_OP_MODELS, sit, sizeof(sit)));
    const walker_slot_stats_t *st = &walker.t.slot[3];
    printf("modelsref version=1 progress.state=1 progress.why=0 progress.which=3 progress.done=131072 "
           "progress.total=262144 written=1234 upload_bytes=200000 slot=3 slot_state=1 command=3 weights=2 selftest_count=7 "
           "payload_bytes=123456 payload_crc=3735928559 onnx_sha=305419896 name=sit-test selftest_error=-1 uses=%u "
           "not_ready=%u done=%u timeouts=%u prepare_us=%u jedec0=239 jedec1=64 jedec2=21 holds=1 resident_slot=3 "
           "loads=7 load_failures=2 read_us=1500 trigger=0 flags=7 tilt_deg=25 steps=300 min_steps=12 phase_steps=0 "
           "mouth_steps=3 leg_alpha=0.375 head_alpha=0.5\n",
           st->loads, st->load_failures, st->done, st->timeouts, st->load_cycles / CYCLES_PER_US);
    store->erase = BRIDGE_PROGRESS_FAILED;
    store->erase_result = MODEL_TIMEOUT;
    store->upload = MODEL_UPLOAD_IDLE;
    put_hex("models", ask(USB, BRIDGE_OP_MODELS, sit, sizeof(sit)));
    printf("modelsref progress.state=3 progress.why=%u upload_bytes=0\n", (unsigned)BRIDGE_WHY_FLASH);
    /* a slot past the walker's fifteen: no model of the walker's, so zero there */
    static const uint8_t other[2] = {0u, WALKER_SLOTS};
    put_hex("models", ask(PHONE, BRIDGE_OP_MODELS, other, sizeof(other)));
    printf("modelsref slot=%u slot_state=4 selftest_error=0 uses=0 not_ready=0 done=0 timeouts=0 prepare_us=0\n", WALKER_SLOTS);
}

static void replies_settings(void)
{
    const uint32_t network[WALKER_SLOTS] = {[1] = 1u, [2] = 2u, [4] = 4u, [5] = 5u, [14] = 14u};
    models_in(network);
    static const uint8_t mine[WALKER_SLOTS] = {0u, 11u, 12u, 0u, 13u, 14u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 16u};
    const reply_t c = ask(PHONE, BRIDGE_OP_SWITCHES, mine, sizeof(mine));
    put_hex("switches", c);
    printf("switchesref version=1 source=1 channels=0,11,12,0,13,14,0,0,0,0,0,0,0,0,16 allowed_mask=%u "
           "allowed=6,7,9,10,11,12,13,14,15,16\n", 0xff60u);
    static const uint8_t radxa[5] = {AUX_PORT_COMPUTER, 0x60u, 0xe3u, 0x16u, 0x00u}; /* 1500000 */
    static const uint8_t audio[5] = {AUX_PORT_AUDIO, 0u, 0u, 0u, 0u};
    assert(ask(USB, BRIDGE_OP_AUX_PORT, radxa, sizeof(radxa)).status == BRIDGE_OK);
    restart();
    put_hex("aux", ask(UART7, BRIDGE_OP_AUX_PORT, audio, sizeof(audio)));
    printf("auxref version=1 role=3 baud=1500000 saved_role=2 saved_baud=0 source=1 baud_count=%u bauds=",
           AUX_PORT_BAUDS);
    for (unsigned i = 0u; i < AUX_PORT_BAUDS; ++i) { printf(i == 0u ? "%u" : ",%u", aux_port_bauds[i]); }
    printf("\n");
}

/* A slot's moment in a cue table as SOUND 04 and 05 carry it: its tracks. */
static uint8_t *cue_at(uint8_t *table, unsigned slot, unsigned moment)
{
    return table + MOTION_CUE_TRACKS * (MOTION_CUE_MOMENTS * slot + moment);
}

static void set_cue(uint8_t *table, unsigned slot, unsigned moment, const uint8_t tracks[MOTION_CUE_TRACKS])
{
    memcpy(cue_at(table, slot, moment), tracks, MOTION_CUE_TRACKS);
}

/* SOUND 04/05: a table saved from the phone, every moment of every action slot
 * with none to three calls of its own. */
static void replies_cues(void)
{
    uint32_t network[WALKER_SLOTS] = {0};
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) { network[s] = 0x500u + s; } /* a model in every action slot */
    models_in(network);
    uint8_t save[1u + MOTION_CUES_BYTES] = {5u};
    unsigned call = 9u; /* the first call: 1-8 are the spoken alerts */
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
        for (unsigned m = 0u; m < MOTION_CUE_MOMENTS; ++m) {
            for (unsigned i = 0u; i < (s + m) % (MOTION_CUE_TRACKS + 1u); ++i) {
                cue_at(save + 1, s, m)[i] = (uint8_t)call;
                call = call == SOUND_TRACKS ? 9u : call + 1u;
            }
        }
    }
    put_hex("cues", ask(PHONE, BRIDGE_OP_SOUND, save, sizeof(save)));
    static const char *const moments[MOTION_CUE_MOMENTS] = {"start", "mouth", "done", "hold", "release"};
    printf("cuesref source=1");
    for (unsigned s = 0u; s < WALKER_SLOTS; ++s) {
        for (unsigned m = 0u; m < MOTION_CUE_MOMENTS; ++m) {
            const uint8_t *t = cue_at(save + 1, s, m);
            printf(" cues.%u.%s=%u,%u,%u", s, moments[m], t[0], t[1], t[2]);
        }
    }
    printf("\n");
}

static void replies_calibrate(void)
{
    calib.state = CALIB_CAPTURE_FAILED;
    calib.result = CALIB_TILT;
    calib.kind = CALIB_SAMPLE_NOSE;
    calib.elapsed_ms = 4321u;
    calib.samples = 432u;
    calib.storage = CALIB_STORAGE_OLDER;
    calib.source[0] = CALIB_SOURCE_STORED;
    calib.source[1] = CALIB_SOURCE_REJECTED;
    calib.preview.joints_mask = 0x0001u;
    calib.preview.joints[0] = *joint_limits_active().limits;
    calib.level.state = 1u;
    calib.nose.state = 2u;
    calib.stored.joints_mask = 0x1234u;
    const char *head = "version=1 progress.state=3 progress.why=112 progress.which=3 progress.done=4321 "
                       "progress.total=10000 storage=5 src_joints=1 src_imu=2 preview=1 imu_done=1 samples=432 "
                       "stored_joints=4660";
    /* the set in force: the joints in bus order, the IMU's mounting */
    static const uint8_t in_force[2] = {0u, 0u};
    put_hex("calibrate", ask(USB, BRIDGE_OP_CALIBRATE, in_force, sizeof(in_force)));
    printf("calibrateref %s present=3 date=%u imu_id=%u", head, joint_limits_active().date, attitude_imu_id());
    for (unsigned i = 0u; i < JOINT_COUNT; ++i) {
        const joint_table_t t = joint_limits_active();
        for (size_t k = 0u; k < t.count; ++k) {
            if (t.limits[k].id != joint_ids[i]) { continue; }
            const joint_limit_t *j = &t.limits[k];
            printf(" joints.%u.id=%u joints.%u.sign=%d joints.%u.zero=%u joints.%u.lo=%u joints.%u.hi=%u", i, j->id, i,
                   j->sign, i, j->zero_raw, i, j->min_raw, i, j->max_raw);
        }
    }
    const attitude_calibration_t *a = &attitude_calibration; /* nothing stored: the compiled mounting */
    for (unsigned r = 0u; r < 3u; ++r) {
        printf(" rotation.%u=%.9g,%.9g,%.9g", r, (double)(float)a->rotation[r][0], (double)(float)a->rotation[r][1],
               (double)(float)a->rotation[r][2]);
    }
    printf(" gyro_bias_dps=%.9g,%.9g,%.9g\n", (double)(float)a->gyro_bias_dps[0], (double)(float)a->gyro_bias_dps[1],
           (double)(float)a->gyro_bias_dps[2]);
    /* the report */
    calib.joint_state = 2u;
    calib.joint_result = CALIB_MOVED;
    calib.joint_pose = CALIB_POSE_STRAIGHT_LEGS;
    calib.joint_mask = 0x4005u;
    const int32_t rows[3][6] = {{2100, 3, 2101, 1000, 3000, CALIB_J_SELECTED | CALIB_J_MOVED},
                                {-5, 0, 0, 0, 40, CALIB_J_SELECTED},
                                {4095, 65535, -32768, 32767, 7, CALIB_J_SELECTED | CALIB_J_CLAMPED}};
    const unsigned at[3] = {0u, 2u, 14u};
    for (unsigned k = 0u; k < 3u; ++k) {
        calib_joint_result_t *r = &calib.joints[at[k]];
        r->median = rows[k][0];
        r->spread = rows[k][1];
        r->zero = rows[k][2];
        r->lo = rows[k][3];
        r->hi = rows[k][4];
        r->flags = (uint8_t)rows[k][5];
    }
    calib.level = (calib_imu_pose_t){.samples = 1001u, .state = 1u, .result = 0u, .mean_accel_g = {0.25, -0.5, 1.0},
                                     .mean_gyro_dps = {0.125, 0.0625, -2.0}, .max_std_accel_g = 0.0078125,
                                     .max_std_gyro_dps = 0.03125, .max_angle_deg = 0.5};
    calib.nose = (calib_imu_pose_t){.samples = 999u, .state = 2u, .result = CALIB_BODY_MOVED, .mean_accel_g = {-0.5, 0.0, 0.875},
                                    .mean_gyro_dps = {1.0, 2.0, 3.0}, .max_std_accel_g = 0.25, .max_std_gyro_dps = 4.0,
                                    .max_angle_deg = 12.5};
    calib.solution.state = 2u;
    calib.solution.result = CALIB_TILT;
    calib.solution.tilt_deg = 5.5;
    calib.solution.gyro_diff_dps = 0.375;
    static const uint8_t report[2] = {0u, 3u};
    put_hex("calibrate", ask(PHONE, BRIDGE_OP_CALIBRATE, report, sizeof(report)));
    printf("calibrateref %s joint_state=2 joint_result=105 joint_pose=1 joint_mask=16389", head);
    static const char *const names[6] = {"median", "spread", "zero", "lo", "hi", "flags"};
    for (unsigned i = 0u; i < JOINT_COUNT; ++i) {
        const int32_t *row = NULL; /* a joint not selected: nothing reported, zero */
        for (unsigned k = 0u; k < 3u; ++k) { row = at[k] == i ? rows[k] : row; }
        for (unsigned f = 0u; f < 6u; ++f) {
            /* what the reply's fields hold of it: median, zero, lo, hi i16; spread u16 */
            int32_t v = row != NULL ? row[f] : 0;
            v = f == 1u ? (v > 0xffff ? 0xffff : v) : f == 5u ? v : v < -32768 ? -32768 : v > 32767 ? 32767 : v;
            printf(" report.%u.%s=%d", i, names[f], (int)v);
        }
    }
    printf(" level.samples=1001 level.state=1 level.result=0 level.accel_g=0.25,-0.5,1 "
           "level.gyro_dps=0.125,0.0625,-2 level.std_accel_g=0.0078125 level.std_gyro_dps=0.03125 level.max_angle_deg=0.5 "
           "nose.samples=999 nose.state=2 nose.result=110 nose.accel_g=-0.5,0,0.875 nose.gyro_dps=1,2,3 "
           "nose.std_accel_g=0.25 nose.std_gyro_dps=4 nose.max_angle_deg=12.5 solve_state=2 solve_result=112 tilt_deg=5.5 "
           "gyro_diff_dps=0.375\n");
}

static int replies(void)
{
    memset(chip, 0xff, sizeof(chip));
    restart();
    replies_models();
    memset(chip, 0xff, sizeof(chip));
    restart();
    replies_settings();
    replies_calibrate();
    restart(); /* the audio board on the GPS connector again, as replies_settings saved it */
    replies_cues();
    return 0;
}

static unsigned variant_bit(enum sound_event event)
{
    assert(sound_frame[3] == 15 && sound_frame[5] == 1);
    for (unsigned i = 0; i < cue_sizes[event]; ++i) {
        if (sound_frame[6] == cue_tracks[event][i]) { return 1u << i; }
    }

    return 0;
}

static unsigned variant(enum sound_event event)
{
    unsigned bit = variant_bit(event);
    assert(bit && "wrong cue for motion");
    return bit;
}

/* The last track played was one of a moment's calls: its bit among them. */
static unsigned of_cue(const uint8_t tracks[MOTION_CUE_TRACKS])
{
    assert(sound_frame[3] == 15 && sound_frame[5] == 1);
    for (unsigned i = 0; i < MOTION_CUE_TRACKS; ++i) {
        if (tracks[i] != 0u && sound_frame[6] == tracks[i]) { return 1u << i; }
    }
    assert(!"wrong call for the moment");
    return 0;
}

/* Preset mixes (sounds/factory-v1.json "mixes", tools/factory_audio.py MIXES) by track, what the
 * model library gives the five actions of 2026-11, and the three coos it gives Shy. */
static const uint8_t MIX_PICK_START[3] = {38, 43, 29}, MIX_PICK[3] = {26, 48, 25}, MIX_PICK_END[3] = {24, 39, 30},
                     MIX_ROLL[3] = {13, 11, 20}, MIX_GETUP[3] = {23, 32, 41}, MIX_SIT[3] = {17, 22, 19},
                     MIX_SIT_UP[3] = {27, 37, 35}, MIX_EXPRESSIVE[3] = {15, 95, 16}, SHY_COOS[3] = {93, 74, 75};
static const uint8_t LAUGH[3] = {95}, WHEEE[3] = {83};

/* An action running in slot s, as the default layout installs them, with the parameters
 * tools/export_model.py ACTIONS gives each. What they sound like is their models' settings
 *: nothing until saved; install_actions saves what the model library gives. */
enum { PICK = 1, ROLL = 2, GETUP = 3, SIT = 4, EXPRESSIVE = 5, SHY = 6, OWN = 7 };
static const walker_params_t motion_params[WALKER_SLOTS] = {
    [PICK] = {.command = WALKER_COMMAND_PHASE, .flags = WALKER_FALL_RULE, .tilt_deg = 55u, .steps = 180u,
              .phase_steps = 200u, .mouth_steps = 80u, .leg_alpha = 0.35f, .head_alpha = 0.45f},
    [ROLL] = {.command = WALKER_COMMAND_ZERO, .flags = WALKER_ENDS_STOOD, .steps = 250u,
              .min_steps = 95u, .leg_alpha = 0.15f, .head_alpha = 0.15f},
    [GETUP] = {.command = WALKER_COMMAND_ZERO, .trigger = WALKER_BY_FALL, .flags = WALKER_ENDS_STOOD,
               .leg_alpha = 0.45f, .head_alpha = 0.45f},
    [SIT] = {.command = WALKER_COMMAND_HOLD, .flags = WALKER_ENDS_STOOD | WALKER_STOOD_KNEES,
             .tilt_deg = 25u, .leg_alpha = 0.35f, .head_alpha = 0.45f},
    [EXPRESSIVE] = {.command = WALKER_COMMAND_PHASE, .tilt_deg = 25u, .steps = 150u,
                    .phase_steps = 150u, .leg_alpha = 0.35f, .head_alpha = 0.45f},
    [SHY] = {.command = WALKER_COMMAND_PHASE, .tilt_deg = 25u, .steps = 175u,
             .phase_steps = 175u, .leg_alpha = 0.35f, .head_alpha = 0.45f},
    /* an action of the user's own in a slot past the default layout: the roll's parameters */
    [OWN] = {.command = WALKER_COMMAND_ZERO, .flags = WALKER_ENDS_STOOD, .steps = 250u,
             .min_steps = 95u, .leg_alpha = 0.15f, .head_alpha = 0.15f},
};

/* Each slot's network, the model library's sounds for the five of 2026-11 (preset mixes) and Shy (three
 * coos), none for the user's own one in slot 7. The settings follow the networks, so after a restart
 * putting the networks back is enough. */
static const uint32_t action_networks[WALKER_SLOTS] = {
    [PICK] = 0x7101u, [ROLL] = 0x7102u, [GETUP] = 0x7103u, [SIT] = 0x7104u, [EXPRESSIVE] = 0x7105u, [SHY] = 0x7106u,
    [OWN] = 0x7107u,
};
static void install_actions(bool save_cues)
{
    models_in(action_networks);
    if (!save_cues) { return; }
    static uint8_t save[1u + MOTION_CUES_BYTES];
    memset(save, 0, sizeof(save));
    save[0] = 5u;
    uint8_t *t = save + 1;
    set_cue(t, PICK, MOTION_CUE_START, MIX_PICK_START);
    set_cue(t, PICK, MOTION_CUE_MOUTH_CLOSED, MIX_PICK);
    set_cue(t, PICK, MOTION_CUE_DONE, MIX_PICK_END);
    set_cue(t, ROLL, MOTION_CUE_START, MIX_ROLL);
    set_cue(t, GETUP, MOTION_CUE_DONE, MIX_GETUP);
    set_cue(t, SIT, MOTION_CUE_HOLD_ON, MIX_SIT);
    set_cue(t, SIT, MOTION_CUE_HOLD_OFF, MIX_SIT_UP);
    set_cue(t, EXPRESSIVE, MOTION_CUE_START, MIX_EXPRESSIVE);
    set_cue(t, SHY, MOTION_CUE_START, SHY_COOS);
    assert(ask(USB, BRIDGE_OP_SOUND, save, sizeof(save)).status == BRIDGE_OK);
}

static void acting(unsigned slot)
{
    walker_action_make(&walker.action[slot], &motion_params[slot]);
    walker.slot = (uint8_t)slot;
    walker.action_step = 0u;
    walker.state = WALKER_ACTING;
}

/* The volume, then 150 ms later the track. */
static void queued_then_played(void)
{
    sound_poll();
    now += 160;
    sound_poll();
}

static void test_motion_sound(void)
{
    memset(chip, 0xff, sizeof(chip));
    restart();
    install_actions(true);
    const uint8_t read[] = {0}, on[] = {1, 1, 3}, off[] = {1, 0, 3}, bad[] = {1, 1, 31};
    for (unsigned port = 0; port < ENDPOINTS; ++port) {
        reply_t r = ask(port, BRIDGE_OP_SOUND, read, sizeof(read));
        assert(r.status == BRIDGE_OK && r.len == 2 && !r.data[0] && r.data[1] == (port == USB ? 20 : off[2]));
        assert(ask(port, BRIDGE_OP_SOUND, bad, sizeof(bad)).why == BRIDGE_WHY_VALUE);
        assert(ask(port, BRIDGE_OP_SOUND, on, sizeof(on)).status == BRIDGE_OK);
        assert(ask(port, BRIDGE_OP_SOUND, off, sizeof(off)).status == BRIDGE_OK);
    }
    assert(ask(PHONE, BRIDGE_OP_SOUND, on, sizeof(on)).status == BRIDGE_OK);
    const uint8_t keep_audio[] = {AUX_PORT_AUDIO, 0, 0, 0, 0};
    assert(ask(USB, BRIDGE_OP_AUX_PORT, keep_audio, sizeof(keep_audio)).status == BRIDGE_OK);
    restart();
    install_actions(false); /* their sounds were saved by network */
    assert(ask(USB, BRIDGE_OP_SOUND, read, sizeof(read)).data[0] == 1);

    walker.state = WALKER_WALKING;
    sound_poll();
    walker.t.cmd[0] = 0.1f;
    ++walker.t.policy_steps;
    sound_poll();
    assert(sounds == 1 && sound_frame[3] == 6 && sound_frame[6] == 3);
    now += 160;
    sound_poll();
    assert(sounds == 2 && sound_frame[3] == 15 && sound_frame[5] == 1 && variant(CUE_WALK));
    sound_poll();
    assert(sounds == 2);

    /* the pick: as it starts, as the mouth closes, as it hands back */
    acting(PICK);
    walker.action_step = motion_params[PICK].mouth_steps;
    queued_then_played();
    of_cue(MIX_PICK_START);
    ++walker.action_step;
    queued_then_played();
    of_cue(MIX_PICK);
    ++walker.t.slot[PICK].done;
    walker.state = WALKER_WALKING;
    queued_then_played();
    of_cue(MIX_PICK_END);
    walker.t.mouth_deg = 30;
    ++walker.t.policy_steps;
    queued_then_played();
    assert(variant_bit(CUE_MOUTH) || variant_bit(CUE_MOUTHLONG));
    const unsigned held = sounds;
    ++walker.t.policy_steps;
    sound_poll();
    assert(sounds == held);
    unsigned long_count = 0, long_seen = 0, last_long = 0;
    bool long_playing = false;
    /* Start with a fresh bank so the first observed long draw begins a round. */
    restart();
    install_actions(false);
    walker.state = WALKER_WALKING;
    for (unsigned i = 0; i < 600; ++i) {
        const unsigned before_close = sounds;
        walker.t.mouth_deg = 0;
        ++walker.t.policy_steps;
        sound_poll();
        assert(sounds == before_close + long_playing);
        if (long_playing) { assert(sound_frame[3] == 0x16); }
        walker.t.mouth_deg = 30;
        ++walker.t.policy_steps;
        queued_then_played();
        unsigned bit = variant_bit(CUE_MOUTHLONG);
        long_playing = bit != 0;
        if (bit) {
            assert(bit != last_long && !(long_seen & bit));
            last_long = bit;
            long_seen |= bit;
            if (++long_count % 6u == 0) { assert(long_seen == 63); long_seen = 0; }
        } else {
            assert(variant(CUE_MOUTH));
        }
    }
    assert(long_count > 75 && long_count < 165);
    acting(ROLL);
    queued_then_played();
    assert(sound_frame[3] == 0x0f && of_cue(MIX_ROLL));
    /* the sit: with the hold command, holding the switch and letting go */
    acting(SIT);
    walker.t.cmd[0] = 1;
    ++walker.t.policy_steps;
    queued_then_played();
    of_cue(MIX_SIT);
    walker.t.cmd[0] = 0;
    ++walker.t.policy_steps;
    queued_then_played();
    of_cue(MIX_SIT_UP);

    acting(GETUP);
    sound_poll();
    walker.state = WALKER_WALKING;
    ++walker.t.slot[GETUP].done;
    queued_then_played();
    of_cue(MIX_GETUP);

    /* a moment's calls in turn, none twice in a round, no call twice in a row across rounds (preset
     * three-call mix) */
    unsigned mixed = 0, last_mixed = 0;
    for (unsigned i = 0; i < 12; ++i) {
        acting(EXPRESSIVE);
        queued_then_played();
        const unsigned bit = of_cue(MIX_EXPRESSIVE);
        assert(!(mixed & bit) && bit != last_mixed);
        mixed |= bit;
        last_mixed = bit;
        if (i % 3u == 2u) { assert(mixed == 7u); mixed = 0; }
        walker.state = WALKER_WALKING;
        sound_poll();
    }
    acting(SHY);
    queued_then_played();
    of_cue(SHY_COOS);
    walker.state = WALKER_WALKING;
    walker.t.mouth_deg = 0;
    sound_poll();
    unsigned seen = 0;
    unsigned last = 0;
    for (unsigned i = 0; i < 12; ++i) {
        walker.state = WALKER_STANDING_UP;
        queued_then_played();
        unsigned bit = variant(CUE_STAND);
        assert(bit != last && !(bit & seen));
        seen |= bit;
        last = bit;
        if (i % 3u == 2u) { assert(seen == 7u); seen = 0; }
        walker.state = WALKER_WALKING;
        sound_poll();
    }
    /* An action without sounds stays quiet, start to end. */
    const unsigned before = sounds;
    acting(OWN);
    for (unsigned i = 0; i < 5; ++i) {
        ++walker.action_step;
        ++walker.t.policy_steps;
        queued_then_played();
    }
    ++walker.t.slot[OWN].done;
    walker.state = WALKER_WALKING;
    queued_then_played();
    assert(sounds == before);
    /* A pending new action is cancelled when torque is released. */
    acting(ROLL);
    sound_poll();
    walker.state = WALKER_IDLE;
    queued_then_played();
    assert(sound_frame[3] == 0x16);
    assert(ask(USB, BRIDGE_OP_SOUND, off, sizeof(off)).status == BRIDGE_OK);
    restart();
    assert(ask(USB, BRIDGE_OP_SOUND, read, sizeof(read)).data[0] == 0);
}

/* SOUND 04 and 05: each slot's calls, read and saved on every endpoint, kept over a
 * restart, and what plays follows them. */
static void test_motion_cues(void)
{
    memset(chip, 0xff, sizeof(chip));
    restart();
    const uint8_t read[] = {4}, enable[] = {1, 1, 20};
    static const uint8_t nothing[MOTION_CUES_BYTES] = {0};
    for (unsigned port = 0; port < ENDPOINTS; ++port) {
        const reply_t r = ask(port, BRIDGE_OP_SOUND, read, sizeof(read));
        assert(r.status == BRIDGE_OK && r.len == BRIDGE_SOUND_CUES_SIZE && r.data[0] == SETTINGS_FROM_DEFAULT);
        assert(memcmp(r.data + 1, nothing, MOTION_CUES_BYTES) == 0); /* nothing installed */
    }
    install_actions(false);
    reply_t r = ask(USB, BRIDGE_OP_SOUND, read, sizeof(read));
    assert(r.data[0] == SETTINGS_FROM_DEFAULT && memcmp(r.data + 1, nothing, MOTION_CUES_BYTES) == 0); /* new models: no sounds */
    static uint8_t save[1u + MOTION_CUES_BYTES];
    memset(save, 0, sizeof(save));
    save[0] = 5u;
    set_cue(save + 1, OWN, MOTION_CUE_START, LAUGH);
    set_cue(save + 1, OWN, MOTION_CUE_DONE, WHEEE);
    static const struct { unsigned slot, moment; uint8_t tracks[MOTION_CUE_TRACKS]; } bad[] = {
        {WALKER_WALK_SLOT, MOTION_CUE_START, {25}},        /* the walk slot */
        {8u, MOTION_CUE_START, {25}},                      /* an empty slot */
        {OWN, MOTION_CUE_HOLD_OFF, {3}},                   /* a spoken alert, not a call */
        {OWN, MOTION_CUE_HOLD_OFF, {SOUND_TRACKS + 1u}},   /* no such track */
        {OWN, MOTION_CUE_HOLD_OFF, {25, 26, 25}},          /* a call twice */
        {OWN, MOTION_CUE_HOLD_OFF, {0, 25}},               /* the 0s come last */
    };
    static uint8_t wrong[sizeof(save)];
    for (unsigned i = 0u; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        memcpy(wrong, save, sizeof(save));
        set_cue(wrong + 1, bad[i].slot, bad[i].moment, bad[i].tracks);
        assert(ask(i % 2u ? UART7 : USB, BRIDGE_OP_SOUND, wrong, sizeof(wrong)).why == BRIDGE_WHY_VALUE);
    }
    assert(ask(PHONE, BRIDGE_OP_SOUND, save, sizeof(save) - 1u).why == BRIDGE_WHY_MALFORMED);
    walker.state = WALKER_WALKING; /* only limp */
    assert(ask(USB, BRIDGE_OP_SOUND, save, sizeof(save)).why == BRIDGE_WHY_WALKING);
    walker.state = WALKER_IDLE;
    for (unsigned port = 0; port < ENDPOINTS; ++port) {
        r = ask(port, BRIDGE_OP_SOUND, save, sizeof(save));
        assert(r.status == BRIDGE_OK && r.len == BRIDGE_SOUND_CUES_SIZE && r.data[0] == SETTINGS_FROM_SAVED);
        assert(memcmp(r.data + 1, save + 1, MOTION_CUES_BYTES) == 0);
    }
    /* more saves than the log has records: it starts over, the newest kept */
    for (unsigned i = 0u; i < 20u; ++i) {
        const uint8_t calls[MOTION_CUE_TRACKS] = {(uint8_t)(i % 3u ? 20u + i % 3u : 0u)};
        set_cue(save + 1, PICK, MOTION_CUE_START, calls);
        assert(ask(USB, BRIDGE_OP_SOUND, save, sizeof(save)).status == BRIDGE_OK);
    }
    restart();
    install_actions(false);
    r = ask(PHONE, BRIDGE_OP_SOUND, read, sizeof(read));
    assert(r.data[0] == SETTINGS_FROM_SAVED && memcmp(r.data + 1, save + 1, MOTION_CUES_BYTES) == 0);
    uint8_t got[MOTION_CUE_TRACKS];
    assert(actions_cue(PICK, MOTION_CUE_START, got) == 1u && got[0] == 21u);
    assert(actions_cue(WALKER_WALK_SLOT, MOTION_CUE_START, got) == 0u && got[0] == 0u);

    /* the sounds follow the model: the user's own one moved to slot 9, a new model in 7 */
    uint32_t moved[WALKER_SLOTS];
    memcpy(moved, action_networks, sizeof(moved));
    moved[9] = moved[OWN];
    moved[OWN] = 0x7999u;
    models_in(moved);
    assert(actions_cue(9u, MOTION_CUE_START, got) == 1u && got[0] == LAUGH[0]);
    assert(actions_cue(OWN, MOTION_CUE_START, got) == 0u);
    install_actions(false);

    /* what plays follows the table: the user's own action laughs, the roll is quiet now (no link
     * notices: the phone asked) */
    const uint8_t no_links[] = {3, 0};
    assert(ask(USB, BRIDGE_OP_SOUND, no_links, sizeof(no_links)).status == BRIDGE_OK);
    assert(ask(USB, BRIDGE_OP_SOUND, enable, sizeof(enable)).status == BRIDGE_OK);
    walker.state = WALKER_WALKING;
    sound_poll();
    acting(OWN);
    queued_then_played();
    of_cue(LAUGH);
    const unsigned before_roll = sounds;
    acting(ROLL);
    queued_then_played();
    assert(sounds == before_roll);
    /* a long call an action's moment plays is not cut short as the walk's mouth stays closed */
    acting(OWN);
    sound_poll();
    walker.state = WALKER_WALKING;
    ++walker.t.slot[OWN].done;
    queued_then_played();
    of_cue(WHEEE);
    const unsigned playing = sounds;
    ++walker.t.policy_steps;
    sound_poll();
    now += 1000;
    sound_poll();
    assert(sounds == playing);

    /* a damaged record: nothing saved, said so */
    const uint32_t actions_log = CHIP_BYTES - 3u * 4096u;
    for (uint32_t a = actions_log; a < actions_log + 4096u; a += 256u) {
        if (chip[a] != 0xffu) { chip[a + 20] ^= 0x01u; }
    }
    restart();
    install_actions(false);
    r = ask(USB, BRIDGE_OP_SOUND, read, sizeof(read));
    assert(r.data[0] == SETTINGS_FROM_DAMAGED && memcmp(r.data + 1, nothing, MOTION_CUES_BYTES) == 0);
    /* no external flash: nothing to save them in */
    setup(true);
    install_actions(false);
    r = ask(USB, BRIDGE_OP_SOUND, read, sizeof(read));
    assert(r.data[0] == SETTINGS_FROM_NO_FLASH && memcmp(r.data + 1, nothing, MOTION_CUES_BYTES) == 0);
    assert(ask(USB, BRIDGE_OP_SOUND, save, sizeof(save)).why == BRIDGE_WHY_FLASH);
}

static void test_mouth_long_close(void)
{
    const uint8_t enable[] = {1, 1, 20}, manual_play[] = {0x0f, 1, 1, 0};
    memset(chip, 0xff, sizeof(chip));
    restart();
    assert(ask(USB, BRIDGE_OP_SOUND, enable, sizeof(enable)).status == BRIDGE_OK);
    enum { CLOSE_PENDING, CLOSE_FINISHED, CLOSE_AFTER_MANUAL_PLAY };
    for (unsigned scenario = CLOSE_PENDING; scenario <= CLOSE_AFTER_MANUAL_PLAY; ++scenario) {
        restart();
        now = 1008; /* Seed the first draw to pick a long call. */
        walker.state = WALKER_WALKING;
        walker.t.mouth_deg = 30;
        ++walker.t.policy_steps;
        sound_poll();
        assert(sounds == 1 && sound_frame[3] == 6);
        if (scenario != CLOSE_PENDING) {
            now += 150;
            sound_poll();
            assert(sounds == 2 && variant(CUE_MOUTHLONG));
            if (scenario == CLOSE_FINISHED) {
                now += mouth_long_track_ms[sound_frame[6]];
            } else {
                assert(ask(USB, BRIDGE_OP_SOUND, manual_play, sizeof(manual_play)).status == BRIDGE_OK);
            }
        }
        const unsigned before_close = sounds;
        walker.t.mouth_deg = 0;
        ++walker.t.policy_steps;
        sound_poll();
        now += 200;
        sound_poll();
        assert(sounds == before_close);
    }
}

static void test_servo_link_alert(void)
{
    const uint8_t enable[] = {1, 1, 20}, stop[] = {0x16, 0, 0, 0};
    const walker_stop_t reasons[] = {WALKER_STOP_BUS_ERROR, WALKER_STOP_FEEDBACK_LOST,
                                     WALKER_STOP_FEEDBACK_LOST, WALKER_STOP_NONE};
    for (unsigned i = 0; i < sizeof(reasons) / sizeof(reasons[0]); ++i) {
        memset(chip, 0xff, sizeof(chip));
        restart();
        assert(ask(USB, BRIDGE_OP_SOUND, enable, sizeof(enable)).status == BRIDGE_OK);
        walker.state = WALKER_WALKING;
        sound_poll();
        walker.state = WALKER_WAIT_OFF;
        walker.last_stop = reasons[i];
        walker.servo_io_failed = i < 2;
        sound_poll();
        const bool expect_alert = i < 2;
        assert(sounds == (unsigned)expect_alert);
        if (expect_alert) { assert(sound_frame[3] == 6 && sound_frame[6] == 20); }
        walker.state = WALKER_IDLE;
        now += 160;
        sound_poll();
        assert(sounds == 2u * expect_alert);
        if (expect_alert) {
            assert(sound_frame[3] == 0x0f && sound_frame[5] == 1 &&
                   sound_frame[6] == SERVO_LINK_ALERT_TRACK);
        }
        const uint32_t period = SERVO_LINK_ALERT_MS + 5000u;
        now += period - 1;
        sound_poll();
        assert(sounds == 2u * expect_alert);
        ++now;
        sound_poll();
        assert(sounds == 3u * expect_alert);
        if (!expect_alert) { continue; }
        assert(sound_frame[3] == 0x0f && sound_frame[5] == 1 &&
               sound_frame[6] == SERVO_LINK_ALERT_TRACK);
        now += period;
        sound_poll();
        assert(sounds == 4 && sound_frame[3] == 0x0f && sound_frame[6] == SERVO_LINK_ALERT_TRACK);
        if (i == 0) {
            walker.state = WALKER_WALKING;
            sound_poll();
            walker.state = WALKER_IDLE;
        } else {
            assert(ask(USB, BRIDGE_OP_SOUND, stop, sizeof(stop)).status == BRIDGE_OK);
        }
        assert(sounds == 5 && sound_frame[3] == 0x16);
        now += period;
        sound_poll();
        assert(sounds == 5);
    }
}

static void test_servo_link_recovery(void)
{
    memset(chip, 0xff, sizeof(chip));
    restart();
    const uint8_t enable[] = {1, 1, 20};
    assert(ask(USB, BRIDGE_OP_SOUND, enable, sizeof(enable)).status == BRIDGE_OK);
    walker.state = WALKER_WALKING;
    sound_poll();
    walker_stop(&walker, WALKER_STOP_BUS_ERROR);
    assert(walker.state == WALKER_WAIT_OFF && walker.servo_io_failed && limps == 1);
    sound_poll();
    walker_service(&walker, now);
    now += 150;
    sound_poll();
    assert(sounds == 2 && sound_frame[3] == 0x0f && sound_frame[6] == SERVO_LINK_ALERT_TRACK);

    walker.io.read_joints = recovered_joints;
    now = walker.limp_retry_ms;
    walker_service(&walker, now);
    assert(!walker.servo_io_failed && walker.state == WALKER_WAIT_OFF && !walker_owns_bus(&walker));
    sound_poll();
    assert(sounds == 3 && sound_frame[3] == 0x16 && limps == 1);
    now += SERVO_LINK_ALERT_MS + 5000u;
    sound_poll();
    assert(sounds == 3);
}

static void test_undervoltage_alert(void)
{
    /* Out of the box: nothing saved for the sounds, and the warning plays at SETTINGS_SOUND_VOLUME. */
    memset(chip, 0xff, sizeof(chip));
    restart();
    walker.state = WALKER_ACTING;
    walker.undervoltage = walker.voltage_sitting = true;
    sound_poll();
    assert(sounds == 0);
    walker_stop(&walker, WALKER_STOP_UNDERVOLTAGE);
    sound_poll();
    assert(sounds == 1 && sound_frame[3] == 6 && sound_frame[6] == SETTINGS_SOUND_VOLUME);
    now += 150;
    sound_poll();
    assert(sounds == 2 && sound_frame[3] == 0x0f && sound_frame[5] == 1 && sound_frame[6] == UNDERVOLTAGE_ALERT_TRACK);
    now += UNDERVOLTAGE_ALERT_MS + 4999u;
    sound_poll();
    assert(sounds == 2);
    ++now;
    sound_poll();
    assert(sounds == 3 && sound_frame[3] == 0x0f && sound_frame[6] == UNDERVOLTAGE_ALERT_TRACK);
    walker.undervoltage = false;
    sound_poll();
    assert(sounds == 3);
    walker.state = WALKER_STANDING_UP;
    now += 300;
    sound_poll();
    assert(sounds == 3);
    walker.state = WALKER_IDLE;
    now += 10000;
    sound_poll();
    assert(sounds == 3);
}

static void expect_link_notice(uint8_t track)
{
    const unsigned before = sounds;
    sound_poll();
    assert(sounds == before + 1u && sound_frame[3] == 6);
    now += 150;
    sound_poll();
    assert(sounds == before + 2u && sound_frame[3] == 0x0f && sound_frame[6] == track);
    now += 1500;
}

static void test_link_notices(void)
{
    memset(chip, 0xff, sizeof(chip));
    restart();
    /* Out of the box, nothing saved: the notices play at SETTINGS_SOUND_VOLUME, the automatic sounds
     * are off. A record with 1 or 2 there (unused values) is the same. */
    const settings_t unused = {.sound = 2, .volume = 5};
    assert(settings_save(&unused) == BRIDGE_DONE);
    restart();
    const uint8_t prefs[] = {0}, read[] = {2}, only_rc[] = {3, 4}, invalid[] = {3, 8};
    const reply_t p = ask(USB, BRIDGE_OP_SOUND, prefs, sizeof(prefs));
    assert(p.len == 2u && p.data[0] == 0u && p.data[1] == SETTINGS_SOUND_VOLUME);
    assert(ask(USB, BRIDGE_OP_SOUND, read, sizeof(read)).data[0] == 7);
    assert(ask(USB, BRIDGE_OP_SOUND, invalid, sizeof(invalid)).why == BRIDGE_WHY_VALUE);
    usb_open = true;
    now += 600;
    expect_link_notice(USB_CONNECTED_ALERT_TRACK);
    usb_open = false;
    expect_link_notice(USB_DISCONNECTED_ALERT_TRACK);

    assert(ask(PHONE, BRIDGE_OP_INFO, NULL, 0).status == BRIDGE_OK);
    expect_link_notice(BLE_CONNECTED_ALERT_TRACK);
    now += 1500;
    expect_link_notice(BLE_DISCONNECTED_ALERT_TRACK);

    walker.t.rc_valid = true;
    expect_link_notice(RC_CONNECTED_ALERT_TRACK);
    walker.t.rc_age_ms = WALKER_RC_LOST_LIMP_MS + 1u;
    expect_link_notice(RC_DISCONNECTED_ALERT_TRACK);

    assert(ask(USB, BRIDGE_OP_SOUND, only_rc, sizeof(only_rc)).data[0] == 4);
    restart();
    assert(ask(USB, BRIDGE_OP_SOUND, read, sizeof(read)).data[0] == 4);
    assert(ask(PHONE, BRIDGE_OP_INFO, NULL, 0).status == BRIDGE_OK);
    usb_open = true;
    now += 600;
    sound_poll();
    assert(sounds == 0);
    walker.t.rc_valid = true;
    expect_link_notice(RC_CONNECTED_ALERT_TRACK);
}

/* An unloaded-leg pattern triggers audio only in neutral gait. Each reply is
 * allowed to finish; quiet windows, manual stop and release terminate the loop. */
static void test_struggle_loop(void)
{
    memset(chip, 0xff, sizeof(chip));
    restart();
    const uint8_t enable[] = {1, 1, 15}, stop[] = {0x16, 0, 0, 0};
    assert(ask(USB, BRIDGE_OP_SOUND, enable, sizeof(enable)).status == BRIDGE_OK);
    walker.state = WALKER_WALKING;
    walker.t.imu_valid = true;
    unsigned plays = 0, stops = 0, prev_start = 0, prev_end = 0;
    for (unsigned k = 0; k < 900; ++k) {
        const bool kicking = k < 500 || k >= 600;
        walker.t.cmd[2] = k < 100 ? 0.5f : 0;
        for (unsigned j = 0; j < 10; ++j) {
            walker.t.position[j] = kicking && k % 10 < 5 ? 2300 : 1800;
            walker.t.goals[j] = kicking ? 2050 : 1800;
        }
        walker.t.gyro_rad[0] = kicking ? 1.25f : 0;
        ++walker.t.policy_steps;
        now += 20;
        unsigned old = sounds;
        sound_poll();
        if (old != sounds && sound_frame[3] == 0x0f) {
            assert(k >= 150 && (k < 530 || k > 640) && k < 780);
            unsigned *last = plays % 2 ? &prev_end : &prev_start;
            unsigned bit = variant(plays % 2 ? CUE_PANICTAIL : CUE_PANICSTART);
            assert(*last != bit);
            *last = bit;
            ++plays;
        }
        if (old != sounds && sound_frame[3] == 0x16) {
            assert(k >= 500 && k < 560);
            ++stops;
            plays += plays % 2; /* next episode starts with an alarm */
        }
        if (k == 780) { assert(ask(USB, BRIDGE_OP_SOUND, stop, sizeof(stop)).status == BRIDGE_OK); }
    }
    assert(stops == 1 && plays >= 6);
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "replies") == 0) { return replies(); }
    test_every_request_on_every_endpoint(true);
    test_every_request_on_every_endpoint(false);
    test_info();
    test_reply_sizes();
    test_status_and_debug();
    test_models_reply();
    test_controls();
    test_servo_writes();
    test_disarm();
    test_bootloader_keeps_the_duck_down();
    test_walker_owns_the_bus();
    test_models_failures();
    test_lease_elsewhere();
    test_keepalive();
    test_drive();
    test_aux_port();
    test_motion_sound();
    test_motion_cues();
    test_mouth_long_close();
    test_servo_link_alert();
    test_servo_link_recovery();
    test_undervoltage_alert();
    test_link_notices();
    test_struggle_loop();
    puts("test_host: ok");
    return 0;
}
