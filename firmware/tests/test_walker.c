/* Walker state machine against a scripted fake board: the rules of
 * duck_runtime's `duck.py rc --all-axes`, one test per rule. */
#include "walker.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* The five actions of 2026-11 as models, in the slots of the default layout, with the
 * parameters tools/export_model.py gives them (ACTIONS); the tests check that they behave as the
 * firmware's own rules for each did before. */
#define PICK 1u
#define ROLL 2u
#define GETUP 3u
#define SIT 4u
#define EXPRESSIVE 5u
#define PICK_STEPS 200u       /* the pick's phase turns once in 4 s ... */
#define PICK_RUN_STEPS 180u   /* ... and it hands back at cycle 180 */
#define PICK_MOUTH_STEPS 80u  /* mouth open while phi < 0.4 */
#define ROLL_MIN_STEPS 95u    /* 1.9 s, the vendor's ROULADE_S */
#define ROLL_STEPS 250u       /* 5 s, the training's roll episode */
#define EXPRESSIVE_STEPS 150u /* Excited: a 3 s episode */
#define PICK_CH 6u            /* the channels reset() gives: the default layout's in the previous switch layout */
#define ROLL_CH 9u
#define SIT_CH 5u
#define EXPRESSIVE_CH 10u
static const walker_params_t walk_params = {
    .command = WALKER_COMMAND_STICKS, .flags = WALKER_FALL_RULE, .tilt_deg = 25u, .leg_alpha = 0.35f, .head_alpha = 0.45f};
static const walker_params_t action_params[WALKER_SLOTS] = {
    [PICK] = {.command = WALKER_COMMAND_PHASE, .flags = WALKER_FALL_RULE, .tilt_deg = 55u, .steps = PICK_RUN_STEPS,
              .phase_steps = PICK_STEPS, .mouth_steps = PICK_MOUTH_STEPS, .leg_alpha = 0.35f, .head_alpha = 0.45f},
    [ROLL] = {.command = WALKER_COMMAND_ZERO, .flags = WALKER_ENDS_STOOD, .steps = ROLL_STEPS,
              .min_steps = ROLL_MIN_STEPS, .leg_alpha = 0.15f, .head_alpha = 0.15f},
    [GETUP] = {.command = WALKER_COMMAND_ZERO, .trigger = WALKER_BY_FALL, .flags = WALKER_ENDS_STOOD, .leg_alpha = 0.45f,
               .head_alpha = 0.45f},
    [SIT] = {.command = WALKER_COMMAND_HOLD, .flags = WALKER_ENDS_STOOD | WALKER_STOOD_KNEES,
             .tilt_deg = 25u, .leg_alpha = 0.35f, .head_alpha = 0.45f},
    [EXPRESSIVE] = {.command = WALKER_COMMAND_PHASE, .tilt_deg = 25u, .steps = EXPRESSIVE_STEPS,
                    .phase_steps = EXPRESSIVE_STEPS, .leg_alpha = 0.35f, .head_alpha = 0.45f},
};

typedef struct {
    uint32_t now, step_cost_ms;
    bool has_rc;
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    int32_t pos[JOINT_COUNT], spd[JOINT_COUNT];
    uint16_t voltage_mv;
    unsigned joint_failures; /* fail the next N joint reads */
    bool imu_ok;
    int16_t acc[3], gyr[3];
    bool arm_ok, bus_free;
    bool has_app; /* the app's remote (DRIVE) */
    walker_app_t app;
    uint32_t app_age;
    unsigned arm_calls, disarm_calls, writes, reads;
    uint16_t hold[JOINT_COUNT], goals[JOINT_COUNT], speed[JOINT_COUNT];
    bool speed_given;
    uint8_t mark[JOINT_COUNT]; /* each servo's JOINT_MARK_ADDRESS */
    unsigned speed_writes, speed_drops; /* goal writes with speed; the next N sent but not taken */
    uint16_t sgoals[JOINT_COUNT], sspeed[JOINT_COUNT]; /* the last one */
    bool sgoal_taken;                   /* a servo took one (stays true) */
    bool register_fails;
    unsigned mark_reads, mark_writes;
} fake_t;

static fake_t fake;
static walker_t walker;
static joint_cal_t cal[JOINT_COUNT];

static bool f_rc(void *u, uint16_t ch[WALKER_CHANNELS], uint32_t *age)
{
    (void)u;
    memcpy(ch, fake.ch, sizeof(fake.ch));
    *age = fake.age;
    return fake.has_rc;
}
static bool f_app(void *u, walker_app_t *app, uint32_t *age)
{
    (void)u;
    *app = fake.app;
    *age = fake.app_age;
    return fake.has_app;
}
static bool f_joints(void *u, int32_t p[JOINT_COUNT], int32_t s[JOINT_COUNT])
{
    (void)u;
    ++fake.reads;
    if (fake.joint_failures) { --fake.joint_failures; return false; }
    memcpy(p, fake.pos, sizeof(fake.pos));
    memcpy(s, fake.spd, sizeof(fake.spd));
    return true;
}
static bool f_board_voltage(void *u, uint16_t *mv) { (void)u; *mv = fake.voltage_mv; return true; }
static bool f_imu(void *u, int16_t a[3], int16_t g[3])
{
    (void)u;
    memcpy(a, fake.acc, sizeof(fake.acc));
    memcpy(g, fake.gyr, sizeof(fake.gyr));
    return fake.imu_ok;
}
static bool f_arm(void *u, const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{
    (void)u;
    ++fake.arm_calls;
    memcpy(fake.hold, hold, sizeof(fake.hold));
    fake.speed_given = speed != NULL;
    if (speed != NULL) { memcpy(fake.speed, speed, sizeof(fake.speed)); } else { memset(fake.speed, 0, sizeof(fake.speed)); }
    return fake.arm_ok;
}
static unsigned index_of(uint8_t id)
{
    unsigned i = 0;
    while (joint_ids[i] != id) { ++i; }
    return i;
}
static bool f_read_register(void *u, uint8_t id, uint8_t address, uint8_t *value)
{
    (void)u;
    assert(address == JOINT_MARK_ADDRESS && joint_turns_freely(index_of(id)));
    ++fake.mark_reads;
    *value = fake.mark[index_of(id)];
    return !fake.register_fails;
}
static bool f_write_register(void *u, uint8_t id, uint8_t address, uint8_t value)
{
    (void)u;
    assert(address == JOINT_MARK_ADDRESS && joint_turns_freely(index_of(id)));
    ++fake.mark_writes;
    if (fake.register_fails) { return false; }
    fake.mark[index_of(id)] = value;
    return true;
}
static bool f_write(void *u, const uint16_t g[JOINT_COUNT])
{
    (void)u;
    ++fake.writes;
    memcpy(fake.goals, g, sizeof(fake.goals));
    return true;
}
static bool f_write_speed(void *u, const uint16_t g[JOINT_COUNT], const uint16_t v[JOINT_COUNT])
{
    (void)u;
    ++fake.speed_writes;
    memcpy(fake.sgoals, g, sizeof(fake.sgoals));
    memcpy(fake.sspeed, v, sizeof(fake.sspeed));
    if (fake.speed_drops) { --fake.speed_drops; } else { fake.sgoal_taken = true; }
    return true;
}
static void f_disarm(void *u) { (void)u; ++fake.disarm_calls; }
static bool f_free(void *u) { (void)u; return fake.bus_free; }
static uint32_t f_millis(void *u) { (void)u; return fake.now + fake.step_cost_ms; }

/* Raw IMU counts for a body tilted by roll_deg about x, inverting the
 * mounting rotation (R is orthonormal to ~1e-3). */
static void set_tilt(double roll_deg)
{
    const attitude_calibration_t *c = &attitude_calibration;
    const double r = roll_deg * M_PI / 180.0;
    const double v[3] = {0.0, sin(r), cos(r)}; /* accel in g: +z up when level */
    for (unsigned j = 0; j < 3u; ++j) {
        double s = 0.0, g = 0.0;
        for (unsigned k = 0; k < 3u; ++k) { s += c->rotation[k][j] * v[k]; }
        fake.acc[j] = (int16_t)lround(s * 4096.0);
        g = c->gyro_bias_dps[j];
        fake.gyr[j] = (int16_t)lround(g * 32.768);
    }
}

static void home_pose(void)
{
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        fake.pos[i] = joint_deg_to_raw(&cal[i], default_deg[i]);
        fake.spd[i] = 0;
    }
}

/* The skills' model in these tests: the walk network under another address, so the fake board
 * can tell a skill's model from the walk model. */
static policy_model_t skill_net;
static unsigned walk_prepares;
static bool walk_prepare_ok;

static void install(unsigned slot, const policy_model_t *model)
{
    walker.model[slot] = model;
    walker_action_make(&walker.action[slot], slot == WALKER_WALK_SLOT ? &walk_params : &action_params[slot]);
}
static bool acting(unsigned slot) { return walker.state == WALKER_ACTING && walker.slot == slot; }
/* The four switches of 2026-11, in the order they had then: pick, sit, roll, expressive. */
static void channels4(uint8_t c[WALKER_SLOTS], unsigned pick, unsigned sit, unsigned roll, unsigned expressive)
{
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) { c[s] = WALKER_NO_CHANNEL; }
    c[PICK] = (uint8_t)pick;
    c[SIT] = (uint8_t)sit;
    c[ROLL] = (uint8_t)roll;
    c[EXPRESSIVE] = (uint8_t)expressive;
}
static bool channels_ok4(unsigned pick, unsigned sit, unsigned roll, unsigned expressive)
{
    uint8_t c[WALKER_SLOTS];
    channels4(c, pick, sit, roll, expressive);
    return walker_channels_ok(c);
}
static bool set_channels4(unsigned pick, unsigned sit, unsigned roll, unsigned expressive)
{
    uint8_t c[WALKER_SLOTS];
    channels4(c, pick, sit, roll, expressive);
    return walker_set_channels(&walker, c);
}

static void reset(bool ready)
{
    memset(&fake, 0, sizeof(fake));
    skill_net = walk_model;
    walk_prepares = 0u;
    walk_prepare_ok = true;
    for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { fake.ch[i] = 1500u; }
    fake.ch[4] = 1000u; /* CH5 down */
    fake.ch[7] = 1000u; /* CH8 down */
    fake.has_rc = true;
    fake.age = 10u;
    fake.voltage_mv = 7400u;
    fake.imu_ok = fake.arm_ok = fake.bus_free = true;
    assert(joints_load(cal));
    home_pose();
    set_tilt(0.0);
    const walker_io_t io = {
        .user = NULL, .read_rc = f_rc, .read_app = f_app, .read_joints = f_joints, .read_board_voltage = f_board_voltage, .read_imu = f_imu, .arm = f_arm,
        .read_register = f_read_register, .write_register = f_write_register, .write_goals = f_write,
        .write_goals_speed = f_write_speed, .disarm = f_disarm, .bus_free = f_free, .millis = f_millis, .cycles = NULL
    };
    walker_init(&walker, &io, ready);
    /* no switches after walker_init (they are the models' own, actions.h): these tests' */
    uint8_t channel[WALKER_SLOTS];
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) { channel[s] = WALKER_NO_CHANNEL; }
    channel[PICK] = PICK_CH;
    channel[ROLL] = ROLL_CH;
    channel[SIT] = SIT_CH;
    channel[EXPRESSIVE] = EXPRESSIVE_CH;
    assert(walker_set_channels(&walker, channel));
    install(WALKER_WALK_SLOT, &walk_model);
}

/* Advance time in 1 ms ticks, servicing the walker when due. */
static void run_until(uint32_t t)
{
    while (fake.now < t) {
        ++fake.now;
        (void)walker_service(&walker, fake.now);
    }
}
static void run_for(uint32_t ms) { run_until(fake.now + ms); }

/* Runs until the walker has taken one more step. */
static void next_step(void)
{
    const uint32_t steps = walker.t.steps;
    while (walker.t.steps == steps) { run_for(1); }
}

static void switch_on(void) { fake.ch[4] = 2000u; }
static uint16_t goal_of(int32_t r) { return (uint16_t)(r < 0 ? 0 : r > 4095 ? 4095 : r); }
/* From torque on: the settle, one progress check, a little more. */
#define FIRST_CHECK_MS (WALKER_RETURN_SETTLE_MS + WALKER_RETURN_CHECK_MS)
static void switch_off(void) { fake.ch[4] = 1000u; }

/* Boot, see the switch down, then up: stand up and start walking. */
static void start_walking(void)
{
    run_for(100);
    assert(walker.state == WALKER_IDLE);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && !walker_holds_model(&walker));
    run_for(3000);
    assert(walker.state == WALKER_WALKING);
}

static void test_rc_mapping(void)
{
    for (uint16_t raw = 0; raw < 2048u; ++raw) {
        /* nearbyint rounds half to even, like Python's round(). */
        const double want = nearbyint((raw - 992) * 5 / 8.0 + 1500);
        assert(walker_crsf_to_us(raw) == (uint16_t)want);
    }
    uint16_t ch[WALKER_CHANNELS];
    for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { ch[i] = 1500u; }
    float cmd[3];
    ch[1] = 1599u; walker_twist(ch, cmd); assert(cmd[0] == 0.0f);          /* inside the dead zone */
    /* Capped at 0.2 m/s forwards and 0.18 backwards; 0.2 just past the dead zone, or the cap below it. */
    ch[1] = 1600u; walker_twist(ch, cmd); assert(cmd[0] == (float)0.2);
    ch[1] = 2000u; walker_twist(ch, cmd); assert(cmd[0] == (float)0.2);
    ch[1] = 1400u; walker_twist(ch, cmd); assert(cmd[0] == (float)-0.18);
    ch[1] = 1000u; walker_twist(ch, cmd); assert(cmd[0] == (float)-0.18);
    ch[1] = 1500u; ch[0] = 2000u; walker_twist(ch, cmd); assert(cmd[1] == (float)-0.25); /* right = -y */
    ch[0] = 1500u; ch[3] = 1000u; walker_twist(ch, cmd); assert(cmd[2] == (float)0.8);   /* left = +z */
    ch[7] = 1701u; assert(walker_mouth_deg(ch) == 30.0f);
    ch[7] = 1700u; assert(walker_mouth_deg(ch) == 0.0f);
    ch[4] = 1700u; assert(!walker_switch_on(ch));
    ch[4] = 1701u; assert(walker_switch_on(ch));
}

static void test_boot_requires_switch_off(void)
{
    reset(true);
    switch_on();
    run_for(500);
    assert(walker.state == WALKER_BOOT && fake.arm_calls == 0u);
    switch_off();
    run_for(60);
    assert(walker.state == WALKER_IDLE);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && fake.arm_calls == 1u);
}

/* The radio gone over 1 s while limp (RX_BIND binding a new one, switched off, out of range): a
 * switch already up when it comes back does not count, as at boot; it must be seen down first. A
 * shorter gap keeps what was seen. */
static void test_radio_back_requires_switch_off(void)
{
    reset(true);
    run_for(100);
    assert(walker.state == WALKER_IDLE);
    fake.age = WALKER_RC_LOST_LIMP_MS + 1u;
    run_for(100);
    switch_on();
    fake.age = 10u;
    run_for(500);
    assert(walker.state == WALKER_IDLE && fake.arm_calls == 0u);
    switch_off();
    run_for(60);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && fake.arm_calls == 1u);

    reset(true);
    run_for(100);
    fake.age = WALKER_RC_LOST_LIMP_MS;
    run_for(100);
    switch_on();
    fake.age = 10u;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && fake.arm_calls == 1u);
}

/* The same for DRIVE: silent past WALKER_RC_LOST_LIMP_MS, an earlier off no longer counts, so a
 * connection that comes later and starts with on (another port's program) does not stand the duck. */
static void test_app_back_requires_switch_off(void)
{
    reset(true);
    fake.has_rc = false;
    fake.has_app = true;
    fake.app_age = 10u;
    run_for(100);
    assert(walker.state == WALKER_IDLE);
    fake.app_age = WALKER_RC_LOST_LIMP_MS + 1u;
    run_for(100);
    fake.app.on = true;
    fake.app_age = 10u;
    run_for(500);
    assert(walker.state == WALKER_IDLE && fake.arm_calls == 0u);
    fake.app.on = false;
    run_for(60);
    fake.app.on = true;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && walker.driver == WALKER_BY_APP && fake.arm_calls == 1u);

    reset(true);
    fake.has_rc = false;
    fake.has_app = true;
    fake.app_age = 10u;
    run_for(100);
    fake.app_age = WALKER_RC_LOST_LIMP_MS;
    run_for(100);
    fake.app.on = true;
    fake.app_age = 10u;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && fake.arm_calls == 1u);
}

/* Limp, the joints and the IMU are read for STATUS, and nothing is written. */
static void test_limp_observes(void)
{
    reset(true);
    fake.pos[3] = 2100;
    set_tilt(40.0);
    run_for(500);
    assert(walker.state == WALKER_IDLE && fake.reads >= 9u);
    assert(fake.arm_calls == 0u && fake.writes == 0u && walker.t.lost_replies == 0u);
    assert(walker.t.position[3] == 2100 && walker.t.imu_valid);
    const double up = -walker.t.grav[2];
    assert(fabs(acos(up) * 180.0 / M_PI - 40.0) < 1.0); /* the display filter settles on the tilt */

    /* Servos that do not answer (no battery): zeros, not lost replies, one try a second. */
    fake.joint_failures = 1000u;
    const unsigned reads = fake.reads;
    run_for(2000);
    assert(fake.reads - reads >= 2u && fake.reads - reads <= 3u);
    assert(walker.t.position[3] == 0 && walker.t.lost_replies == 0u);
    fake.joint_failures = 0u;
    run_for(1000);
    assert(walker.t.position[3] == 2100);

    /* A USB host holding the bus is left alone. */
    fake.bus_free = false;
    const unsigned held = fake.reads;
    run_for(500);
    assert(fake.reads == held);
}

static void test_refusals(void)
{
    reset(true);
    run_for(100);
    fake.ch[1] = 2000u; /* stick pushed */
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_STICKS_NOT_CENTRED);
    fake.ch[1] = 1500u;
    run_for(500); /* still on: an explicit switch-off comes first */
    assert(walker.state == WALKER_WAIT_OFF && fake.arm_calls == 0u && fake.disarm_calls == 0u);
    switch_off();
    run_for(60);
    assert(walker.state == WALKER_IDLE);

    reset(false);
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_NOT_READY && fake.arm_calls == 0u);

    reset(true);
    fake.bus_free = false;
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_BUS_BUSY && fake.arm_calls == 0u && fake.disarm_calls == 0u);

    reset(true);
    fake.pos[0] = cal[0].lo - WALKER_OUT_OF_WINDOW - 1;
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_FAR_OUTSIDE_WINDOW && fake.arm_calls == 0u);
    assert(fake.disarm_calls == 1u && walker.state == WALKER_WAIT_OFF);

    reset(true);
    fake.pos[0] = cal[0].lo - WALKER_OUT_OF_WINDOW; /* just inside the margin: clamped hold */
    fake.arm_ok = false;
    run_for(100);
    switch_on();
    run_for(60);
    assert(fake.arm_calls == 1u && fake.hold[0] == cal[0].lo);
    assert(walker.last_stop == WALKER_STOP_BUS_ERROR && fake.disarm_calls == 1u);
}

/* A start needs the IMU. The stand-up does not use it, so without this the duck would stand for
 * 3 s and drop at the first walking cycle. */
static void test_start_needs_imu(void)
{
    /* No sample for a long time: refused before any torque, like the other refusals. */
    reset(true);
    fake.imu_ok = false;
    run_for(500);
    assert(walker.state == WALKER_IDLE && !walker.t.imu_valid);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_FEEDBACK_LOST);
    assert(walker.driver == WALKER_BY_NONE && fake.arm_calls == 0u && fake.disarm_calls == 0u && fake.writes == 0u);
    /* The IMU back: the switch must still go off first, then it starts as ever. */
    fake.imu_ok = true;
    run_for(500);
    assert(walker.state == WALKER_WAIT_OFF && fake.arm_calls == 0u);
    switch_off();
    run_for(60);
    assert(walker.state == WALKER_IDLE);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && fake.arm_calls == 1u);
    run_for(3000);
    assert(walker.state == WALKER_WALKING);

    /* A sample or two missed as the switch comes on (a slow request held the loop up): not a
     * refusal, the start waits for the next limp cycle with the switch still on. */
    reset(true);
    run_for(100);
    assert(walker.state == WALKER_IDLE);
    fake.imu_ok = false;
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_IDLE && walker.driver == WALKER_BY_NONE && fake.arm_calls == 0u);
    assert(walker.last_stop == WALKER_STOP_NONE);
    fake.imu_ok = true;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && walker.driver == WALKER_BY_REMOTE && fake.arm_calls == 1u);

    /* Missing for longer than the feedback timeout with the switch on: refused then. */
    reset(true);
    run_for(100);
    fake.imu_ok = false;
    switch_on();
    run_for(WALKER_FEEDBACK_TIMEOUT_MS + 2u * WALKER_IDLE_POLL_MS);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_FEEDBACK_LOST && fake.arm_calls == 0u);

    /* The app's remote the same. */
    reset(true);
    fake.has_rc = false;
    fake.imu_ok = false;
    fake.has_app = true;
    fake.app_age = 10u;
    run_for(500);
    assert(walker.state == WALKER_IDLE);
    fake.app.on = true;
    run_for(60);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_FEEDBACK_LOST);
    assert(walker.driver == WALKER_BY_NONE && fake.arm_calls == 0u);
}

static void test_stand_up_ramp(void)
{
    reset(true);
    run_for(100);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { fake.pos[i] = (cal[i].lo + cal[i].hi) / 2; } /* crouched */
    int32_t from[JOINT_COUNT], to[JOINT_COUNT];
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        from[i] = fake.pos[i];
        to[i] = joint_deg_to_raw(&cal[i], default_deg[i]);
    }
    switch_on();
    next_step();
    assert(walker.state == WALKER_STANDING_UP && fake.writes == 1u);
    const uint32_t t0 = fake.now;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { assert(fake.hold[i] == from[i] && fake.goals[i] == from[i]); }
    run_until(t0 + 1500u); /* s = 0.5, smoothstep 0.5 */
    assert(fake.writes == 76u);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        assert(fake.goals[i] == (int32_t)(from[i] + (to[i] - from[i]) * 0.5));
    }
    run_until(t0 + 2980u);
    assert(walker.state == WALKER_STANDING_UP && fake.writes == 150u);
    run_until(t0 + 3000u); /* last ramp write at home, then the first policy write */
    assert(walker.state == WALKER_WALKING && fake.writes == 152u && walker.t.policy_steps == 1u);

    /* Switch off half way: limp at once. */
    reset(true);
    run_for(100);
    switch_on();
    run_for(1000);
    switch_off();
    run_for(20);
    /* The switch is already down, so it goes straight back to idle. */
    assert(walker.state == WALKER_IDLE && walker.last_stop == WALKER_STOP_SWITCH_OFF_STANDING_UP);
    assert(fake.disarm_calls == 1u);

    /* Up to 7 lost cycles (140 ms) are ridden out, the 8th ends it. */
    reset(true);
    run_for(100);
    switch_on();
    run_for(60);
    fake.joint_failures = 7u;
    run_for(200);
    assert(walker.state == WALKER_STANDING_UP);
    fake.joint_failures = 8u;
    run_for(200);
    assert(walker.last_stop == WALKER_STOP_FEEDBACK_LOST && fake.disarm_calls == 1u);
}

/* The hip pitches (12, 22) are marked inside their windows, refused outside them unmarked, and
 * brought back first when marked. */
static void test_hip_return(void)
{
    const unsigned left = index_of(22u), right = index_of(12u);
    assert(joint_turns_freely(left) && joint_turns_freely(right) && !joint_turns_freely(index_of(23u)));

    /* Inside, unmarked: marked, then the plain stand-up. */
    reset(true);
    run_for(100);
    switch_on();
    next_step();
    assert(walker.state == WALKER_STANDING_UP && !walker.returning && !fake.speed_given);
    assert(fake.mark[left] == JOINT_MARK && fake.mark[right] == JOINT_MARK && fake.mark_writes == 3u);
    assert(fake.mark[index_of(32u)] == JOINT_MARK); /* the head yaw too */
    run_for(3000);
    assert(walker.state == WALKER_WALKING);

    /* Already marked: not written again. */
    reset(true);
    fake.mark[left] = fake.mark[right] = fake.mark[index_of(32u)] = JOINT_MARK;
    run_for(100);
    switch_on();
    next_step();
    assert(walker.state == WALKER_STANDING_UP && fake.mark_writes == 0u);

    /* Outside, unmarked (power lost since): refused without torque. */
    reset(true);
    fake.pos[left] = cal[left].hi + 500;
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_TURN_UNKNOWN && fake.arm_calls == 0u && walker.state == WALKER_WAIT_OFF);
    /* Just outside counts too, unlike the 60-count margin of the other joints. */
    reset(true);
    fake.pos[right] = cal[right].lo - 1;
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_TURN_UNKNOWN && fake.arm_calls == 0u);
    /* A mark that cannot be read is no mark. */
    reset(true);
    fake.mark[left] = JOINT_MARK;
    fake.register_fails = true;
    fake.pos[left] = cal[left].hi + 500;
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_TURN_UNKNOWN && fake.arm_calls == 0u);

    /* Marked and outside on either side: torque on where they are, the goals after the settle and
     * again and again, no plain goal writes, then the ramp. */
    reset(true);
    fake.mark[left] = fake.mark[right] = JOINT_MARK;
    fake.pos[left] = cal[left].hi + 2000;  /* about 176 deg past its edge */
    fake.pos[right] = cal[right].lo - 300;
    run_for(100);
    switch_on();
    next_step();
    const uint32_t t_arm = fake.now;
    assert(walker.state == WALKER_STANDING_UP && walker.returning && fake.arm_calls == 1u && fake.speed_given);
    /* A hip coming back: the head goes first (already at its pose here), the hips only creep. */
    assert(fake.hold[left] == goal_of(fake.pos[left]) && fake.speed[left] == WALKER_HEAD_FIRST_HIP_SPEED);
    assert(fake.hold[right] == goal_of(fake.pos[right]) && fake.speed[right] == WALKER_HEAD_FIRST_HIP_SPEED);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if (i != left && i != right) { assert(fake.speed[i] == 0u && fake.hold[i] == fake.pos[i]); }
    }
    run_until(t_arm + WALKER_RETURN_SETTLE_MS - 30u);
    assert(fake.speed_writes == 0u); /* not right after torque on */
    run_until(t_arm + WALKER_RETURN_SETTLE_MS + 30u);
    assert(fake.speed_writes == 1u);
    assert(fake.sgoals[left] == cal[left].hi - WALKER_RETURN_INSIDE && fake.sspeed[left] == WALKER_RETURN_SPEED);
    assert(fake.sgoals[right] == cal[right].lo + WALKER_RETURN_INSIDE && fake.sspeed[right] == WALKER_RETURN_SPEED);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if (joint_moves_first(i)) {
            assert(fake.sspeed[i] == WALKER_RETURN_SPEED && fake.sgoals[i] == joint_deg_to_raw(&cal[i], default_deg[i]));
        } else if (i != left && i != right) {
            assert(fake.sspeed[i] == 0u && fake.sgoals[i] == fake.hold[i]);
        }
    }
    for (int k = 0; k < 4; ++k) { /* 500 counts a second, both coming nearer */
        run_for(500);
        fake.pos[left] -= 250;
        fake.pos[right] = fake.pos[right] + 100 < cal[right].lo + 10 ? fake.pos[right] + 100 : cal[right].lo + 10;
    }
    assert(walker.returning && fake.writes == 0u && walker.state == WALKER_STANDING_UP);
    assert(fake.speed_writes >= 7u && fake.sgoals[left] == cal[left].hi - WALKER_RETURN_INSIDE);
    fake.pos[left] = cal[left].hi - 20;
    const uint32_t t_in = fake.now;
    next_step();
    assert(!walker.returning && fake.writes == 1u);
    assert(walker.ramp_from[left] == cal[left].hi - 20 && walker.ramp_from[right] == cal[right].lo + 10);
    assert(fake.goals[left] == (uint16_t)(cal[left].hi - 20));
    run_until(t_in + 3100u);
    assert(walker.state == WALKER_WALKING);

    /* Not coming nearer: limp after the first check. */
    reset(true);
    fake.mark[left] = JOINT_MARK;
    fake.pos[left] = cal[left].hi + 800;
    run_for(100);
    switch_on();
    next_step();
    assert(walker.returning);
    run_for(FIRST_CHECK_MS - 40u); /* the check counts from the goal, not from torque on */
    assert(walker.returning && walker.state == WALKER_STANDING_UP && fake.speed_writes >= 4u);
    run_for(80u);
    assert(walker.last_stop == WALKER_STOP_RETURN_FAILED && fake.disarm_calls == 1u && fake.writes == 0u);

    /* The first goal sent but not taken (docs/hd-1910.md section 3): the next one is, still in time. */
    reset(true);
    fake.mark[left] = JOINT_MARK;
    fake.pos[left] = cal[left].hi + 800;
    fake.speed_drops = 1u;
    run_for(100);
    switch_on();
    next_step();
    while (walker.state == WALKER_STANDING_UP && walker.returning) {
        next_step();
        if (fake.sgoal_taken) { fake.pos[left] -= 4; } /* 200 counts a second once it has a goal */
    }
    assert(walker.state == WALKER_STANDING_UP && walker.last_stop != WALKER_STOP_RETURN_FAILED);
    assert(fake.speed_writes >= 2u && fake.pos[left] <= cal[left].hi);
    /* Every goal lost: no progress, limp at the first check. */
    reset(true);
    fake.mark[left] = JOINT_MARK;
    fake.pos[left] = cal[left].hi + 800;
    fake.speed_drops = 1000u;
    run_for(100);
    switch_on();
    next_step();
    while (walker.state == WALKER_STANDING_UP) {
        next_step();
        if (fake.sgoal_taken) { fake.pos[left] -= 4; }
    }
    assert(walker.last_stop == WALKER_STOP_RETURN_FAILED && fake.speed_writes == 4u); /* 0.3, 0.56, 0.82, 1.08 s */

    /* Coming nearer, but too slowly to be in by WALKER_RETURN_MAX_MS. */
    reset(true);
    fake.mark[right] = JOINT_MARK;
    fake.pos[right] = cal[right].lo - 3000;
    run_for(100);
    switch_on();
    next_step();
    while (walker.state == WALKER_STANDING_UP) { /* 50 counts a second: steady, but 60 s to go */
        next_step();
        fake.pos[right] += 1;
    }
    assert(walker.last_stop == WALKER_STOP_RETURN_FAILED);
    assert(fake.now - 100u >= WALKER_RETURN_MAX_MS && fake.now - 100u <= WALKER_RETURN_MAX_MS + 1100u);

    /* The switch off while bringing back: limp at once. */
    reset(true);
    fake.mark[left] = JOINT_MARK;
    fake.pos[left] = cal[left].hi + 800;
    run_for(100);
    switch_on();
    run_for(200);
    switch_off();
    run_for(20);
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF_STANDING_UP && fake.disarm_calls == 1u);

    /* Feedback lost while bringing back. */
    reset(true);
    fake.mark[left] = JOINT_MARK;
    fake.pos[left] = cal[left].hi + 800;
    run_for(100);
    switch_on();
    next_step();
    fake.joint_failures = 8u;
    run_for(200);
    assert(walker.last_stop == WALKER_STOP_FEEDBACK_LOST && fake.disarm_calls == 1u);
}

/* With the duck on its back the head hangs where the legs come round: the neck and head pitch go to
 * the stand pose first, then the hips. */
static void test_head_first(void)
{
    const unsigned hip = index_of(12u), neck = index_of(30u), head = index_of(31u);
    assert(joint_moves_first(neck) && joint_moves_first(head) && !joint_moves_first(index_of(32u)));
    const uint16_t neck_pose = (uint16_t)joint_deg_to_raw(&cal[neck], default_deg[neck]);
    const uint16_t head_pose = (uint16_t)joint_deg_to_raw(&cal[head], default_deg[head]);

    reset(true);
    fake.mark[hip] = JOINT_MARK;
    fake.pos[hip] = cal[hip].lo - 300;
    fake.pos[neck] = neck_pose + 600; /* hanging back, about 53 deg */
    fake.pos[head] = head_pose - 400;
    run_for(100);
    switch_on();
    next_step();
    const uint32_t t_arm = fake.now;
    assert(walker.returning && fake.hold[neck] == fake.pos[neck] && fake.speed[neck] == 0u);
    assert(fake.speed[hip] == WALKER_HEAD_FIRST_HIP_SPEED);
    run_until(t_arm + WALKER_RETURN_SETTLE_MS + 30u);
    /* The head to its pose, the hip held where torque came on. */
    assert(fake.speed_writes == 1u);
    assert(fake.sgoals[neck] == neck_pose && fake.sspeed[neck] == WALKER_RETURN_SPEED);
    assert(fake.sgoals[head] == head_pose && fake.sspeed[head] == WALKER_RETURN_SPEED);
    assert(fake.sgoals[hip] == goal_of(cal[hip].lo - 300) && fake.sspeed[hip] == WALKER_HEAD_FIRST_HIP_SPEED);
    /* The hip does not move meanwhile and is not counted as slow: nothing is checked yet. */
    run_for(2000);
    assert(walker.returning && walker.state == WALKER_STANDING_UP && fake.speed_writes >= 8u);
    assert(fake.sgoals[hip] == goal_of(cal[hip].lo - 300));
    /* The head gets there: the hip's goal goes out, the head kept at its pose. */
    fake.pos[neck] = neck_pose + 30;
    fake.pos[head] = head_pose - 20;
    next_step();
    assert(fake.sgoals[hip] == cal[hip].lo + WALKER_RETURN_INSIDE && fake.sspeed[hip] == WALKER_RETURN_SPEED);
    assert(fake.sgoals[neck] == neck_pose && fake.sspeed[neck] == WALKER_RETURN_SPEED);
    const uint32_t t_hip = fake.now;
    run_for(500);
    fake.pos[hip] = cal[hip].lo + 10;
    next_step();
    assert(!walker.returning && walker.state == WALKER_STANDING_UP && fake.now - t_hip < WALKER_RETURN_CHECK_MS);
    run_for(3100);
    assert(walker.state == WALKER_WALKING);

    /* The head cannot get there (the ground): the hips go anyway after WALKER_HEAD_FIRST_MAX_MS. */
    reset(true);
    fake.mark[hip] = JOINT_MARK;
    fake.pos[hip] = cal[hip].lo - 300;
    fake.pos[neck] = neck_pose + 600;
    run_for(100);
    switch_on();
    next_step();
    const uint32_t t_arm2 = fake.now;
    run_until(t_arm2 + WALKER_RETURN_SETTLE_MS + WALKER_HEAD_FIRST_MAX_MS - 40u);
    assert(fake.sgoals[hip] == goal_of(cal[hip].lo - 300) && walker.returning);
    run_until(t_arm2 + WALKER_RETURN_SETTLE_MS + WALKER_HEAD_FIRST_MAX_MS + 40u);
    assert(fake.sgoals[hip] == cal[hip].lo + WALKER_RETURN_INSIDE && walker.returning);
    run_for(500);
    fake.pos[hip] = cal[hip].lo + 10;
    next_step();
    assert(!walker.returning && walker.state == WALKER_STANDING_UP);

    /* Only the head yaw coming back: no head first. */
    reset(true);
    fake.mark[index_of(32u)] = JOINT_MARK;
    fake.pos[index_of(32u)] = cal[index_of(32u)].hi + 300;
    fake.pos[neck] = neck_pose + 600;
    run_for(100);
    switch_on();
    next_step();
    assert(walker.returning && !walker.head_first && fake.speed[index_of(32u)] == WALKER_RETURN_SPEED);
    run_for(WALKER_RETURN_SETTLE_MS + 30u);
    assert(fake.sgoals[neck] == fake.hold[neck] && fake.sspeed[neck] == 0u);
}

/* The head yaw (32): marked and brought back like the hip pitches, but held where it is instead of
 * stopping the duck. */
static void test_head_yaw_return(void)
{
    const unsigned yaw = index_of(32u), hip = index_of(22u);
    assert(joint_turns_freely(yaw) && joint_never_stops(yaw) && !joint_never_stops(hip));

    /* Outside, unmarked: held at its reading, the rest stand up and walk, the held goal every write. */
    reset(true);
    fake.pos[yaw] = cal[yaw].hi + 400;
    run_for(100);
    switch_on();
    next_step();
    assert(walker.state == WALKER_STANDING_UP && !walker.returning && walker.frozen[yaw]);
    assert(fake.arm_calls == 1u && fake.hold[yaw] == (uint16_t)(cal[yaw].hi + 400));
    assert(fake.goals[yaw] == (uint16_t)(cal[yaw].hi + 400));
    run_for(3200);
    assert(walker.state == WALKER_WALKING && fake.goals[yaw] == (uint16_t)(cal[yaw].hi + 400));
    const uint32_t writes = fake.writes;
    run_for(500);
    assert(fake.writes > writes && fake.goals[yaw] == (uint16_t)(cal[yaw].hi + 400));
    /* The next session starts afresh: inside now, marked and driven by the policy again. */
    switch_off();
    run_for(100);
    fake.pos[yaw] = 2048;
    switch_on();
    next_step();
    assert(walker.state == WALKER_STANDING_UP && !walker.frozen[yaw] && fake.mark[yaw] == JOINT_MARK);

    /* Below 0 (past +180 deg), unmarked: held at 0, the nearest goal a servo takes. */
    reset(true);
    fake.pos[yaw] = -300;
    run_for(100);
    switch_on();
    next_step();
    assert(walker.frozen[yaw] && fake.hold[yaw] == 0u && walker.state == WALKER_STANDING_UP);

    /* Marked and outside: brought back like a hip, then the ramp, not held. */
    reset(true);
    fake.mark[yaw] = JOINT_MARK;
    fake.pos[yaw] = cal[yaw].hi + 600;
    run_for(100);
    switch_on();
    next_step();
    assert(walker.returning && fake.hold[yaw] == goal_of(cal[yaw].hi + 600) && fake.speed[yaw] == WALKER_RETURN_SPEED);
    run_for(500);
    assert(fake.sgoals[yaw] == cal[yaw].hi - WALKER_RETURN_INSIDE && fake.sspeed[yaw] == WALKER_RETURN_SPEED);
    fake.pos[yaw] = cal[yaw].hi - 20;
    next_step();
    assert(!walker.returning && !walker.frozen[yaw] && fake.writes == 1u);
    run_for(3100);
    assert(walker.state == WALKER_WALKING);

    /* Marked, not coming nearer: held where it reads at the check, the duck stands up. */
    reset(true);
    fake.mark[yaw] = JOINT_MARK;
    fake.pos[yaw] = cal[yaw].hi + 800;
    run_for(100);
    switch_on();
    next_step();
    assert(walker.returning);
    run_for(FIRST_CHECK_MS + 40u);
    assert(walker.state == WALKER_STANDING_UP && !walker.returning && walker.frozen[yaw] && fake.disarm_calls == 0u);
    assert(fake.writes >= 1u && fake.goals[yaw] == (uint16_t)(cal[yaw].hi + 800));
    run_for(3100);
    assert(walker.state == WALKER_WALKING && fake.goals[yaw] == (uint16_t)(cal[yaw].hi + 800));

    /* With a hip coming back fine: the head yaw is held, the hip still waited for, then the ramp. */
    reset(true);
    fake.mark[yaw] = fake.mark[hip] = JOINT_MARK;
    fake.pos[yaw] = cal[yaw].hi + 800;
    fake.pos[hip] = cal[hip].hi + 2000;
    run_for(100);
    switch_on();
    next_step();
    for (int k = 0; k < 3; ++k) {
        run_for(500);
        fake.pos[hip] -= 300;
    }
    assert(walker.returning && walker.frozen[yaw] && fake.writes == 0u);
    /* Held from the check on: its goal its reading, the hip's still the way back. */
    assert(fake.sgoals[yaw] == goal_of(cal[yaw].hi + 800) && fake.sgoals[hip] == cal[hip].hi - WALKER_RETURN_INSIDE);
    fake.pos[hip] = cal[hip].hi - 20;
    fake.pos[yaw] = cal[yaw].hi + 790; /* crept a little on its slow return goal */
    next_step();
    assert(!walker.returning && fake.writes == 1u && fake.goals[yaw] == (uint16_t)(cal[yaw].hi + 790));

    /* A hip not coming nearer still stops the duck, the head yaw held or not. */
    reset(true);
    fake.mark[yaw] = fake.mark[hip] = JOINT_MARK;
    fake.pos[yaw] = cal[yaw].hi + 800;
    fake.pos[hip] = cal[hip].hi + 800;
    run_for(100);
    switch_on();
    next_step();
    run_for(FIRST_CHECK_MS + 40u);
    assert(walker.last_stop == WALKER_STOP_RETURN_FAILED && fake.disarm_calls == 1u);

    /* Outside, unmarked, with an unmarked hip outside too: the hip refuses as before. */
    reset(true);
    fake.pos[yaw] = cal[yaw].hi + 400;
    fake.pos[hip] = cal[hip].hi + 400;
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_TURN_UNKNOWN && fake.arm_calls == 0u);
}

static void test_walking(void)
{
    reset(true);
    start_walking();
    const uint32_t steps = walker.t.policy_steps, writes = fake.writes;
    run_for(1000);
    assert(walker.t.policy_steps == steps + 50u && fake.writes == writes + 50u);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { assert(fake.goals[i] >= cal[i].lo && fake.goals[i] <= cal[i].hi); }
    assert(fake.goals[MOUTH_INDEX] == joint_deg_to_raw(&cal[MOUTH_INDEX], 0.0));
    /* The walk's action filter on the raw action: legs 0.35, head 0.45 (the vendor's current
     * runtime). The observation keeps the raw action. */
    float before[POLICY_ACTIONS];
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) { before[j] = walker.act_filt[j]; }
    run_for(20);
    assert(walker.t.policy_steps == steps + 51u);
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
        assert(walker.prev_action[j] == walker.t.action[j]);
        const bool head = j >= 5u && j <= 8u;
        const float alpha = head ? 0x1.ccccccp-2f : 0x1.666666p-2f, keep = head ? 0x1.19999ap-1f : 0x1.4cccccp-1f;
        assert(walker.act_filt[j] == before[j] * alpha + walker.t.action[j] * keep);
    }
    fake.ch[7] = 2000u;
    run_for(20);
    assert(fake.goals[MOUTH_INDEX] == joint_deg_to_raw(&cal[MOUTH_INDEX], 30.0));
    /* Stale remote: stand still with the mouth shut, but keep balancing. */
    fake.ch[1] = 2000u;
    fake.age = 251u;
    run_for(20);
    assert(walker.t.cmd[0] == 0.0f && walker.t.mouth_deg == 0.0f && walker.state == WALKER_WALKING);
    fake.age = 1000u;
    run_for(20);
    assert(walker.state == WALKER_WALKING);
    fake.age = 1001u;
    run_for(20);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_RC_LOST && fake.disarm_calls == 1u);

    reset(true);
    start_walking();
    switch_off();
    run_for(20);
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && fake.disarm_calls == 1u);
    run_for(100);
    assert(walker.state == WALKER_IDLE);
}

/* No faster first half second at a start (the vendor's 0.25 m/s kick, removed from this firmware): the
 * command is the capped stick from the first cycle. */
static void test_speed_cap(void)
{
    reset(true);
    start_walking();
    run_until(walker.next_ms - 1u);
    fake.ch[1] = 1600u;
    const uint32_t t = walker.next_ms;
    for (unsigned k = 0; k < 26u; ++k) {
        next_step();
        assert(fake.now == t + 20u * k && walker.t.cmd[0] == (float)0.2);
    }
    fake.ch[1] = 1500u;
    next_step();
    assert(walker.t.cmd[0] == 0.0f);
    fake.ch[1] = 1400u; /* a new start, backwards */
    next_step();
    assert(walker.t.cmd[0] == (float)-0.18);
    fake.ch[1] = 1000u;
    next_step();
    assert(walker.t.cmd[0] == (float)-0.18);
}

static void test_tilt_and_feedback(void)
{
    reset(true);
    start_walking();
    set_tilt(20.0);
    run_for(2000);
    assert(walker.state == WALKER_WALKING);
    set_tilt(30.0);
    run_for(2000);
    assert(walker.last_stop == WALKER_STOP_TILT && fake.disarm_calls == 1u);

    reset(true);
    start_walking();
    fake.joint_failures = 7u; /* 140 ms without feedback is ridden out */
    run_for(300);
    assert(walker.state == WALKER_WALKING && walker.t.lost_replies == 7u);
    fake.joint_failures = 8u;
    run_for(300);
    assert(walker.last_stop == WALKER_STOP_FEEDBACK_LOST && fake.disarm_calls == 1u);

    reset(true);
    start_walking();
    fake.imu_ok = false;
    run_for(300);
    assert(walker.last_stop == WALKER_STOP_FEEDBACK_LOST && walker.t.lost_replies == 0u);
}

static void test_host_stop_and_pacing(void)
{
    reset(true);
    walker_stop(&walker, WALKER_STOP_HOST); /* limp already: nothing to do */
    assert(fake.disarm_calls == 0u && walker.state == WALKER_BOOT);
    start_walking();
    assert(walker_owns_bus(&walker));
    walker_stop(&walker, WALKER_STOP_HOST);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_HOST && fake.disarm_calls == 1u);
    assert(!walker_owns_bus(&walker));

    reset(true);
    start_walking();
    fake.step_cost_ms = 30u; /* each step overruns its 20 ms period */
    const uint32_t steps = walker.t.policy_steps;
    run_for(300);
    assert(walker.t.policy_steps - steps == 10u); /* every 30 ms, never a catch-up burst */
}

static void pick_on(void) { fake.ch[PICK_CH] = 2000u; }
static void pick_off(void) { fake.ch[PICK_CH] = 1000u; }

static uint16_t home_goal(unsigned i, double mouth_deg)
{
    return (uint16_t)joint_deg_to_raw(&cal[i], i == MOUTH_INDEX ? mouth_deg : default_deg[i]);
}

/* Runs until the next policy step and returns its index (0-based). */
static unsigned next_pick_step(void)
{
    const uint32_t steps = walker.t.policy_steps;
    const uint32_t t0 = fake.now;
    while (walker.t.policy_steps == steps) {
        run_for(1);
        if (fake.now - t0 > 5000u) {
            fprintf(stderr, "next_pick_step: no policy step for 5 s: state %d stop %d skill_step %u\n", walker.state, walker.last_stop, walker.action_step);
            abort();
        }
    }
    return walker.action_step - 1u;
}

/* Walk with pick and getup: a stored model is made ready by
 * the board for each use; the fake only counts the calls and may refuse. */
static unsigned prepare_calls;
static bool prepare_ok;
static const policy_model_t *f_prepare(void *u, const policy_model_t *stored)
{
    (void)u;
    /* The walk model: made ready before a stand-up and to walk on after a skill. */
    if (stored == walker.model[0]) {
        ++walk_prepares;
        return walk_prepare_ok ? stored : NULL;
    }
    ++prepare_calls;
    return prepare_ok ? stored : NULL;
}

static void start_walk_pick(void)
{
    reset(true);
    walker.io.prepare_model = f_prepare;
    install(PICK, &skill_net); /* any model: the test is about the switching */
    prepare_calls = 0u;
    prepare_ok = true;
    pick_off();
    start_walking();
}

static void test_walk_pick(void)
{
    start_walk_pick();
    pick_on(); /* within the first second of walking: ignored until seen off again */
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    run_for(1000);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    pick_off();
    run_for(40);
    /* Stick forward: every action by hand waits for the sticks centred, and that flip does
     * not count; centred later with the switch still on, nothing. */
    fake.ch[1] = 2000u;
    pick_on();
    run_for(40);
    fake.ch[1] = 1500u;
    run_for(40);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    pick_off();
    run_for(40);
    pick_on();
    const uint32_t policy = walker.t.policy_steps, writes = fake.writes;
    next_step();
    /* The switching cycle only prepares the model: no policy step, no goals. */
    assert(acting(PICK) && prepare_calls == 1u && walker.action_step == 0u);
    fake.ch[1] = 2000u; /* stick forward: ignored while picking */
    assert(walker.t.policy_steps == policy && fake.writes == writes && walker.t.slot[PICK].loads == 1u);
    assert(next_pick_step() == 0u && walker.t.obs[48] == 1.0f && walker.t.obs[49] == 0.0f);
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }
    /* The action filter on the raw action: legs 0.35, head 0.45, the vendor's current runtime. The
     * observation keeps the raw action. */
    float before[POLICY_ACTIONS];
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) { before[j] = walker.act_filt[j]; }
    assert(next_pick_step() == 1u);
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
        assert(walker.prev_action[j] == walker.t.action[j]);
        const bool head = j >= 5u && j <= 8u;
        const float alpha = head ? 0x1.ccccccp-2f : 0x1.666666p-2f, keep = head ? 0x1.19999ap-1f : 0x1.4cccccp-1f;
        assert(walker.act_filt[j] == before[j] * alpha + walker.t.action[j] * keep);
    }
    while (acting(PICK)) {
        const unsigned k = next_pick_step();
        const double phase = 2.0 * M_PI * (double)k / PICK_STEPS;
        assert(fabs(walker.t.obs[48] - cos(phase)) < 1e-6 && fabs(walker.t.obs[49] - sin(phase)) < 1e-6);
        assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, k < PICK_MOUTH_STEPS ? MOUTH_MAX_DEG : 0.0));
    }
    /* Straight back to walking, fresh action filter (the vendor's reset), after
     * PICK_RUN_STEPS of the cycle. */
    assert(walker.state == WALKER_WALKING && walker.t.policy_steps - policy == PICK_RUN_STEPS);
    next_step();
    assert(walker.t.obs[48] > 0.0f && walker.t.obs[48] <= (float)0.2); /* the stick again, capped, no kick */
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }
    fake.ch[1] = 1500u;

    /* Still on after the pick: nothing; off, then on again a second later. */
    run_for(1500);
    assert(walker.state == WALKER_WALKING && prepare_calls == 1u);
    pick_off();
    run_for(40);
    pick_on();
    run_for(40);
    assert(acting(PICK) && prepare_calls == 2u);

    /* Picking: only past 55 deg is a fall; CH5 limps at once. */
    set_tilt(40.0);
    run_for(1500);
    assert(acting(PICK));
    switch_off();
    run_for(40);
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && fake.disarm_calls == 1u);

    /* Past 55 deg is a fall: limp, and without a getup model waiting for CH5 (the gravity
     * filter needs about a second to follow a step in tilt). Remote loss stops a pick too. */
    start_walk_pick();
    run_for(1100);
    pick_on();
    run_for(40);
    assert(acting(PICK));
    set_tilt(60.0);
    run_for(2000);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_TILT && fake.disarm_calls == 1u);
    start_walk_pick();
    run_for(1100);
    pick_on();
    run_for(40);
    assert(acting(PICK));
    fake.has_rc = false;
    run_for(100);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_RC_LOST);

    /* A refused model (no SRAM, failed copy) keeps the duck walking. */
    start_walk_pick();
    prepare_ok = false;
    run_for(1100);
    pick_on();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 1u && walker.t.slot[PICK].load_failures == 1u);
    pick_off();
    run_for(40);
    prepare_ok = true;
    pick_on();
    run_for(40);
    assert(acting(PICK) && prepare_calls == 2u);

    /* A stale frame with the switch on starts nothing. */
    start_walk_pick();
    run_for(1100);
    fake.age = 300u;
    pick_on();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
}

static void sit_on(void) { fake.ch[SIT_CH] = 2000u; }
static void sit_off(void) { fake.ch[SIT_CH] = 1000u; }

/* Runs until the getup state ends, at most 10 s. */
static void run_while_getting_up(void)
{
    const uint32_t limit = fake.now + 10000u;
    while (acting(GETUP) && fake.now < limit) { run_for(1); }
}

static void roll_on(void) { fake.ch[ROLL_CH] = 2000u; }
static void roll_off(void) { fake.ch[ROLL_CH] = 1000u; }

/* Pick and roll models, no getup model (any model will do for the switching). */
static void start_walk_roll(void)
{
    start_walk_pick();
    install(ROLL, &skill_net);
    sit_off();
    roll_off();
}

/* Runs until the roll ends, at most 10 s. */
static void run_while_rolling(void)
{
    const uint32_t limit = fake.now + 10000u;
    while (acting(ROLL) && fake.now < limit) { run_for(1); }
}

/* The roll switch, seen off since the last use, a second into the walk. */
static void flip_roll(void)
{
    run_for(1100);
    roll_off();
    run_for(40);
    roll_on();
}

static void test_walk_roll(void)
{
    start_walk_roll();
    roll_on(); /* within the first second of walking: ignored until seen off again */
    run_for(1200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    roll_off();
    run_for(40);
    fake.ch[1] = 2000u; /* walking forward: the switch does nothing and must be seen off again */
    roll_on();
    run_for(100);
    fake.ch[1] = 1500u;
    run_for(100);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    roll_off();
    run_for(40);
    fake.ch[7] = 2000u; /* mouth open while walking */
    roll_on();
    const uint32_t policy = walker.t.policy_steps, writes = fake.writes;
    next_step();
    /* The switching cycle reads the model in: no policy step, no goals. */
    assert(acting(ROLL) && prepare_calls == 1u && walker.t.slot[ROLL].loads == 1u && walker_holds_model(&walker));
    assert(walker.t.policy_steps == policy && fake.writes == writes && walker.action_step == 0u);
    /* Zero command and head input, a fresh filter with the roll smoothing, the mouth closed. */
    next_step();
    assert(walker.action_step == 1u && walker.t.policy_steps == policy + 1u);
    for (unsigned j = 34; j < POLICY_OBS; ++j) { assert(walker.t.obs[j] == 0.0f); }
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) { assert(walker.act_filt[j] == walker.t.action[j] * 0.85f); }
    assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, 0.0));
    /* Level all along (the model did not turn it over): over at the vendor's 1.9 s, then
     * walking with a fresh filter. The pick switch does nothing meanwhile. */
    pick_on();
    run_while_rolling();
    assert(walker.state == WALKER_WALKING && walker.t.slot[ROLL].done == 1u && walker.t.slot[PICK].loads == 0u);
    assert(!walker_holds_model(&walker));
    assert(walker.t.policy_steps - policy == ROLL_MIN_STEPS);
    next_step();
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }
    assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, MOUTH_MAX_DEG));
    pick_off();
    fake.ch[7] = 1000u;

    /* Upside down: no tilt stop; over once level for 1 s. */
    flip_roll();
    next_step();
    assert(acting(ROLL) && prepare_calls == 2u);
    const uint32_t second = walker.t.policy_steps;
    set_tilt(150.0);
    run_for(2500);
    assert(acting(ROLL));
    set_tilt(0.0);
    const uint32_t at_level = walker.t.policy_steps;
    run_while_rolling();
    assert(walker.state == WALKER_WALKING && walker.t.slot[ROLL].done == 2u);
    assert(walker.t.policy_steps - at_level >= WALKER_UP_STEPS && walker.t.policy_steps - second < ROLL_STEPS);

    /* At 5 s it ends anyway: within the walking limit it walks on ... */
    flip_roll();
    next_step();
    const uint32_t tilted = walker.t.policy_steps;
    set_tilt(20.0);
    run_while_rolling();
    assert(walker.state == WALKER_WALKING && walker.t.slot[ROLL].done == 3u && walker.t.policy_steps - tilted == ROLL_STEPS);
    set_tilt(0.0);

    /* ... past it, without a getup model, it is a fall: limp, waiting for CH5 (test_walk_auto_getup
     * has the getup model). */
    flip_roll();
    next_step();
    assert(acting(ROLL));
    const uint32_t third = walker.t.policy_steps, disarms = fake.disarm_calls;
    set_tilt(150.0);
    run_while_rolling();
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_ACTION_TIMEOUT);
    assert(walker.t.slot[ROLL].timeouts == 1u && walker.t.policy_steps - third == ROLL_STEPS);
    assert(fake.disarm_calls == disarms + 1u);

    /* A refused model (no SRAM, an unreadable flash) keeps the duck walking. */
    start_walk_roll();
    prepare_ok = false;
    flip_roll();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 1u && walker.t.slot[ROLL].load_failures == 1u);
    prepare_ok = true;
    roll_off();
    run_for(40);
    roll_on();
    run_for(40);
    assert(acting(ROLL) && prepare_calls == 2u);
    /* CH5 limps at once. */
    const unsigned limp = fake.disarm_calls;
    switch_off();
    run_for(40);
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && fake.disarm_calls == limp + 1u && !walker_owns_bus(&walker));

    /* Picking ignores the roll switch; without a roll model walking does too. */
    start_walk_roll();
    run_for(1100);
    pick_on();
    run_for(40);
    assert(acting(PICK));
    roll_on();
    run_for(500);
    assert(acting(PICK) && walker.t.slot[ROLL].loads == 0u);
    start_walk_pick();
    flip_roll();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
}

/* Pick, roll and sit models, no getup model (any model will do for the switching); the sit switch is
 * the one the getup had. */
static void start_walk_sit(void)
{
    start_walk_pick();
    install(ROLL, &skill_net); install(SIT, &skill_net);
    sit_off();
    roll_off();
}

/* Both knees bent by deg from the home pose, as the fake reads them back. */
static void bend_knees(double deg)
{
    fake.pos[3] = joint_deg_to_raw(&cal[3], default_deg[3] + deg);
    fake.pos[8] = joint_deg_to_raw(&cal[8], default_deg[8] - deg);
}

static void test_undervoltage_sits_then_releases(void)
{
    start_walk_sit();
    fake.ch[1] = 1800u;
    fake.voltage_mv = 6600u;
    run_for(200);
    assert(walker.state == WALKER_WALKING && !walker.undervoltage);
    fake.voltage_mv = 6700u;
    next_step();
    fake.voltage_mv = 6600u;
    next_step();
    run_for(WALKER_UNDERVOLTAGE_CONFIRM_MS - 1u);
    assert(walker.state == WALKER_WALKING && !walker.undervoltage);
    run_for(1);
    assert(acting(SIT) && walker.voltage_sitting && walker.undervoltage && fake.disarm_calls == 0u);
    next_step();
    assert(walker.t.cmd[0] == 1.0f && walker.t.cmd[1] == 0.0f && walker.t.mouth_deg == 0.0f);

    bend_knees(55.0);
    run_for(100);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_UNDERVOLTAGE &&
           walker.undervoltage && !walker_owns_bus(&walker) && fake.disarm_calls == 1u);
    fake.joint_failures = 1000u; /* Recovery still sees VBAT with the bus disconnected. */
    fake.voltage_mv = 6600u;
    run_for(1000);
    assert(walker.undervoltage);
    fake.voltage_mv = 6700u;
    run_for(500);
    assert(!walker.undervoltage);
    run_for(500);
    assert(!walker_owns_bus(&walker) && fake.arm_calls == 1u);
    fake.joint_failures = 0u;
    home_pose();
    fake.ch[1] = 1500u;
    switch_off();
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && fake.arm_calls == 2u);
}

static void test_undervoltage_fallback(void)
{
    enum { NO_MODEL, NO_FEEDBACK, NO_SEATED_POSE };
    for (unsigned reason = NO_MODEL; reason <= NO_SEATED_POSE; ++reason) {
        start_walk_sit();
        if (reason == NO_MODEL) { install(SIT, NULL); }
        fake.voltage_mv = 6600u;
        next_step();
        run_for(WALKER_UNDERVOLTAGE_CONFIRM_MS);
        if (reason != NO_MODEL) {
            assert(acting(SIT) && walker.voltage_sitting);
            if (reason == NO_FEEDBACK) { fake.joint_failures = 1; next_step(); }
            else { run_for(2000); }
        }
        assert(!walker_owns_bus(&walker) && walker.last_stop == WALKER_STOP_UNDERVOLTAGE && fake.disarm_calls == 1u);
    }

    reset(true);
    fake.voltage_mv = 6600u;
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_UNDERVOLTAGE && fake.arm_calls == 0u);

    start_walk_sit();
    fake.voltage_mv = 6600u;
    fake.joint_failures = 1000u;
    run_for(250);
    assert(!walker_owns_bus(&walker) && walker.last_stop == WALKER_STOP_UNDERVOLTAGE && fake.disarm_calls == 1u);
}

/* The model it sits down with is found by its parameters, in any slot: the lowest one whose
 * command is hold and that needs the knees home. A hold model without the knees is not one. */
static void test_undervoltage_sit_model(void)
{
    static const walker_params_t no_knees = {.command = WALKER_COMMAND_HOLD, .flags = WALKER_ENDS_STOOD,
                                             .tilt_deg = 25u, .leg_alpha = 0.35f, .head_alpha = 0.45f};
    start_walk_sit();
    install(SIT, NULL);
    walker.model[7] = &skill_net; /* hold, but stood without the knees */
    walker_action_make(&walker.action[7], &no_knees);
    walker.model[9] = &skill_net; /* the sit's parameters in slot 9 */
    walker_action_make(&walker.action[9], &action_params[SIT]);
    fake.voltage_mv = 6600u;
    next_step();
    run_for(WALKER_UNDERVOLTAGE_CONFIRM_MS);
    assert(acting(9) && walker.voltage_sitting);
}

static void test_undervoltage_during_stand_up(void)
{
    reset(true);
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP);
    fake.voltage_mv = 6600u;
    run_for(400);
    assert(walker.state == WALKER_STANDING_UP && !walker.undervoltage);
    fake.voltage_mv = 6900u;
    run_for(40);
    fake.voltage_mv = 6600u;
    next_step();
    run_for(WALKER_STAND_UNDERVOLTAGE_CONFIRM_MS - 1u);
    assert(walker.state == WALKER_STANDING_UP && !walker.undervoltage);
    run_for(WALKER_PERIOD_MS);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_UNDERVOLTAGE);
}

/* Runs until the sit-stand model hands back, at most 10 s. */
static void run_while_sitting(void)
{
    const uint32_t limit = fake.now + 10000u;
    while (acting(SIT) && fake.now < limit) { run_for(1); }
}

/* The getup switch, seen off since the last use, a second into the walk. */
static void flip_sit(void)
{
    run_for(1100);
    sit_off();
    run_for(40);
    sit_on();
}

static void test_walk_sit(void)
{
    start_walk_sit();
    sit_on(); /* within the first second of walking: ignored until seen off again */
    run_for(1200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    sit_off();
    run_for(40);
    fake.ch[1] = 2000u; /* walking forward: the switch does nothing and must be seen off again */
    sit_on();
    run_for(100);
    fake.ch[1] = 1500u;
    run_for(100);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    sit_off();
    run_for(40);
    fake.ch[7] = 2000u; /* mouth open while walking */
    sit_on();
    const uint32_t policy = walker.t.policy_steps, writes = fake.writes;
    next_step();
    /* The switching cycle reads the model in: no policy step, no goals. */
    assert(acting(SIT) && prepare_calls == 1u && walker.t.slot[SIT].loads == 1u && walker_holds_model(&walker));
    assert(walker.t.policy_steps == policy && fake.writes == writes && walker_owns_bus(&walker));
    /* Then the sit command, zero head input, a fresh filter (legs 0.35, head 0.45), the
     * mouth closed. */
    next_step();
    assert(walker.t.policy_steps == policy + 1u && walker.t.cmd[0] == 1.0f);
    assert(walker.t.obs[48] == 1.0f && walker.t.obs[49] == 0.0f && walker.t.obs[50] == 0.0f);
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }
    for (unsigned j = 51; j < POLICY_OBS; ++j) { assert(walker.t.obs[j] == 0.0f); }
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
        const bool head = j >= 5u && j <= 8u;
        assert(walker.act_filt[j] == walker.t.action[j] * (head ? 0x1.19999ap-1f : 0x1.4cccccp-1f));
        const unsigned b = policy_index[j];
        const float deg = (float)default_deg[b] + walker.act_filt[j] * 0x1.ca5dc0p+5f;
        assert(fake.goals[b] == (uint16_t)joint_deg_to_raw(&cal[b], (double)deg));
    }
    assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, 0.0));

    /* Sitting: standing straight is no hand-back while the switch is on; the pick and roll
     * switches do nothing. */
    pick_on();
    roll_on();
    run_for(2000);
    assert(acting(SIT) && walker.t.cmd[0] == 1.0f && walker.t.slot[PICK].loads == 0u && walker.t.slot[ROLL].loads == 0u);
    pick_off();
    roll_off();
    /* Off: the stand command, but knees still bent, or tilted past 15 deg, keep the model. */
    bend_knees(30.0);
    assert(fabs(joint_raw_to_deg(&cal[3], fake.pos[3]) - default_deg[3]) > WALKER_STOOD_KNEE_DEG);
    sit_off();
    run_for(2000);
    assert(acting(SIT) && walker.t.cmd[0] == 0.0f && walker.t.obs[48] == 0.0f);
    bend_knees(-30.0);
    run_for(2000);
    assert(acting(SIT));
    bend_knees(0.0);
    set_tilt(20.0);
    run_for(2000);
    assert(acting(SIT));
    /* Stood for 1 s: walking, with a fresh filter and the sticks and mouth switch again. */
    set_tilt(0.0);
    const uint32_t at_level = walker.t.policy_steps;
    run_while_sitting();
    assert(walker.state == WALKER_WALKING && walker.t.slot[SIT].done == 1u && !walker_holds_model(&walker));
    assert(walker.t.policy_steps - at_level >= WALKER_UP_STEPS); /* the attitude filter settles first */
    next_step();
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }
    assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, MOUTH_MAX_DEG));
    fake.ch[7] = 1000u;

    /* Knees back within 12 deg the other way count as home too. */
    flip_sit();
    run_for(200);
    assert(acting(SIT) && prepare_calls == 2u);
    bend_knees(-10.0);
    const uint32_t off = walker.t.policy_steps;
    sit_off();
    run_while_sitting();
    assert(walker.state == WALKER_WALKING && walker.t.slot[SIT].done == 2u);
    assert(walker.t.policy_steps - off == WALKER_UP_STEPS); /* level and home all along: exactly 1 s */
    bend_knees(0.0);

    /* A stale frame keeps the last command; a fresh one takes over. */
    flip_sit();
    run_for(200);
    assert(acting(SIT) && walker.t.cmd[0] == 1.0f);
    fake.age = 251u;
    sit_off();
    run_for(1500);
    assert(acting(SIT) && walker.t.cmd[0] == 1.0f);
    fake.age = 10u;
    run_for(40);
    assert(walker.t.cmd[0] == 0.0f);
    run_while_sitting();
    assert(walker.state == WALKER_WALKING && walker.t.slot[SIT].done == 3u);

    /* Past 25 deg it stops, and without a getup model it waits for CH5. */
    flip_sit();
    run_for(200);
    assert(acting(SIT));
    const unsigned disarms = fake.disarm_calls;
    set_tilt(30.0);
    run_for(2000);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_TILT && fake.disarm_calls == disarms + 1u);
    assert(!walker_owns_bus(&walker) && !walker_holds_model(&walker));
    set_tilt(0.0);

    /* A refused model (no SRAM, an unreadable flash) keeps the duck walking. */
    start_walk_sit();
    prepare_ok = false;
    flip_sit();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 1u && walker.t.slot[SIT].load_failures == 1u);
    prepare_ok = true;
    sit_off();
    run_for(40);
    sit_on();
    run_for(40);
    assert(acting(SIT) && prepare_calls == 2u);
    /* CH5 limps at once. */
    const unsigned limp = fake.disarm_calls;
    switch_off();
    run_for(40);
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && fake.disarm_calls == limp + 1u && !walker_owns_bus(&walker));

    /* Picking and rolling ignore it. */
    start_walk_sit();
    run_for(1100);
    pick_on();
    run_for(40);
    assert(acting(PICK));
    sit_on();
    run_for(500);
    assert(acting(PICK) && walker.t.slot[SIT].loads == 0u);
    start_walk_sit();
    flip_roll();
    run_for(40);
    assert(acting(ROLL));
    sit_on();
    run_for(500);
    assert(acting(ROLL) && walker.t.slot[SIT].loads == 0u);

    /* On another channel: CH9 sits, SB does nothing. */
    start_walk_sit();
    fake.ch[8] = 1000u;
    assert(set_channels4(PICK_CH, 8u, ROLL_CH, 10u));
    flip_sit();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    fake.ch[8] = 2000u;
    run_for(40);
    assert(acting(SIT) && prepare_calls == 1u);

    /* Without a sit model walking ignores its switch. */
    start_walk_pick();
    flip_sit();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u && walker.t.slot[SIT].loads == 0u);
}

/* Pick, roll and getup models: the vendor's automatic getup. */
static void start_walk_auto(void)
{
    start_walk_roll();
    install(GETUP, &skill_net);
}

/* One cycle at a time while walking or picking, at most 3 s; the fall count the walker had before
 * the cycle that ended it. */
static unsigned run_until_fallen(void)
{
    const uint32_t limit = fake.now + 3000u;
    unsigned counted = 0u;
    while ((walker.state == WALKER_WALKING || acting(PICK)) && fake.now < limit) {
        counted = walker.fall_steps;
        next_step();
    }
    return counted;
}

static void test_walk_auto_getup(void)
{
    start_walk_auto();
    const unsigned disarms = fake.disarm_calls, arms = fake.arm_calls;
    /* Past the 25 deg walking limit, short of 55: it walks on. */
    set_tilt(40.0);
    run_for(1500);
    assert(walker.state == WALKER_WALKING && walker.fall_steps == 0u && fake.disarm_calls == disarms);
    /* Past 55 deg for WALKER_FALL_STEPS fresh cycles in a row: under torque the home pose, the getup
     * model read in during that cycle; the walker holds its memory from then on. */
    set_tilt(90.0);
    assert(run_until_fallen() == WALKER_FALL_STEPS - 1u);
    assert(walker.state == WALKER_FALLEN && prepare_calls == 1u && walker.t.slot[GETUP].loads == 1u);
    assert(fake.disarm_calls == disarms && fake.arm_calls == arms);
    assert(walker_owns_bus(&walker) && walker_holds_model(&walker));
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { assert(fake.goals[i] == home_goal(i, 0.0)); }
    /* The pose for WALKER_FALLEN_POSE_MS, lying, no model; then the getup model with a fresh filter,
     * a zero command and head input. */
    const uint32_t policy = walker.t.policy_steps, fell = fake.now;
    while (walker.state == WALKER_FALLEN && fake.now - fell < 2000u) {
        next_step();
        for (unsigned i = 0; i < JOINT_COUNT; ++i) { assert(fake.goals[i] == home_goal(i, 0.0)); }
    }
    assert(acting(GETUP) && walker.t.policy_steps == policy);
    assert(fake.now - fell >= WALKER_FALLEN_POSE_MS && fake.now - fell < WALKER_FALLEN_POSE_MS + 2u * WALKER_PERIOD_MS);
    next_step();
    assert(walker.action_step == 1u && walker.t.policy_steps == policy + 1u);
    for (unsigned j = 34; j < POLICY_OBS; ++j) { assert(walker.t.obs[j] == 0.0f); }
    /* An active get-up with moving joints has no fixed timeout. */
    for (unsigned i = 0; i < WALKER_LEG_JOINTS; ++i) { fake.spd[i] = 100; }
    run_for(12000u);
    assert(acting(GETUP) && walker.t.slot[GETUP].timeouts == 0u && fake.disarm_calls == disarms);
    /* Under 15 deg for 1 s: walking again with a fresh filter. */
    set_tilt(0.0);
    run_while_getting_up();
    assert(walker.state == WALKER_WALKING && walker.t.slot[GETUP].done == 1u && !walker_holds_model(&walker));
    next_step();
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }

    /* A cycle without fresh feedback restarts the count (the vendor's invalidate). */
    set_tilt(90.0);
    const uint32_t limit = fake.now + 3000u;
    while (walker.fall_steps < 5u && fake.now < limit) { next_step(); }
    assert(walker.state == WALKER_WALKING && walker.fall_steps == 5u);
    fake.joint_failures = 1u;
    next_step();
    assert(walker.state == WALKER_WALKING && walker.fall_steps == 0u);
    assert(run_until_fallen() == WALKER_FALL_STEPS - 1u && walker.state == WALKER_FALLEN);
    /* CH5 limps in the pose as anywhere. */
    switch_off();
    run_for(40);
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && fake.disarm_calls == disarms + 1u);
    assert(!walker_owns_bus(&walker) && !walker_holds_model(&walker));

    /* A getup model that cannot be made ready limps, as a fall without one. */
    start_walk_auto();
    prepare_ok = false;
    set_tilt(90.0);
    run_for(1500);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_TILT);
    assert(walker.t.slot[GETUP].load_failures == 1u && fake.disarm_calls == 1u);

    /* A fall while picking: the vendor counts it there too, past 55 deg. */
    start_walk_auto();
    run_for(1100);
    pick_on();
    run_for(40);
    assert(acting(PICK));
    set_tilt(90.0);
    assert(run_until_fallen() == WALKER_FALL_STEPS - 1u);
    assert(walker.state == WALKER_FALLEN && walker.t.slot[GETUP].loads == 1u && fake.disarm_calls == 0u);

    /* A roll still tilted at 5 s walks on, and the walking rule then gets it up. */
    start_walk_auto();
    flip_roll();
    next_step();
    assert(acting(ROLL));
    set_tilt(150.0);
    run_while_rolling();
    assert(walker.state == WALKER_WALKING && walker.t.slot[ROLL].timeouts == 1u && walker.t.slot[ROLL].done == 0u);
    assert(run_until_fallen() == WALKER_FALL_STEPS - 1u && walker.state == WALKER_FALLEN);

    /* The sit-stand model keeps its 25 deg limit, which limps: no fallen state to wait in. */
    start_walk_sit();
    install(GETUP, &skill_net);
    flip_sit();
    run_for(40);
    assert(acting(SIT));
    set_tilt(30.0);
    run_for(1000);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_TILT);

    /* Without a getup model 25 deg stops. */
    start_walk_pick();
    set_tilt(30.0);
    run_for(1500);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_TILT);
}

static void jam_getup(void)
{
    set_tilt(99.0);
    run_until_fallen();
    assert(walker.state == WALKER_FALLEN);
    run_for(WALKER_FALLEN_POSE_MS + 80u);
    assert(acting(GETUP));
    const unsigned joint = 5;
    const int32_t goal = fake.goals[joint];
    for (unsigned i = 0; i < WALKER_LEG_JOINTS; ++i) { fake.spd[i] = 100; }
    fake.pos[joint] = goal - cal[joint].lo > cal[joint].hi - goal ? cal[joint].lo : cal[joint].hi;
    fake.spd[joint] = 0;
    run_for(WALKER_STALL_CONFIRM_MS + 350u);
    assert(acting(GETUP) && walker.action_step < WALKER_GETUP_MIN_POLICY_STEPS);
    run_for(WALKER_GETUP_MIN_POLICY_STEPS * WALKER_PERIOD_MS - WALKER_STALL_CONFIRM_MS);
}

static void test_stalled_getup_retry(void)
{
    start_walk_auto();
    jam_getup();
    assert(walker.state == WALKER_STALL_RETRY && walker.last_stop == WALKER_STOP_GETUP_STALLED &&
           !walker_owns_bus(&walker) && fake.arm_calls == 1u && fake.disarm_calls == 1u);
    run_for(WALKER_STALL_RELAX_MS + 150u);
    assert(walker.state == WALKER_STALL_RETRY && fake.arm_calls == 1u);

    home_pose();
    set_tilt(0.0);
    run_for(850);
    assert(walker.state == WALKER_STANDING_UP && fake.arm_calls == 2u);
    run_for(WALKER_RAMP_MS + 100u);
    assert(walker.state == WALKER_WALKING);
    jam_getup();
    assert(walker.last_stop == WALKER_STOP_GETUP_STALLED && !walker_owns_bus(&walker) &&
           walker.state != WALKER_STALL_RETRY && fake.arm_calls == 2u && fake.disarm_calls == 2u);
}

static void test_stalled_getup_cleared_on_side(void)
{
    start_walk_auto();
    jam_getup();
    assert(walker.state == WALKER_STALL_RETRY && walker.stall_joints != 0u);
    run_for(WALKER_STALL_RELAX_MS);
    assert(fake.arm_calls == 1u);
    home_pose(); /* Blocked leg springs free; the IMU still sees a side-lying duck. */
    run_for(350);
    assert(walker.state == WALKER_FALLEN && fake.arm_calls == 2u);
    run_for(WALKER_FALLEN_POSE_MS + 50u);
    assert(acting(GETUP));
}

static void test_stalled_getup_stays_limp(void)
{
    start_walk_auto();
    jam_getup();
    assert(walker.state == WALKER_STALL_RETRY);
    run_for(WALKER_STALL_RETRY_LIMIT_MS);
    assert(walker.state == WALKER_WAIT_OFF && fake.arm_calls == 1u);

    start_walk_auto();
    jam_getup();
    assert(walker.state == WALKER_STALL_RETRY);
    walker_stop(&walker, WALKER_STOP_HOST);
    home_pose();
    set_tilt(0.0);
    run_for(WALKER_STALL_RETRY_LIMIT_MS);
    assert(walker.state == WALKER_WAIT_OFF && fake.arm_calls == 1u && walker.last_stop == WALKER_STOP_HOST);
}

static void test_getup_without_progress(void)
{
    start_walk_auto();
    /* Reproduce a model that requests the held pose: no meaningful tracking error. */
    static _Alignas(16) const int8_t zero_q[POLICY_ACTIONS * POLICY_MAX_WIDTH];
    static _Alignas(16) const uint16_t zero_fp16[POLICY_ACTIONS * POLICY_MAX_WIDTH];
    static const float zero_bias[POLICY_ACTIONS];
    policy_layer_t *out = &skill_net.layer[POLICY_LAYERS - 1u];
    out->weight = zero_fp16;
    out->weight_q = zero_q;
    out->bias = zero_bias;
    set_tilt(84.0);
    run_until_fallen();
    run_for(WALKER_FALLEN_POSE_MS + 80u);
    assert(acting(GETUP));
    run_for(WALKER_GETUP_MIN_POLICY_STEPS * WALKER_PERIOD_MS - 1000u);
    assert(acting(GETUP) && walker.stall_joints == 0u);
    fake.pos[5] += 25; /* Small progress resets the timer without a large tracking error. */
    run_for(WALKER_GETUP_NO_PROGRESS_MS - 700u);
    assert(acting(GETUP) && fake.disarm_calls == 0u);
    run_for(850);
    assert(walker.state == WALKER_STALL_RETRY && walker.stall_joints == 0u && fake.disarm_calls == 1u);
    run_until(walker.stall_released_at + WALKER_STALL_RELAX_MS - 1u);
    assert(walker.state == WALKER_STALL_RETRY && fake.arm_calls == 1u);
    run_for(WALKER_IDLE_POLL_MS + 20u);
    assert(walker.state == WALKER_FALLEN && fake.arm_calls == 2u);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { assert(fake.hold[i] == fake.pos[i]); }
    const uint32_t before_policy = walker.t.policy_steps;
    run_until(walker.recover_since_ms + WALKER_FALLEN_POSE_MS - 1u);
    assert(walker.state == WALKER_FALLEN && walker.t.policy_steps == before_policy);
    run_for(WALKER_GETUP_MIN_POLICY_STEPS * WALKER_PERIOD_MS - 600u);
    assert(acting(GETUP) && walker.action_step < WALKER_GETUP_MIN_POLICY_STEPS && fake.disarm_calls == 1u);
    run_for(850);
    assert(walker.state == WALKER_WAIT_OFF && fake.arm_calls == 2u && fake.disarm_calls == 2u);
}

/* The expressive motion: pick, roll, sit and expressive models (any model will do
 * for the switching), the expressive switch on its own channel, CH11 by default. */
static void expressive_on(void) { fake.ch[EXPRESSIVE_CH] = 2000u; }
static void expressive_off(void) { fake.ch[EXPRESSIVE_CH] = 1000u; }

static void start_walk_expressive(void)
{
    start_walk_sit();
    install(EXPRESSIVE, &skill_net);
    expressive_off();
}

/* Runs until the expressive model hands back, at most 10 s. */
static void run_while_expressive(void)
{
    const uint32_t limit = fake.now + 10000u;
    while (acting(EXPRESSIVE) && fake.now < limit) { run_for(1); }
}

/* The expressive switch, seen off since the last use, a second into the walk. */
static void flip_expressive(void)
{
    run_for(1100);
    expressive_off();
    run_for(40);
    expressive_on();
}

static void test_walk_expressive(void)
{
    start_walk_expressive();
    expressive_on(); /* within the first second of walking: ignored until seen off again */
    run_for(1200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    expressive_off();
    run_for(40);
    fake.ch[1] = 2000u; /* walking forward: the switch does nothing and must be seen off again */
    expressive_on();
    run_for(100);
    fake.ch[1] = 1500u;
    run_for(100);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    expressive_off();
    run_for(40);
    fake.ch[7] = 2000u; /* mouth open while walking */
    expressive_on();
    const uint32_t policy = walker.t.policy_steps, writes = fake.writes;
    next_step();
    /* The switching cycle reads the model in: no policy step, no goals. */
    assert(acting(EXPRESSIVE) && prepare_calls == 1u && walker.t.slot[EXPRESSIVE].loads == 1u);
    assert(walker_holds_model(&walker) && walker_owns_bus(&walker));
    assert(walker.t.policy_steps == policy && fake.writes == writes && walker.action_step == 0u);
    /* Phase 0 in the command, zero head input, a fresh filter, the mouth closed. */
    next_step();
    assert(walker.action_step == 1u && walker.t.policy_steps == policy + 1u);
    assert(walker.t.obs[48] == 1.0f && walker.t.obs[49] == 0.0f && walker.t.obs[50] == 0.0f);
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }
    for (unsigned j = 51; j < POLICY_OBS; ++j) { assert(walker.t.obs[j] == 0.0f); }
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
        const float keep = j >= 5u && j <= 8u ? 0x1.19999ap-1f : 0x1.4cccccp-1f; /* head 0.45, legs 0.35 */
        assert(walker.act_filt[j] == walker.t.action[j] * keep);
    }
    assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, 0.0));
    /* The phase turns once in EXPRESSIVE_STEPS, as the training's episode; the pick switch
     * does nothing meanwhile. */
    pick_on();
    for (unsigned k = 1; k < EXPRESSIVE_STEPS; ++k) {
        next_step();
        assert(walker.action_step == k + 1u); /* the last step hands back to walking */
        assert((k + 1u < EXPRESSIVE_STEPS ? acting(EXPRESSIVE) : walker.state == WALKER_WALKING));
        const double a = 2.0 * M_PI * (double)k / (double)EXPRESSIVE_STEPS;
        assert(fabs(walker.t.obs[48] - cos(a)) < 1e-6 && fabs(walker.t.obs[49] - sin(a)) < 1e-6 && walker.t.obs[50] == 0.0f);
    }
    run_while_expressive();
    assert(walker.state == WALKER_WALKING && walker.t.slot[EXPRESSIVE].done == 1u && walker.t.slot[PICK].loads == 0u);
    assert(!walker_holds_model(&walker));
    assert(walker.t.policy_steps - policy == EXPRESSIVE_STEPS);
    next_step();
    for (unsigned j = 34; j < 48; ++j) { assert(walker.t.obs[j] == 0.0f); }
    assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, MOUTH_MAX_DEG));
    pick_off();
    fake.ch[7] = 1000u;

    /* Tilted past the walking limit: a fall (no getup model here: limp, waiting for CH5). */
    flip_expressive();
    next_step();
    assert(acting(EXPRESSIVE) && prepare_calls == 2u);
    const unsigned disarms = fake.disarm_calls;
    set_tilt(30.0);
    run_for(2000); /* within the 3 s, once the attitude filter has followed (as test_tilt_and_feedback) */
    assert(walker.last_stop == WALKER_STOP_TILT && fake.disarm_calls == disarms + 1u && !walker_owns_bus(&walker));
    assert(walker.t.slot[EXPRESSIVE].done == 1u);
    set_tilt(0.0);

    /* A refused model keeps the duck walking; CH5 limps at once. */
    start_walk_expressive();
    prepare_ok = false;
    flip_expressive();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 1u && walker.t.slot[EXPRESSIVE].load_failures == 1u);
    prepare_ok = true;
    expressive_off();
    run_for(40);
    expressive_on();
    run_for(40);
    assert(acting(EXPRESSIVE) && prepare_calls == 2u);
    const unsigned limp = fake.disarm_calls;
    switch_off();
    run_for(40);
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && fake.disarm_calls == limp + 1u && !walker_owns_bus(&walker));

    /* Rolling ignores the expressive switch; so does sitting. */
    start_walk_expressive();
    flip_roll();
    run_for(40);
    assert(acting(ROLL));
    expressive_on();
    run_for(500);
    assert(acting(ROLL) && walker.t.slot[EXPRESSIVE].loads == 0u);
    start_walk_expressive();
    flip_sit();
    run_for(40);
    assert(acting(SIT));
    expressive_on();
    run_for(500);
    assert(acting(SIT) && walker.t.slot[EXPRESSIVE].loads == 0u);

    /* On another channel: CH12 starts it, CH11 does nothing. */
    start_walk_expressive();
    fake.ch[11] = 1000u;
    assert(set_channels4(PICK_CH, SIT_CH, ROLL_CH, 11u));
    flip_expressive();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u);
    fake.ch[11] = 2000u;
    run_for(40);
    assert(acting(EXPRESSIVE) && prepare_calls == 1u);

    /* Without an expressive model walking ignores the switch. */
    start_walk_sit();
    flip_expressive();
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == 0u && walker.t.slot[EXPRESSIVE].loads == 0u);
}

/* The switch channels: only switches, three different ones. */
static void test_switch_channels(void)
{
    for (unsigned i = 0; i < 5u; ++i) { assert(!walker_switch_channel_ok(i)); } /* the sticks and CH5 */
    assert(walker_switch_channel_ok(5u) && walker_switch_channel_ok(6u) && !walker_switch_channel_ok(7u)); /* CH8 mouth */
    for (unsigned i = 8; i < WALKER_CHANNELS; ++i) { assert(walker_switch_channel_ok(i)); }
    assert(!walker_switch_channel_ok(WALKER_CHANNELS));
    assert(channels_ok4(9u, 5u, 6u, 8u) && !channels_ok4(9u, 9u, 6u, 8u) && !channels_ok4(9u, 5u, 7u, 8u));
    /* The expressive switch: a switch too, and different from the other three. */
    assert(channels_ok4(9u, 5u, 6u, 8u) && !channels_ok4(9u, 5u, 6u, 9u) && !channels_ok4(9u, 5u, 6u, 6u) &&
           !channels_ok4(9u, 5u, 6u, 5u) && !channels_ok4(9u, 5u, 6u, 7u) && !channels_ok4(9u, 5u, 6u, 3u));

    /* The pick and roll switches swapped before walking: CH10 picks, CH7 rolls. */
    reset(true);
    assert(walker.channel[PICK] == PICK_CH && walker.channel[SIT] == SIT_CH && walker.channel[ROLL] == ROLL_CH &&
           walker.channel[EXPRESSIVE] == EXPRESSIVE_CH);
    walker.io.prepare_model = f_prepare;
    install(PICK, &skill_net); install(GETUP, &skill_net); install(ROLL, &skill_net);
    prepare_calls = 0u;
    prepare_ok = true;
    assert(!set_channels4(ROLL_CH, SIT_CH, ROLL_CH, EXPRESSIVE_CH));
    assert(!set_channels4(ROLL_CH, SIT_CH, PICK_CH, PICK_CH));
    assert(walker.channel[PICK] == PICK_CH && walker.channel[EXPRESSIVE] == EXPRESSIVE_CH); /* refused: no change */
    assert(set_channels4(ROLL_CH, SIT_CH, PICK_CH, EXPRESSIVE_CH));
    fake.ch[PICK_CH] = fake.ch[ROLL_CH] = fake.ch[SIT_CH] = 1000u;
    start_walking();
    run_for(1100);
    fake.ch[ROLL_CH] = 2000u;
    run_for(40);
    assert(acting(PICK));
    run_for(PICK_STEPS * WALKER_PERIOD_MS + 100u);
    assert(walker.state == WALKER_WALKING);
    run_for(1100);
    fake.ch[PICK_CH] = 2000u;
    run_for(40);
    assert(acting(ROLL) && walker.t.slot[ROLL].loads == 1u);
    run_while_rolling();
    assert(walker.state == WALKER_WALKING);

    /* A change disarms the switches: one already on must be seen off first. The sit switch moved to
     * CH12 while it is on: nothing until it was seen off. */
    install(SIT, &skill_net);
    run_for(1100);
    fake.ch[11] = 2000u; /* CH12 on */
    const unsigned prepared = prepare_calls;
    assert(set_channels4(ROLL_CH, 11u, PICK_CH, EXPRESSIVE_CH));
    run_for(200);
    assert(walker.state == WALKER_WALKING && prepare_calls == prepared);
    fake.ch[11] = 1000u;
    run_for(100);
    fake.ch[11] = 2000u;
    run_for(60);
    assert(acting(SIT) && prepare_calls == prepared + 1u);
}

/* The app's remote ------------------------------------------------ */

/* No radio; the app, its switch off, starts a walk. */
static void start_app_walking(void)
{
    reset(true);
    fake.has_rc = false;
    fake.has_app = true;
    fake.app_age = 10u;
    run_for(100);
    assert(walker.state == WALKER_IDLE && walker.driver == WALKER_BY_NONE);
    fake.app.on = true;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && walker.driver == WALKER_BY_APP && fake.arm_calls == 1u);
    run_for(3000);
    assert(walker.state == WALKER_WALKING);
}

/* The app drives as the radio would, its sticks by meaning; lost, or switched off, it stops. */
static void test_app_drives(void)
{
    /* Before its switch is seen off, nothing starts: the app's first frame says on. */
    reset(true);
    fake.has_rc = false;
    fake.has_app = true;
    fake.app.on = true;
    run_for(500);
    assert(walker.state == WALKER_BOOT && fake.arm_calls == 0u);

    start_app_walking();
    assert(!walker.t.rc_valid); /* STATUS keeps the radio's: none */
    fake.app.forward = 100;
    next_step();
    assert(walker.t.cmd[0] == (float)0.2 && walker.t.cmd[1] == 0.0f && walker.t.cmd[2] == 0.0f);
    fake.app.forward = -100;
    next_step();
    assert(walker.t.cmd[0] == (float)-0.18);
    fake.app.forward = 19; /* inside the radio's dead zone */
    next_step();
    assert(walker.t.cmd[0] == 0.0f);
    fake.app.forward = 0;
    fake.app.left = 100;
    next_step();
    assert(walker.t.cmd[1] == (float)0.25); /* left = +y */
    fake.app.left = 0;
    fake.app.turn = 100;
    next_step();
    assert(walker.t.cmd[2] == (float)0.8); /* anticlockwise = +z */
    fake.app.turn = 0;
    fake.app.mouth = true;
    next_step();
    assert(walker.t.mouth_deg == (float)MOUTH_MAX_DEG);
    /* Its frames late: the command zeroed and the mouth closed after 250 ms, limp after 1 s. */
    fake.app.forward = 100;
    fake.app_age = WALKER_RC_LOST_STOP_MS + 1u;
    next_step();
    assert(walker.state == WALKER_WALKING && walker.t.cmd[0] == 0.0f && walker.t.mouth_deg == 0.0f);
    fake.app_age = WALKER_RC_LOST_LIMP_MS + 1u;
    next_step();
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_APP_LOST);
    assert(walker.driver == WALKER_BY_NONE && fake.disarm_calls == 1u);
    /* Back, still on: its switch must be seen off before it starts again. */
    fake.app_age = 10u;
    fake.app.forward = 0;
    run_for(500);
    assert(walker.state == WALKER_WAIT_OFF && fake.arm_calls == 1u);
    fake.app.on = false;
    run_for(60);
    assert(walker.state == WALKER_IDLE);

    /* Switched off: limp at once; standing up, too. */
    start_app_walking();
    fake.app.on = false;
    next_step();
    assert(walker.last_stop == WALKER_STOP_APP_OFF && fake.disarm_calls == 1u);
    run_for(60);
    assert(walker.state == WALKER_IDLE);
    fake.app.on = true;
    run_for(1000);
    assert(walker.state == WALKER_STANDING_UP);
    fake.app.on = false;
    next_step();
    assert(walker.last_stop == WALKER_STOP_APP_OFF && fake.disarm_calls == 2u);
    run_for(60);
    fake.app.on = true;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP);
    fake.app_age = WALKER_RC_LOST_LIMP_MS + 1u;
    next_step();
    assert(walker.last_stop == WALKER_STOP_APP_LOST && fake.disarm_calls == 3u);

    /* Sticks off centre at the start: refused, as the radio's. */
    reset(true);
    fake.has_app = true;
    fake.app_age = 10u;
    run_for(100);
    fake.app.forward = 50;
    fake.app.on = true;
    run_for(60);
    assert(walker.last_stop == WALKER_STOP_STICKS_NOT_CENTRED && fake.arm_calls == 0u);
}

/* Whoever starts the session drives it; the other can only stop it (the radio by CH5 going down). */
static void test_two_remotes(void)
{
    /* The radio starts: the app's frames are ignored, its loss too. */
    reset(true);
    fake.has_app = true;
    fake.app_age = 10u;
    start_walking();
    assert(walker.driver == WALKER_BY_REMOTE);
    fake.app.on = true;
    fake.app.forward = 100;
    run_for(200);
    assert(walker.state == WALKER_WALKING && walker.t.cmd[0] == 0.0f);
    fake.app_age = 5000u;
    run_for(200);
    assert(walker.state == WALKER_WALKING);
    switch_off();
    next_step();
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && walker.driver == WALKER_BY_NONE);
    /* The app was on all along: it is not armed by the radio's switch-off. */
    fake.app_age = 10u;
    fake.app.forward = 0;
    run_for(500);
    assert(walker.state == WALKER_IDLE && fake.arm_calls == 1u);
    fake.app.on = false;
    run_for(60);
    fake.app.on = true;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && walker.driver == WALKER_BY_APP && fake.arm_calls == 2u);

    /* The app drives: the radio's sticks, its loss and CH5 coming up do nothing; CH5 going down stops it. */
    run_for(3000);
    assert(walker.state == WALKER_WALKING);
    fake.ch[1] = 2000u;
    run_for(100);
    assert(walker.t.cmd[0] == 0.0f && walker.t.rc_valid && walker.t.channels_us[1] == 2000u);
    fake.has_rc = false;
    run_for(1500);
    assert(walker.state == WALKER_WALKING);
    fake.has_rc = true;
    fake.ch[1] = 1500u;
    switch_on();
    run_for(200);
    assert(walker.state == WALKER_WALKING);
    switch_off();
    next_step();
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF && fake.disarm_calls == 2u);

    /* The radio's CH5 up before the app started: going down stops it, standing up too. */
    fake.app.on = false;
    switch_on();
    run_for(100);
    assert(walker.state == WALKER_IDLE);
    fake.app.on = true;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && walker.driver == WALKER_BY_APP);
    switch_off();
    next_step();
    assert(walker.last_stop == WALKER_STOP_SWITCH_OFF_STANDING_UP && fake.disarm_calls == 3u);

    /* Both switched on in the same cycle: the radio drives. */
    fake.app.on = false;
    run_for(100);
    switch_on();
    fake.app.on = true;
    run_for(60);
    assert(walker.state == WALKER_STANDING_UP && walker.driver == WALKER_BY_REMOTE);

    /* A host's DISARM stops either. */
    walker_stop(&walker, WALKER_STOP_HOST);
    assert(walker.last_stop == WALKER_STOP_HOST && walker.driver == WALKER_BY_NONE);
}

/* The app's skill switches land on the skills' channels, wherever SWITCHES put them. */
static void test_app_skills(void)
{
    reset(true);
    walker.io.prepare_model = f_prepare;
    install(PICK, &skill_net); install(SIT, &skill_net);
    prepare_ok = true;
    prepare_calls = 0u;
    assert(set_channels4(10u, 11u, 12u, 13u));
    fake.has_rc = false;
    fake.has_app = true;
    fake.app_age = 10u;
    run_for(100);
    fake.app.on = true;
    run_for(3060);
    assert(walker.state == WALKER_WALKING);
    run_for(1000);
    fake.app.action = PICK;
    next_step();
    assert(acting(PICK) && prepare_calls == 1u);
    fake.app.action = 0u;
    while (acting(PICK)) { next_step(); }
    assert(walker.state == WALKER_WALKING);
    run_for(1000);
    fake.app.action = SIT;
    next_step();
    assert(acting(SIT));
    next_step();
    assert(walker.t.cmd[0] == 1.0f);
    fake.app.action = 0u;
    next_step();
    assert(acting(SIT) && walker.t.cmd[0] == 0.0f);
}

/* the walker has no rule of its own for one action or another, only its parameters. The
 * sums behind them are the old constants to the last bit; the pick's parameters in another slot, on
 * another channel, run as the pick; a set of parameters none of the five had runs as it says; the
 * app starts an action that has no switch; the fall action is the lowest slot that has one. */
static void test_any_action(void)
{
    walker_action_t a;
    walker_action_make(&a, &action_params[PICK]);
    assert(a.turn_cos == 0x1.ffbf52e9d1086p-1 && a.turn_sin == 0x1.015122df75860p-5 && a.cos_tilt == 0.573576436351046);
    walker_action_make(&a, &action_params[EXPRESSIVE]);
    assert(a.turn_cos == 0x1.ff8d070fec51cp-1 && a.turn_sin == 0x1.570b9c687f3ebp-5 && a.cos_tilt == 0.90630778703664994);
    walker_action_make(&a, &action_params[ROLL]);
    assert(a.cos_tilt < -1.0 && a.leg_keep == 0x1.b33334p-1f && a.head_keep == 0x1.b33334p-1f);
    walker_action_make(&a, &walk_params);
    assert(a.cos_tilt == 0.90630778703664994 && a.leg_keep == 0x1.4cccccp-1f && a.head_keep == 0x1.19999ap-1f);

    /* the pick in slot 9 on CH12: the same 180 cycles, the same mouth, the same phase */
    reset(true);
    walker.io.prepare_model = f_prepare;
    prepare_ok = true;
    prepare_calls = 0u;
    walker.model[9] = &skill_net;
    walker_action_make(&walker.action[9], &action_params[PICK]);
    uint8_t c[WALKER_SLOTS];
    channels4(c, PICK_CH, SIT_CH, ROLL_CH, EXPRESSIVE_CH);
    c[9] = 11u;
    assert(set_channels4(PICK_CH, SIT_CH, ROLL_CH, EXPRESSIVE_CH) && walker_set_channels(&walker, c));
    fake.ch[11] = 1000u;
    start_walking();
    run_for(1100);
    fake.ch[11] = 2000u;
    next_step();
    assert(acting(9) && prepare_calls == 1u && walker.action_step == 0u);
    const uint32_t policy = walker.t.policy_steps;
    while (acting(9)) {
        const unsigned k = next_pick_step();
        const double phase = 2.0 * M_PI * (double)k / PICK_STEPS;
        assert(fabs(walker.t.obs[48] - cos(phase)) < 1e-6 && fabs(walker.t.obs[49] - sin(phase)) < 1e-6);
        assert(fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, k < PICK_MOUTH_STEPS ? MOUTH_MAX_DEG : 0.0));
    }
    assert(walker.state == WALKER_WALKING && walker.t.policy_steps - policy == PICK_RUN_STEPS && walker.t.slot[9].done == 1u);

    /* a new one, by the app only (no switch): 60 cycles, its phase once round in 60, the mouth open for
     * 10, its own smoothing, the sticks ignored, no tilt limit */
    reset(true);
    walker.io.prepare_model = f_prepare;
    prepare_ok = true;
    const walker_params_t mine = {.command = WALKER_COMMAND_PHASE, .steps = 60u, .phase_steps = 60u, .mouth_steps = 10u,
                                  .leg_alpha = 0.25f, .head_alpha = 0.5f};
    walker.model[14] = &skill_net;
    walker_action_make(&walker.action[14], &mine);
    fake.has_rc = false;
    fake.has_app = true;
    fake.app_age = 10u;
    run_for(100);
    fake.app.on = true;
    run_for(3060);
    assert(walker.state == WALKER_WALKING);
    run_for(1000);
    /* the sticks pushed: every action by hand waits for them centred, and that flip does not
     * count: centred later with the switch still on, nothing; off and on again, it runs */
    fake.app.forward = 100;
    fake.app.action = 14u;
    next_step();
    assert(!acting(14) && walker.state == WALKER_WALKING);
    fake.app.forward = 0;
    next_step();
    assert(!acting(14));
    fake.app.action = 0u;
    next_step();
    fake.app.action = 14u;
    next_step();
    assert(acting(14));
    fake.app.action = 0u;
    set_tilt(70.0); /* no limit while it runs */
    float before[POLICY_ACTIONS];
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) { before[j] = walker.act_filt[j]; }
    assert(next_pick_step() == 0u && walker.t.obs[48] == 1.0f);
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
        const bool head = j >= 5u && j <= 8u;
        assert(walker.act_filt[j] == before[j] * (head ? 0.5f : 0.25f) + walker.t.action[j] * (head ? 0.5f : 0.75f));
    }
    unsigned steps = 1u, open = 1u;
    while (acting(14)) {
        const unsigned k = next_pick_step();
        ++steps;
        open += fake.goals[MOUTH_INDEX] == home_goal(MOUTH_INDEX, MOUTH_MAX_DEG) ? 1u : 0u;
        const double phase = 2.0 * M_PI * (double)k / 60.0;
        assert(fabs(walker.t.obs[48] - cos(phase)) < 1e-6 && fabs(walker.t.obs[49] - sin(phase)) < 1e-6);
    }
    assert(steps == 60u && open == 10u && walker.t.slot[14].done == 1u);
    /* back to walking, still tilted: the walk model's own limit, 25 deg without a fall action */
    run_for(1500);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_TILT);

    /* the fall action: the lowest slot with one; none by hand ever starts from a switch */
    reset(true);
    install(GETUP, &skill_net);
    walker.model[7] = &skill_net;
    walker_action_make(&walker.action[7], &action_params[GETUP]);
    assert(walker_fall_slot(&walker) == GETUP);
    walker.model[GETUP] = NULL;
    assert(walker_fall_slot(&walker) == 7u);
    walker.model[7] = NULL;
    assert(walker_fall_slot(&walker) == 0u);

    /* channels: none, or each a switch's and different; never one for the walk model */
    uint8_t none[WALKER_SLOTS];
    memset(none, WALKER_NO_CHANNEL, sizeof(none));
    assert(walker_channels_ok(none));
    none[WALKER_WALK_SLOT] = 6u;
    assert(!walker_channels_ok(none));
    none[WALKER_WALK_SLOT] = WALKER_NO_CHANNEL;
    none[13] = 15u;
    none[14] = 15u;
    assert(!walker_channels_ok(none));
    none[14] = 4u; /* CH5 */
    assert(!walker_channels_ok(none));
}

/* The walk model shares the board's one buffer with the skills' models: it is made
 * ready before a stand-up and before walking on after a skill, and without it nothing starts. */
static void test_walk_model_buffer(void)
{
    /* No walk model (none in the flash, or it failed its check): the switch is refused, no torque. */
    reset(true);
    walker.io.prepare_model = f_prepare;
    walker.model[0] = NULL;
    assert(!walker_can_start(&walker));
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_NOT_READY && fake.arm_calls == 0u);
    assert(walk_prepares == 0u);

    /* There, but it cannot be read into the buffer: refused the same way. */
    reset(true);
    walker.io.prepare_model = f_prepare;
    walk_prepare_ok = false;
    assert(walker_can_start(&walker));
    run_for(100);
    switch_on();
    run_for(60);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_NOT_READY && fake.arm_calls == 0u);
    assert(walk_prepares == 1u && walker.t.slot[0].loads == 1u && walker.t.slot[0].load_failures == 1u);

    /* A stand-up makes it ready once; walking does not ask again. */
    start_walk_expressive();
    assert(walk_prepares == 1u && walker.t.slot[0].loads == 1u && walker.t.slot[0].load_failures == 0u);
    run_for(1100);
    assert(walker.state == WALKER_WALKING && walk_prepares == 1u);

    /* A skill takes the buffer; when it hands back, the walk model is made ready again first. */
    expressive_on();
    run_for(40);
    assert(acting(EXPRESSIVE) && prepare_calls == 1u && walk_prepares == 1u && walker_holds_model(&walker));
    run_while_expressive();
    assert(walker.state == WALKER_WALKING && walk_prepares == 2u && walker.t.slot[0].loads == 2u && !walker_holds_model(&walker));
    assert(walker.t.slot[EXPRESSIVE].done == 1u);
    run_for(500);
    assert(walker.state == WALKER_WALKING && walk_prepares == 2u);

    /* The pick model is read in for each use like the others: it has the buffer while it runs. */
    expressive_off();
    install(PICK, &skill_net);
    pick_off();
    run_for(1100);
    pick_on();
    run_for(40);
    assert(acting(PICK) && walker_holds_model(&walker) && walk_prepares == 2u);
    run_for(4000);
    assert(walker.state == WALKER_WALKING && walk_prepares == 3u && walker.t.slot[PICK].done == 1u);

    /* A skill's model that cannot be read in may have cost the buffer its walk model: that is
     * read back, and the duck walks on. */
    pick_off();
    run_for(1100);
    prepare_ok = false;
    pick_on();
    run_for(40);
    assert(walker.state == WALKER_WALKING && walk_prepares == 4u && walker.t.slot[PICK].load_failures == 1u);
    prepare_ok = true;

    /* The walk model cannot be read back after a skill: the session ends, limp. */
    start_walk_expressive();
    run_for(1100);
    expressive_on();
    run_for(40);
    assert(acting(EXPRESSIVE));
    walk_prepare_ok = false;
    run_while_expressive();
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_NOT_READY && fake.disarm_calls > 0u);
    assert(walker.t.slot[0].load_failures == 1u && !walker_owns_bus(&walker));

    /* Nor after a skill's model was refused: stopped as well. */
    start_walk_expressive();
    run_for(1100);
    prepare_ok = false;
    walk_prepare_ok = false;
    expressive_on();
    run_for(40);
    assert(walker.state == WALKER_WAIT_OFF && walker.last_stop == WALKER_STOP_NOT_READY);
    prepare_ok = true;
}

int main(void)
{
    test_rc_mapping();
    test_boot_requires_switch_off();
    test_radio_back_requires_switch_off();
    test_app_back_requires_switch_off();
    test_limp_observes();
    test_refusals();
    test_start_needs_imu();
    test_stand_up_ramp();
    test_hip_return();
    test_head_first();
    test_head_yaw_return();
    test_walking();
    test_speed_cap();
    test_tilt_and_feedback();
    test_host_stop_and_pacing();
    test_walk_pick();
    test_walk_roll();
    test_walk_sit();
    test_undervoltage_sits_then_releases();
    test_undervoltage_sit_model();
    test_undervoltage_fallback();
    test_undervoltage_during_stand_up();
    test_walk_auto_getup();
    test_stalled_getup_retry();
    test_stalled_getup_stays_limp();
    test_stalled_getup_cleared_on_side();
    test_getup_without_progress();
    test_walk_expressive();
    test_switch_channels();
    test_app_drives();
    test_two_remotes();
    test_app_skills();
    test_walk_model_buffer();
    test_any_action();
    puts("walker: switch, limp observing, refusal, stand-up, hip return, walking, speed cap, tilt, feedback, pacing, walk-pick, "
         "walk-roll, walk-sit, walk-auto-getup, walk-expressive, switch channel, app remote, two remotes, "
         "app skill, walk model buffer and any action tests passed");
    return 0;
}
