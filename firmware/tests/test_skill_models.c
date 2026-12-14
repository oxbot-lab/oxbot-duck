/* The walker's models in the external flash with real model files: the walk
 * model in slot 0 is the one the arena keeps; an action's model is read over it and the walk model
 * back, when the walker asks or, limp, in the background; uploads put a new one in use, in any
 * action slot. The flash is a small simulated W25Q, the model file the one export_model.py wrote
 * (WALK_IMAGE), with an action's parameters for an action's slot. */
#include "skill_models.h"
#include "actions.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHIP_BYTES (1u << 22) /* JEDEC capacity byte 0x16: 7 slots of 512 KiB and the two settings sectors */
#define WALK_SLOT 0u
#define ROLL_SLOT 2u
#define GETUP_SLOT 3u
enum { WALK, ROLL, GETUP }; /* the parameters a file is given */

static uint8_t chip[CHIP_BYTES];
static bool wel, bg_active;
static unsigned busy_polls, bg_starts;
static uint8_t *bg_rx;
static uint32_t bg_address, now, cycles;
static size_t bg_len;

static uint32_t f_millis(void *u) { (void)u; return now; }
static uint32_t f_cycles(void *u) { (void)u; return cycles; }
static uint32_t address(const uint8_t *cmd) { return (uint32_t)cmd[1] << 16 | (uint32_t)cmd[2] << 8 | cmd[3]; }

static bool f_transfer(void *u, const uint8_t *cmd, size_t cmd_len, const uint8_t *tx, uint8_t *rx, size_t len)
{
    (void)u;
    if (bg_active) { return false; }
    assert(cmd_len >= 1u);
    switch (cmd[0]) {
    case 0x9f:
        rx[0] = 0xefu; rx[1] = 0x40u; rx[2] = 0x16u;
        return true;
    case 0x05:
        rx[0] = (uint8_t)((busy_polls > 0u ? 1u : 0u) | (wel ? 2u : 0u));
        if (busy_polls > 0u) { --busy_polls; }
        return true;
    case 0x06:
        wel = true;
        return true;
    case 0xd8:
    case 0x20: {
        const uint32_t size = cmd[0] == 0xd8 ? 65536u : 4096u, a = address(cmd);
        assert(cmd_len == 4u && wel && a % size == 0u && a < CHIP_BYTES);
        memset(chip + a, 0xff, size);
        wel = false;
        busy_polls = 2u;
        return true;
    }
    case 0x02: {
        const uint32_t a = address(cmd);
        assert(cmd_len == 4u && wel && tx != NULL && a % 256u + len <= 256u && a < CHIP_BYTES);
        for (size_t i = 0; i < len; ++i) { chip[a + i] &= tx[i]; }
        wel = false;
        return true;
    }
    case 0x0b:
        assert(cmd_len == 5u && rx != NULL && address(cmd) + len <= CHIP_BYTES);
        memcpy(rx, chip + address(cmd), len);
        cycles += (uint32_t)len;
        return true;
    default:
        assert(!"unexpected command");
        return false;
    }
}
static bool f_read_start(void *u, const uint8_t *cmd, size_t cmd_len, uint8_t *rx, size_t len)
{
    (void)u;
    assert(!bg_active && cmd_len == 5u && address(cmd) + len <= CHIP_BYTES);
    bg_rx = rx;
    bg_address = address(cmd);
    bg_len = len;
    bg_active = true;
    ++bg_starts;
    return true;
}
static int f_read_poll(void *u)
{
    (void)u;
    assert(bg_active);
    memcpy(bg_rx, chip + bg_address, bg_len);
    bg_active = false;
    return 1;
}
static void f_read_stop(void *u) { (void)u; bg_active = false; }
static const ext_flash_io_t flash = {.transfer = f_transfer, .millis = f_millis, .cycles = f_cycles,
                                     .read_start = f_read_start, .read_poll = f_read_poll, .read_stop = f_read_stop};

/* The arena of the firmware's size (targets/flow-aio45/at32f435g-walk-all.ld). */
static _Alignas(16) uint8_t arena[448u * 1024u];

static walker_t walker;
static bool no_rc(void *u, uint16_t us[WALKER_CHANNELS], uint32_t *age) { (void)u; (void)us; (void)age; return false; }
static bool no_joints(void *u, int32_t p[JOINT_COUNT], int32_t s[JOINT_COUNT])
{ (void)u; (void)p; (void)s; return false; }
static bool no_imu(void *u, int16_t a[3], int16_t g[3]) { (void)u; (void)a; (void)g; return false; }
static bool no_arm(void *u, const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ (void)u; (void)hold; (void)speed; return false; }
static bool no_write(void *u, const uint16_t goals[JOINT_COUNT]) { (void)u; (void)goals; return false; }
static bool no_write_speed(void *u, const uint16_t goals[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ (void)u; (void)goals; (void)speed; return false; }
static void no_disarm(void *u) { (void)u; }
static bool bus_free(void *u) { (void)u; return true; }

/* The model file export_model.py wrote for the walk network. */
static uint8_t *image;
static size_t image_len;
static void read_image(void)
{
    FILE *f = fopen(WALK_IMAGE, "rb");
    assert(f != NULL);
    assert(fseek(f, 0, SEEK_END) == 0);
    image_len = (size_t)ftell(f);
    rewind(f);
    image = malloc(image_len);
    assert(image != NULL && fread(image, 1u, image_len, f) == image_len);
    fclose(f);
    assert(image_len > MODEL_HEADER_BYTES && image_len - MODEL_HEADER_BYTES <= sizeof(arena));
}

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { for (unsigned i = 0; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); } }
/* The file's header with the walk model's parameters (as written), a roll's or a getup's
 * (tools/export_model.py ACTIONS): the command is byte 8, the rest from byte 88 (91 zero), the header's CRC-32
 * its last four bytes. */
static void header_as(unsigned as, uint8_t header[MODEL_HEADER_BYTES])
{
    memcpy(header, image, MODEL_HEADER_BYTES);
    assert(header[8] == WALKER_COMMAND_STICKS);
    if (as != WALK) {
        const float a = as == ROLL ? 0.15f : 0.45f;
        memset(header + 88, 0, 36u);
        header[8] = WALKER_COMMAND_ZERO;
        header[88] = as == ROLL ? WALKER_BY_HAND : WALKER_BY_FALL;
        header[89] = WALKER_ENDS_STOOD;
        put16(header + 92, as == ROLL ? 250u : 0u);
        put16(header + 94, as == ROLL ? 95u : 0u);
        memcpy(header + 100, &a, 4u);
        memcpy(header + 104, &a, 4u);
    }
    put32(header + 124, model_crc32(0u, header, 124u));
}

/* The file as a finished upload leaves it in a slot: the header in the first page, the payload from byte 256. */
static void put_in_slot(uint8_t slot, unsigned as)
{
    uint8_t *at = chip + (size_t)slot * MODEL_SLOT_BYTES;
    memset(at, 0xff, MODEL_SLOT_BYTES);
    header_as(as, at);
    memcpy(at + MODEL_PAYLOAD_OFFSET, image + MODEL_HEADER_BYTES, image_len - MODEL_HEADER_BYTES);
}

static void boot(void)
{
    wel = bg_active = false;
    busy_polls = bg_starts = 0u;
    now = 1000u;
    memset(arena, 0, sizeof(arena));
    skill_models_boot(&flash, arena, sizeof(arena), 1u);
    actions_boot(skill_models_store()); /* main.c's order */
    const walker_io_t wio = {
        .read_rc = no_rc, .read_joints = no_joints, .read_imu = no_imu, .arm = no_arm, .write_goals = no_write,
        .write_goals_speed = no_write_speed, .disarm = no_disarm, .bus_free = bus_free, .millis = f_millis,
        .prepare_model = skill_models_prepare
    };
    walker_init(&walker, &wio, true);
    skill_models_attach(&walker);
}

static status_board_t status(void)
{
    status_board_t b;
    memset(&b, 0, sizeof(b));
    skill_models_status(&b);
    return b;
}

static bridge_reason_t models(const uint8_t *request, size_t len, uint8_t reply[BRIDGE_MODELS_SIZE])
{
    size_t out_len = 0u;
    const bridge_reason_t why = skill_models_request(NULL, request, len, reply, BRIDGE_MODELS_SIZE, &out_len);
    assert(out_len == (why == BRIDGE_DONE ? BRIDGE_MODELS_SIZE : 0u));
    return why;
}

/* A whole upload, as tools/onboard.py and the configurator do it: BEGIN, wait for the erase, the
 * pages in order, COMMIT. */
static bridge_reason_t upload(uint8_t slot, unsigned as)
{
    uint8_t reply[BRIDGE_MODELS_SIZE], begin[2u + MODEL_HEADER_BYTES] = {1u, slot};
    header_as(as, begin + 2);
    bridge_reason_t why = models(begin, sizeof(begin), reply);
    if (why != BRIDGE_DONE) { return why; }
    for (unsigned turns = 0u; skill_models_store()->upload == MODEL_UPLOAD_ERASING; ++turns) {
        assert(turns < 1000u);
        ++now;
        skill_models_poll();
    }
    const uint8_t *payload = image + MODEL_HEADER_BYTES;
    const size_t bytes = image_len - MODEL_HEADER_BYTES;
    for (size_t offset = 0u; offset < bytes; offset += 256u) {
        const size_t n = bytes - offset < 256u ? bytes - offset : 256u;
        uint8_t write[5u + 256u] = {2u};
        put32(write + 1, (uint32_t)offset);
        memcpy(write + 5, payload + offset, n);
        why = models(write, 5u + n, reply);
        assert(why == BRIDGE_DONE);
    }
    static const uint8_t commit[1] = {3u};
    return models(commit, sizeof(commit), reply);
}

/* Boot with nothing in the flash: no model is ready, and without a walk model nothing can start. */
static void test_empty_flash(void)
{
    memset(chip, 0xff, sizeof(chip));
    boot();
    const status_board_t b = status();
    for (unsigned slot = 0u; slot < BRIDGE_STATUS_MODELS; ++slot) { assert(b.model_status[slot] == 0u); }
    assert(b.selftest_error < 0.0f && b.selftest_cycles == 0u);
    assert(!walker_can_start(&walker) && walker_fall_slot(&walker) == 0u);
    for (unsigned s = 0u; s < WALKER_SLOTS; ++s) { assert(walker.model[s] == NULL); }
    assert(skill_models_store()->slots == 7u && skill_models_store()->resident_slot == WALK_SLOT);
}

/* Boot with the walk model in slot 0 and a roll model in slot 2: both pass their check, the walker
 * gets them with their parameters, the arena keeps the walk model, and an action's use reads its
 * model in and the walk model back. */
static void test_walk_is_resident(void)
{
    memset(chip, 0xff, sizeof(chip));
    put_in_slot(WALK_SLOT, WALK);
    put_in_slot(ROLL_SLOT, ROLL);
    boot();
    model_store_t *store = skill_models_store();
    status_board_t b = status();
    assert(b.model_status[WALK_SLOT] == 1u && b.model_status[ROLL_SLOT] == 1u && b.model_status[1] == 0u);
    assert(b.selftest_error >= 0.0f && b.selftest_error <= POLICY_SELFTEST_MAX_ERROR);
    const policy_model_t *walk_model = walker.model[WALK_SLOT];
    assert(walk_model != NULL && walker_can_start(&walker) && walker.model[ROLL_SLOT] != NULL);
    assert(walker.model[1] == NULL && walk_model != walker.model[ROLL_SLOT]);
    /* the parameters, from each file's header */
    const walker_action_t *w = &walker.action[WALK_SLOT], *r = &walker.action[ROLL_SLOT];
    assert(w->p.command == WALKER_COMMAND_STICKS && w->p.flags == WALKER_FALL_RULE && w->p.tilt_deg == 25u);
    assert(w->p.leg_alpha == 0.35f && w->p.head_alpha == 0.45f && w->leg_keep == 0x1.4cccccp-1f &&
           w->head_keep == 0x1.19999ap-1f);
    assert(r->p.command == WALKER_COMMAND_ZERO && r->p.steps == 250u && r->p.min_steps == 95u &&
           r->leg_keep == 0x1.b33334p-1f);
    assert(walker_fall_slot(&walker) == 0u); /* no fall action */
    assert(store->resident_slot == WALK_SLOT && model_store_holds(store));

    /* The walk model is there already: making it ready reads nothing. */
    const uint32_t loads = store->loads;
    assert(skill_models_prepare(NULL, walk_model) == walk_model && store->loads == loads);
    /* The roll: its model is read over the walk model, and runs. */
    const policy_model_t *roll = skill_models_prepare(NULL, walker.model[ROLL_SLOT]);
    assert(roll == walker.model[ROLL_SLOT] && store->resident_slot == ROLL_SLOT && store->loads == loads + 1u);
    float obs[POLICY_OBS] = {0}, action[POLICY_ACTIONS], walk_action[POLICY_ACTIONS];
    policy_run(roll, obs, action);
    /* While the roll runs, the arena stays its model's. */
    walker.slot = ROLL_SLOT;
    walker.state = WALKER_ACTING;
    skill_models_poll();
    assert(store->resident_slot == ROLL_SLOT && model_store_holds(store) && bg_starts == 0u);
    /* The roll hands back: the walker has the walk model read in again before it walks on. */
    walker.state = WALKER_WALKING;
    assert(skill_models_prepare(NULL, walk_model) == walk_model);
    assert(store->resident_slot == WALK_SLOT && model_store_holds(store) && store->loads == loads + 2u && bg_starts == 0u);
    policy_run(walk_model, obs, walk_action);
    assert(memcmp(action, walk_action, sizeof(action)) == 0); /* the same network with two sets of parameters */
    skill_models_poll(); /* walking: nothing to read back */
    assert(bg_starts == 0u && model_store_holds(store));

    /* An action that ended in a stop leaves its model in the arena: limp, the walk model comes back in
     * the background, and never under torque. */
    assert(skill_models_prepare(NULL, walker.model[ROLL_SLOT]) != NULL);
    walker.slot = ROLL_SLOT;
    walker.state = WALKER_ACTING;
    skill_models_poll();
    assert(bg_starts == 0u);
    walker.state = WALKER_WAIT_OFF;
    for (unsigned turns = 0u; turns < 200u && !(store->resident_slot == WALK_SLOT && model_store_holds(store)); ++turns) {
        ++now;
        skill_models_poll();
    }
    assert(store->resident_slot == WALK_SLOT && model_store_holds(store) && bg_starts == 1u);
    assert(skill_models_prepare(NULL, walk_model) == walk_model);

    /* A model that is not the walker's is refused. */
    static const policy_model_t stranger;
    assert(skill_models_prepare(NULL, &stranger) == NULL);
}

/* Uploads: slot 0 takes only a walk model, the others only actions; while slot 0 is uploaded there
 * is no walk model, and the commit puts the new one in use. An upload to another slot leaves the
 * walk model usable. */
static void test_upload_walk(void)
{
    memset(chip, 0xff, sizeof(chip));
    boot();
    uint8_t reply[BRIDGE_MODELS_SIZE], begin[2u + MODEL_HEADER_BYTES] = {1u, WALK_SLOT};
    header_as(ROLL, begin + 2);
    assert(models(begin, sizeof(begin), reply) == BRIDGE_WHY_MODEL_KIND);
    begin[1] = ROLL_SLOT;
    header_as(WALK, begin + 2);
    assert(models(begin, sizeof(begin), reply) == BRIDGE_WHY_MODEL_KIND);

    assert(upload(WALK_SLOT, WALK) == BRIDGE_DONE);
    status_board_t b = status();
    assert(b.model_status[WALK_SLOT] == 1u && b.selftest_error >= 0.0f);
    assert(walker.model[WALK_SLOT] != NULL && walker_can_start(&walker));
    assert(skill_models_store()->resident_slot == WALK_SLOT && model_store_holds(skill_models_store()));
    /* MODELS for slot 0: the file's header, its self-test error, the arena given to it, its parameters. */
    static const uint8_t read0[2] = {0u, WALK_SLOT};
    assert(models(read0, sizeof(read0), reply) == BRIDGE_DONE);
    float error;
    memcpy(&error, reply + 70, sizeof(error));
    assert(reply[20] == WALK_SLOT && reply[21] == 1u && reply[22] == WALKER_COMMAND_STICKS && error == b.selftest_error);
    assert(reply[97] == MODEL_HOLDS_LOADED && reply[98] == WALK_SLOT);
    assert(reply[111] == WALKER_BY_HAND && reply[112] == WALKER_FALL_RULE && reply[113] == 25u);

    /* Another slot's upload reads that model through the arena; the walk model stays ready and is
     * read back for the next stand-up. */
    assert(upload(ROLL_SLOT, ROLL) == BRIDGE_DONE);
    b = status();
    const policy_model_t *walk_model = walker.model[WALK_SLOT];
    assert(b.model_status[ROLL_SLOT] == 1u && b.model_status[WALK_SLOT] == 1u && walk_model != NULL);
    assert(skill_models_prepare(NULL, walk_model) == walk_model && skill_models_store()->resident_slot == WALK_SLOT);

    /* A new upload to slot 0 takes the walk model away from its BEGIN on. */
    header_as(WALK, begin + 2);
    begin[1] = WALK_SLOT;
    assert(models(begin, sizeof(begin), reply) == BRIDGE_DONE);
    assert(walker.model[WALK_SLOT] == NULL && !walker_can_start(&walker) && status().model_status[WALK_SLOT] == 0u);
    assert(status().selftest_error < 0.0f);
    /* That uploads are for a limp duck is host.c's needs (test_host.c test_walker_owns_the_bus). */
}

/* Any action in any slot: a roll in slot 6 runs as one; the fall action is the lowest
 * slot whose model is one; CLEAR empties a slot and the walker loses that model. */
static void test_any_slot(void)
{
    memset(chip, 0xff, sizeof(chip));
    put_in_slot(WALK_SLOT, WALK);
    put_in_slot(6u, ROLL);
    put_in_slot(5u, GETUP);
    put_in_slot(GETUP_SLOT, GETUP);
    boot();
    const status_board_t b = status();
    assert(b.model_status[6] == 1u && b.model_status[5] == 1u && b.model_status[GETUP_SLOT] == 1u);
    assert(walker.model[6] != NULL && walker.action[6].p.steps == 250u && walker.action[6].p.trigger == WALKER_BY_HAND);
    assert(walker_fall_slot(&walker) == GETUP_SLOT);
    uint8_t reply[BRIDGE_MODELS_SIZE];
    const uint8_t clear3[2] = {4u, GETUP_SLOT};
    walker.state = WALKER_IDLE;
    assert(models(clear3, sizeof(clear3), reply) == BRIDGE_DONE && reply[20] == GETUP_SLOT && reply[21] == 0u);
    assert(status().model_status[GETUP_SLOT] == 0u && walker.model[GETUP_SLOT] == NULL && walker_fall_slot(&walker) == 5u);
    assert(chip[(size_t)GETUP_SLOT * MODEL_SLOT_BYTES] == 0xffu);
    /* gone after a restart too */
    boot();
    assert(status().model_status[GETUP_SLOT] == 0u && walker_fall_slot(&walker) == 5u);
    /* clearing the walk model's slot: nothing can start; a slot past this small chip, a short request */
    const uint8_t clear0[2] = {4u, WALK_SLOT}, clear_far[2] = {4u, 7u};
    assert(models(clear0, sizeof(clear0), reply) == BRIDGE_DONE && !walker_can_start(&walker));
    assert(models(clear_far, sizeof(clear_far), reply) == BRIDGE_WHY_VALUE); /* a slot past the chip */
    assert(models(clear0, 1u, reply) == BRIDGE_WHY_MALFORMED);
}

/* Another network in the slot: the header's ONNX fingerprint (byte 20) changed, its CRC again. */
static void set_network(uint8_t slot, uint32_t sha)
{
    uint8_t *at = chip + (size_t)slot * MODEL_SLOT_BYTES;
    put32(at + 20, sha);
    put32(at + 124, model_crc32(0u, at, 124u));
}

static bridge_reason_t switches(const uint8_t ch[WALKER_SLOTS], uint8_t reply[BRIDGE_SWITCHES_SIZE])
{
    size_t out_len = 0u;
    return skill_models_switches(NULL, ch, WALKER_SLOTS, reply, BRIDGE_SWITCHES_SIZE, &out_len);
}

/* A switch is its model's: installed elsewhere, the model takes it along; a slot given
 * another network has none; a restart keeps it. */
static void test_switch_follows_model(void)
{
    memset(chip, 0xff, sizeof(chip));
    put_in_slot(WALK_SLOT, WALK);
    put_in_slot(ROLL_SLOT, ROLL);
    boot();
    assert(walker.model[ROLL_SLOT] != NULL && walker.channel[ROLL_SLOT] == WALKER_NO_CHANNEL); /* no defaults */
    uint8_t reply[BRIDGE_SWITCHES_SIZE];
    static const uint8_t roll_on_10[WALKER_SLOTS] = {[ROLL_SLOT] = 10u};
    assert(switches(roll_on_10, reply) == BRIDGE_DONE && reply[2 + ROLL_SLOT] == 10u && walker.channel[ROLL_SLOT] == 9u);
    /* cleared, and the same file uploaded to slot 4: its switch went along */
    uint8_t models_reply[BRIDGE_MODELS_SIZE];
    const uint8_t clear[2] = {4u, ROLL_SLOT};
    assert(models(clear, sizeof(clear), models_reply) == BRIDGE_DONE && walker.channel[ROLL_SLOT] == WALKER_NO_CHANNEL);
    assert(upload(4u, ROLL) == BRIDGE_DONE && walker.channel[4] == 9u);
    /* another network in slot 2: no switch for it; slot 4 keeps its own, also after a restart */
    put_in_slot(ROLL_SLOT, ROLL);
    set_network(ROLL_SLOT, 0x5eedf00du);
    boot();
    assert(walker.model[ROLL_SLOT] != NULL && walker.channel[ROLL_SLOT] == WALKER_NO_CHANNEL && walker.channel[4] == 9u);
}

int main(void)
{
    read_image();
    test_empty_flash();
    test_walk_is_resident();
    test_upload_walk();
    test_any_slot();
    test_switch_follows_model();
    free(image);
    puts("skill models: empty flash, the walk model resident and read back, uploads to the walk slot, any action in any slot, "
         "a switch following its model: passed");
    return 0;
}
