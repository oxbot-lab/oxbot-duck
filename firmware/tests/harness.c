/* STATUS, DEBUG and INFO harness for tools/check_status.py (formerly also the parity harness
 * against the vendor's runtime):
 *
 *   harness walk FILE      walk on recorded inputs, then pack STATUS and DEBUG
 *   harness info           the bridge core's INFO reply as "info HEX" (tests/build_info_fixture.c's
 *                          image, the serial number below, no optional part of the board)
 *
 * FILE holds, in the order the walker reads them,
 *   rc HAS AGE_MS C0..C15 | joints OK P0..P14 S0..S14 | imu OK AX AY AZ GX GY GZ
 * The walker boots, sees the switch down, then up, stands up on synthetic
 * inputs, and from its first walking cycle on reads only FILE's queues.
 * Output: "goals ..." per walking write, "obs ..." and "action ..." per policy
 * run, then "stop REASON STATE", the final STATUS and DEBUG payloads as "status HEX"
 * and "debug HEX", and the values they must decode to as "statusref ...". */
#include "bridge.h"
#include "status.h"
#include "walker.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_ITEMS 20000u

typedef struct { int ok; uint32_t age; uint16_t ch[WALKER_CHANNELS]; } rc_item_t;
typedef struct { int ok; int32_t pos[JOINT_COUNT], spd[JOINT_COUNT]; } joints_item_t;
typedef struct { int ok; int16_t acc[3], gyr[3]; } imu_item_t;

static rc_item_t rcq[MAX_ITEMS];
static joints_item_t jq[MAX_ITEMS];
static imu_item_t iq[MAX_ITEMS];
static unsigned rc_n, j_n, i_n, rc_at, j_at, i_at;
static walker_t walker;
static uint32_t now;
static bool switched_on;

static void die(const char *why)
{
    fprintf(stderr, "harness: %s (rc %u/%u joints %u/%u imu %u/%u)\n", why, rc_at, rc_n, j_at, j_n, i_at, i_n);
    exit(2);
}

static bool walking(void) { return walker.state == WALKER_WALKING; }

static bool h_rc(void *u, uint16_t ch[WALKER_CHANNELS], uint32_t *age)
{
    (void)u;
    if (!walking()) { /* synthetic: switch down at boot, then up with centred sticks */
        for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { ch[i] = 1500u; }
        ch[4] = switched_on ? 2000u : 1000u;
        ch[7] = 1000u;
        *age = 5u;
        return true;
    }
    if (rc_at == rc_n) { die("walker read more remote frames than recorded"); }
    const rc_item_t *r = &rcq[rc_at++];
    memcpy(ch, r->ch, sizeof(r->ch));
    *age = r->age;
    return r->ok != 0;
}
static bool h_joints(void *u, int32_t p[JOINT_COUNT], int32_t s[JOINT_COUNT])
{
    (void)u;
    if (!walking()) { /* hold whatever pose the first recorded read had */
        memcpy(p, jq[0].pos, sizeof(jq[0].pos));
        memset(s, 0, sizeof(int32_t) * JOINT_COUNT);
        return true;
    }
    if (j_at == j_n) { die("walker read joints more often than recorded"); }
    const joints_item_t *j = &jq[j_at++];
    memcpy(p, j->pos, sizeof(j->pos));
    memcpy(s, j->spd, sizeof(j->spd));
    return j->ok != 0;
}
static bool h_imu(void *u, int16_t a[3], int16_t g[3])
{
    (void)u;
    if (!walking()) { /* limp, read for STATUS only: the first recorded sample, not consumed */
        memcpy(a, iq[0].acc, sizeof(iq[0].acc));
        memcpy(g, iq[0].gyr, sizeof(iq[0].gyr));
        return true;
    }
    if (i_at == i_n) { die("walker read the IMU more often than recorded"); }
    const imu_item_t *m = &iq[i_at++];
    memcpy(a, m->acc, sizeof(m->acc));
    memcpy(g, m->gyr, sizeof(m->gyr));
    return m->ok != 0;
}
static bool h_arm(void *u, const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ (void)u; (void)hold; (void)speed; return true; }
static bool h_write(void *u, const uint16_t g[JOINT_COUNT])
{
    (void)u;
    if (walking()) {
        printf("goals");
        for (unsigned i = 0; i < JOINT_COUNT; ++i) { printf(" %u", g[i]); }
        printf("\n");
    }
    return true;
}
static void h_disarm(void *u) { (void)u; }
static bool h_free(void *u) { (void)u; return true; }
static uint32_t h_millis(void *u) { (void)u; return now; }

static void load(const char *path)
{
    FILE *f = fopen(path, "r");
    if (f == NULL) { die("cannot open input"); }
    char kind[16];
    while (fscanf(f, "%15s", kind) == 1) {
        if (strcmp(kind, "rc") == 0 && rc_n < MAX_ITEMS) {
            rc_item_t *r = &rcq[rc_n++];
            unsigned v;
            if (fscanf(f, "%d %u", &r->ok, &r->age) != 2) { die("bad rc line"); }
            for (unsigned i = 0; i < WALKER_CHANNELS; ++i) {
                if (fscanf(f, "%u", &v) != 1) { die("bad rc line"); }
                r->ch[i] = (uint16_t)v;
            }
        } else if (strcmp(kind, "joints") == 0 && j_n < MAX_ITEMS) {
            joints_item_t *j = &jq[j_n++];
            if (fscanf(f, "%d", &j->ok) != 1) { die("bad joints line"); }
            for (unsigned i = 0; i < JOINT_COUNT; ++i) { if (fscanf(f, "%d", &j->pos[i]) != 1) { die("bad joints line"); } }
            for (unsigned i = 0; i < JOINT_COUNT; ++i) { if (fscanf(f, "%d", &j->spd[i]) != 1) { die("bad joints line"); } }
        } else if (strcmp(kind, "imu") == 0 && i_n < MAX_ITEMS) {
            imu_item_t *m = &iq[i_n++];
            int v[6];
            if (fscanf(f, "%d %d %d %d %d %d %d", &m->ok, &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 7) {
                die("bad imu line");
            }
            for (unsigned k = 0; k < 3u; ++k) { m->acc[k] = (int16_t)v[k]; m->gyr[k] = (int16_t)v[3 + k]; }
        } else {
            die("unknown or too many input lines");
        }
    }
    fclose(f);
    if (j_n == 0u) { die("no joint reads recorded"); }
}

static void print_floats(const char *name, const float *v, unsigned n)
{
    printf("%s", name);
    for (unsigned i = 0; i < n; ++i) { printf(" %.9g", (double)v[i]); }
    printf("\n");
}

/* The battery, as STATUS byte 100 shows it (tools/check_status.py wants this number). */
static bool h_battery(void *u, uint16_t *mv) { (void)u; *mv = 7412u; return true; }

static int walk(const char *path)
{
    load(path);
    const walker_io_t io = {
        .user = NULL, .read_rc = h_rc, .read_joints = h_joints, .read_board_voltage = h_battery, .read_imu = h_imu, .arm = h_arm,
        .write_goals = h_write, .disarm = h_disarm, .bus_free = h_free, .millis = h_millis, .cycles = NULL
    };
    walker_init(&walker, &io, true);
    /* the walk model with its file header's parameters (tools/export_model.py ACTIONS) */
    static const walker_params_t walk_params = {
        .command = WALKER_COMMAND_STICKS, .flags = WALKER_FALL_RULE, .tilt_deg = 25u, .leg_alpha = 0.35f, .head_alpha = 0.45f};
    walker.model[WALKER_WALK_SLOT] = &walk_model;
    walker_action_make(&walker.action[WALKER_WALK_SLOT], &walk_params);
    bool walked = false;
    for (now = 1000u; now < 1000u + 3600000u; ++now) {
        if (now == 1100u) { switched_on = true; }
        const uint32_t steps = walker.t.policy_steps;
        (void)walker_service(&walker, now);
        if (walker.t.policy_steps != steps) {
            print_floats("obs", walker.t.obs, POLICY_OBS);
            print_floats("action", walker.t.action, POLICY_ACTIONS);
        }
        walked = walked || walking();
        if (walked && !walking()) { break; }
    }
    printf("stop %d %d\n", (int)walker.last_stop, (int)walker.state);
    uint8_t status[BRIDGE_STATUS_SIZE], debug[BRIDGE_DEBUG_SIZE];
    const status_board_t board = {.now_ms = now, .selftest_error = 1.5e-7f, .selftest_cycles = 1234567u,
                                  .eopb0 = 0xfa05u, .cpu_mhz = 144u, .eopb0_result = 2u,
                                  .model_status = {2u, 1u, 0u, 3u, 4u, 5u}, .bus_user = BRIDGE_BUS_REMOTE,
                                  .calibration = STATUS_CALIBRATION_STORED};
    if (status_pack(&walker, &board, status, sizeof(status)) != sizeof(status)) { die("status size"); }
    if (debug_pack(&walker, &board, debug, sizeof(debug)) != sizeof(debug)) { die("debug size"); }
    printf("status ");
    for (size_t i = 0; i < sizeof(status); ++i) { printf("%02x", status[i]); }
    printf("\ndebug ");
    for (size_t i = 0; i < sizeof(debug); ++i) { printf("%02x", debug[i]); }
    printf("\nstatusref %u %u %u %u", now, walker.t.steps, walker.t.lost_replies, walker.t.rc_age_ms);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { printf(" %d", (int)walker.t.position[i]); }
    for (unsigned k = 0; k < 3u; ++k) { printf(" %.9g", (double)walker.t.grav[k]); }
    printf("\n");
    if (rc_at != rc_n || j_at != j_n || i_at != i_n) { die("recorded inputs left over"); }
    return 0;
}

/* INFO as the core answers it: the reply's data after the status byte. */
static bool info_emit(void *user, const uint8_t *bytes, size_t len)
{
    (void)user;
    if (len < 11u || bytes[3] != (BRIDGE_OP_INFO | 0x80u) || bytes[8] != BRIDGE_OK) { die("INFO was not answered"); }
    printf("info ");
    for (size_t i = 9u; i < len - 2u; ++i) { printf("%02x", bytes[i]); }
    printf("\n");
    return true;
}

static int info(void)
{
    static bridge_t bridge;
    /* reset flags 0x24: the watchdog, with NRST (tools/check_status.py expects them) */
    const bridge_config_t config = {{0x00u, 0x11u, 0x22u, 0x33u, 0x44u, 0x55u, 0x66u, 0x77u, 0x88u, 0x99u, 0xaau, 0xbbu}, 0x24u};
    const bridge_callbacks_t callbacks = {.emit = info_emit};
    bridge_init(&bridge, &config, &callbacks);
    uint8_t frame[10] = {BRIDGE_MAGIC0, BRIDGE_MAGIC1, BRIDGE_PROTOCOL_VERSION, BRIDGE_OP_INFO, 1u, 0u, 0u, 0u};
    const uint16_t crc = bridge_crc16(frame, 8u);
    frame[8] = (uint8_t)crc;
    frame[9] = (uint8_t)(crc >> 8);
    bridge_feed(&bridge, frame, sizeof(frame), 0u);
    return 0;
}

int main(int argc, char **argv)
{
    if (argc == 3 && strcmp(argv[1], "walk") == 0) { return walk(argv[2]); }
    if (argc == 2 && strcmp(argv[1], "info") == 0) { return info(); }
    fprintf(stderr, "usage: harness walk FILE | harness info\n");
    return 2;
}
