#ifndef DUCK_WALKER_H
#define DUCK_WALKER_H
/* Radio and host control of the gait and action policies.
 * CH5 switch up: stand up over 3 s, then the walk policy follows the sticks;
 * switch down: limp. CH2 forward/back (capped at 0.2 m/s forwards, 0.18
 * backwards), CH1 sideways, CH4 turn, CH8 mouth. Limp on: tilt > 25 deg
 * without a fall action, no remote frames for 1 s, no joint/IMU feedback for
 * 150 ms, a bus error while arming. After any stop the switch must be seen
 * down before the next start. While limp the joints and the IMU are still read
 * (never written) for STATUS. No hardware access: walker_io_t does it.
 *
 * A start needs the IMU: with no usable sample for more than WALKER_FEEDBACK_TIMEOUT_MS it is
 * refused (WALKER_STOP_FEEDBACK_LOST, no torque). The stand-up does not use the IMU, so it would
 * otherwise stand the duck up and drop it at the first walking cycle. One sample missed as the
 * switch comes on only delays the start to the next limp cycle.
 *
 * The hip pitches (joint_turns_freely, 2026-11-24) before the stand-up: inside the window, the
 * servo is marked (JOINT_MARK) if it is not yet. Outside it, on either side, only a marked servo is
 * trusted: it has kept power since, so its reading carries the true turns. Every such hip is then
 * brought back first: torque on with every joint's goal its reading (a hip's kept inside 0..4095,
 * at WALKER_RETURN_SPEED), then WALKER_RETURN_SETTLE_MS later each hip's goal WALKER_RETURN_INSIDE
 * inside the nearer window edge at WALKER_RETURN_SPEED, sent again every WALKER_RETURN_RESEND_MS: a goal sent
 * right before torque on is sometimes dropped (docs/hd-1910.md section 3). Once all are inside,
 * the 3 s ramp starts from there. When a hip pitch comes back, the neck and head pitch (30, 31) go
 * to their stand pose first, at WALKER_RETURN_SPEED, the hips meanwhile at WALKER_HEAD_FIRST_HIP_SPEED:
 * with the duck on its back the head hangs where the legs come round (2026-11-24, the legs stopped
 * against it). The hips' goals go out once the head is within WALKER_HEAD_FIRST_NEAR of its pose, or
 * after WALKER_HEAD_FIRST_MAX_MS if it cannot get there (the ground). Not coming nearer is WALKER_STOP_RETURN_FAILED; outside and not
 * marked (the servo lost power, the reading may be a turn off) is WALKER_STOP_TURN_UNKNOWN, without
 * torque, like a joint far outside its window.
 *
 * The head yaw (32, joint_never_stops, 2026-11-24) the same, marked and brought back, but it never
 * stops the duck: outside and not marked, or not coming nearer, or not in by WALKER_RETURN_MAX_MS,
 * it is held where it reads (its goal its reading, kept inside 0..4095) for the rest of the session,
 * whatever the ramp, the policies or the home pose would send (walker.frozen); the rest stand up and
 * walk. Held while the hips still come back, its goal is its reading from the next goal sent on.
 *
 * Two remotes: the radio, and the app's (DRIVE over USB or
 * Bluetooth, walker_app_t: the same switches and sticks by meaning, made into
 * channels here). Limp, either may start a session once its own switch has
 * been seen off since the last stop; the one that starts it drives it
 * (walker.driver) under the same rules, its frames lost for 1 s being
 * WALKER_STOP_RC_LOST or WALKER_STOP_APP_LOST. The other one can only stop it:
 * the app by DISARM, the radio by CH5 going from up to down. Without
 * read_app the radio alone, as before.
 *
 * The models: one kind. The external flash's slot 0 holds the walk model, slots 1 to
 * WALKER_SLOTS - 1 the actions, any action in any slot. Each model's file header says how it runs
 * (walker_params_t, docs/protocol.md MODELS): the walker has no rule of its own for one action or
 * another. The walk model's command is the sticks; it runs from the stand-up on, and every action
 * hands back to it. Its parameters give its action filter and its tilt limit.
 *
 * An action starts by hand or by a fall (walker_params_t.trigger). By hand: while walking, its
 * switch (walker.channel, the radio's; or the app's DRIVE naming its slot) counts once seen off
 * since the walk began (or since its last use), at least 1 s into the walk, with the sticks
 * centred (every action by hand, flipped with them pushed, it does not count; flip it again).
 * The model is read in during that cycle (about 75 ms, the servos
 * holding their goals) and runs from the next: a fresh action filter with its smoothing, zero head
 * input, its command (zero; its phase phi from 0 as (cos 2 pi phi, sin 2 pi phi, 0), turning once in
 * phase_steps; or hold: 1 while its switch is on, else 0, a stale frame keeping the last), the mouth
 * open for its first mouth_steps cycles, then closed. It ends after steps cycles, or, if it ends
 * when stood, once stood under 15 deg for 1 s (with both knees within WALKER_STOOD_KNEE_DEG of the
 * home pose if asked, and under hold only once its switch is off), but not before min_steps; with
 * steps 0 only so. Ending when stood, at steps cycles still tilted past 25 deg it timed out: the walk
 * resumes and the fall rule judges it, or, without a fall action, it stops
 * (WALKER_STOP_ACTION_TIMEOUT). Then the walk model is made ready again and walks on with a fresh
 * action filter. Tilt: past its tilt_deg (0: no limit) it limps; with WALKER_FALL_RULE and a fall
 * action present, the vendor's fall rule replaces that limit.
 *
 * The fall action, by a fall: the lowest slot whose model (ready to run) is one. While the walk or an
 * action with WALKER_FALL_RULE runs, tilted past 55 deg for WALKER_FALL_STEPS fresh cycles in a row
 * is a fall (a cycle without fresh feedback restarts the count, as the vendor's invalidate). The
 * duck stays under torque: the home pose at once, mouth closed (the vendor's default_pose, action
 * 0), the fall action's model read in during that cycle, for WALKER_FALLEN_POSE_MS; then that model
 * as an action. A model that cannot be made ready limps as a fall without one. CH5, remote loss and
 * feedback loss stop it as anywhere else.
 *
 * The five actions of 2026-11 (pick, forward roll, getup, sit-stand, Excited) are such models; the
 * parameters that keep their behaviour are in tools/export_model.py (ACTIONS) and docs/protocol.md.
 * What an action sounds like is not in its model: the board keeps it by slot (motion_cues.h).
 *
 * Removed: the test firmwares that held the home pose or ran one model all the
 * time; the vendor's pose and filter, the manual getup on its switch
 * (limp after a fall until switched), the ball kick in the pick slot and the
 * 0.25 m/s start kick.
 *
 * In walker.c an action is one walker_action_t, made from its model's parameters. */
#include "attitude.h"
#include "joints.h"
#include "policy.h"
#include <stdbool.h>
#include <stdint.h>

#define WALKER_PERIOD_MS 20u
#define WALKER_IDLE_POLL_MS 50u
#define WALKER_LIMP_RETRY_MS 1000u /* after a limp joint read without a reply (servos unpowered) */
#define WALKER_RAMP_MS 3000u
#define WALKER_FEEDBACK_TIMEOUT_MS 150u
#define WALKER_UNDERVOLTAGE_MV 6600u
#define WALKER_UNDERVOLTAGE_CONFIRM_MS 500u
#define WALKER_STAND_UNDERVOLTAGE_CONFIRM_MS 750u
#define WALKER_RC_LOST_STOP_MS 250u   /* zero the command, close the mouth */
#define WALKER_RC_LOST_LIMP_MS 1000u
#define WALKER_MAX_TILT_DEG 25.0
#define WALKER_OUT_OF_WINDOW 60       /* raw counts (~5 deg) beyond a goal window */
/* Bringing a hip pitch back into its window before the stand-up (see walker.c, begin_stand_up):
 * the goal this far inside the window edge, at this speed (0.732 rpm per count: 20 is about
 * 88 deg/s, so 210 deg back from the far end in under 3 s; the servo's own top is about 150); it must come at least
 * WALKER_RETURN_PROGRESS counts nearer every WALKER_RETURN_CHECK_MS and be in by
 * WALKER_RETURN_MAX_MS, or the duck limps. */
#define WALKER_RETURN_INSIDE 57         /* raw counts, 5 deg */
#define WALKER_RETURN_SETTLE_MS 300u    /* torque on, then the goal: sent together it is sometimes dropped */
#define WALKER_RETURN_RESEND_MS 250u    /* the goal again, a few times before each progress check */
#define WALKER_HEAD_FIRST_MAX_MS 3000u  /* the neck and head pitch get this long to reach the stand pose */
#define WALKER_HEAD_FIRST_NEAR 57       /* raw counts, 5 deg: near enough */
#define WALKER_HEAD_FIRST_HIP_SPEED 1u  /* about 4 deg/s: a hip past 0..4095 creeps to that edge meanwhile */
#define WALKER_RETURN_SPEED 20u
#define WALKER_RETURN_CHECK_MS 1000u
#define WALKER_RETURN_PROGRESS 23       /* raw counts, 2 deg */
#define WALKER_RETURN_MAX_MS 15000u
#define WALKER_CHANNELS 16u
#define WALKER_SWITCH_MIN_BASE_MS 1000u /* an action's switch earlier in the walk is ignored */
#define WALKER_FALLEN_POSE_MS 1000u   /* fallen: the home pose under torque, the vendor's default_pose second */
/* The fall rule: the vendor's FALL_DEG for FALL_SECONDS 0.15: its counter adds 0.02 s
 * per 50 Hz cycle and first reaches 0.15 on the 8th. */
#define WALKER_FALL_DEG 55.0
#define WALKER_FALL_STEPS 8u
#define WALKER_STALL_CONFIRM_MS 8000u
#define WALKER_GETUP_MIN_POLICY_STEPS (12000u / WALKER_PERIOD_MS)
#define WALKER_GETUP_NO_PROGRESS_MS 6000u
#define WALKER_STALL_RELAX_MS 1600u
#define WALKER_STALL_RETRY_LIMIT_MS 8000u
#define WALKER_LEG_JOINTS 10u
#define WALKER_UP_DEG 15.0            /* stood: the vendor's STAND_DEG ... */
#define WALKER_UP_STEPS 50u           /* ... held for STAND_SECONDS */
/* Stood with the knees: both within this of the home pose (the second duck, 2026-11-19: 63 deg
 * seated, under 12 deg 0.5 s after the stand command). */
#define WALKER_STOOD_KNEE_DEG 12.0
/* The external flash's slots the walker runs: slot 0 the walk model, the rest actions. */
#define WALKER_SLOTS 15u
#define WALKER_WALK_SLOT 0u
#define WALKER_NO_CHANNEL 0xffu

/* A model's parameters, as its file header carries them (docs/protocol.md MODELS). */
typedef enum {
    WALKER_COMMAND_STICKS = 0, /* the walk model: the sticks */
    WALKER_COMMAND_ZERO = 1,
    WALKER_COMMAND_PHASE = 2,  /* (cos 2 pi phi, sin 2 pi phi, 0), phi from 0, once round in phase_steps */
    WALKER_COMMAND_HOLD = 3    /* 1 while the action's switch is on, else 0 */
} walker_command_t;
typedef enum { WALKER_BY_HAND = 0, WALKER_BY_FALL = 1 } walker_trigger_t;
#define WALKER_ENDS_STOOD 0x01u  /* ends once stood for WALKER_UP_STEPS, not before min_steps */
#define WALKER_STOOD_KNEES 0x02u /* stood also needs both knees home */
#define WALKER_FALL_RULE 0x04u   /* with a fall action, the fall rule instead of tilt_deg */
#define WALKER_FLAGS 0x07u
typedef struct {
    uint8_t command, trigger, flags; /* walker_command_t, walker_trigger_t, WALKER_ENDS_STOOD ... */
    uint8_t tilt_deg;                /* limp past this; 0: no limit */
    uint16_t steps;                  /* cycles it runs; 0: until stood */
    uint16_t min_steps, phase_steps, mouth_steps;
    float leg_alpha, head_alpha;     /* action filter: filt = filt * alpha + action * (1 - alpha) */
} walker_params_t;
/* The same, as the walker uses them (walker_action_make). */
typedef struct {
    walker_params_t p;
    float leg_keep, head_keep;       /* float32(1 - alpha) */
    double cos_tilt;                 /* -gz under it is past tilt_deg; below -1 without a limit */
    double turn_cos, turn_sin;       /* WALKER_COMMAND_PHASE: the phase's turn per cycle */
} walker_action_t;

/* STATUS byte 1. Numbered without gaps; an action and the fall's home pose before the
 * fall action are each one state, STATUS byte 5 says which slot. */
typedef enum {
    WALKER_BOOT = 0,       /* waiting to see the switch down once */
    WALKER_IDLE = 1,       /* limp, switch down */
    WALKER_STANDING_UP = 2,
    WALKER_WALKING = 3,
    WALKER_WAIT_OFF = 4,   /* stopped; waiting for the switch to go down */
    WALKER_ACTING = 5,     /* an action's model (walker.slot) */
    WALKER_FALLEN = 6,     /* after a fall, the home pose under torque before the fall action */
    WALKER_STALL_RETRY = 7 /* limp while checking whether a single recovery attempt is possible */
} walker_state_t;

/* STATUS byte 2: why the last session stopped. Numbered without gaps. */
typedef enum {
    WALKER_STOP_NONE = 0,
    WALKER_STOP_SWITCH_OFF_STANDING_UP = 1,
    WALKER_STOP_SWITCH_OFF = 2,
    WALKER_STOP_RC_LOST = 3,
    WALKER_STOP_TILT = 4,
    WALKER_STOP_FEEDBACK_LOST = 5,
    WALKER_STOP_FAR_OUTSIDE_WINDOW = 6,
    WALKER_STOP_BUS_ERROR = 7,
    WALKER_STOP_HOST = 8,               /* a host's DISARM, from any endpoint */
    WALKER_STOP_STICKS_NOT_CENTRED = 9,
    WALKER_STOP_NOT_READY = 10,         /* no joint calibration, or no walk model that can run */
    WALKER_STOP_BUS_BUSY = 11,          /* a host endpoint holds the torque lease, or a BOOTLOADER is pending */
    WALKER_STOP_NOT_FINITE = 12,        /* NaN/Inf in observation or action */
    WALKER_STOP_ACTION_TIMEOUT = 13,    /* an action that ends when stood, tilted past 25 deg at its steps, without a fall action */
    WALKER_STOP_APP_LOST = 14,          /* the app drove: no DRIVE for 1 s */
    WALKER_STOP_APP_OFF = 15,           /* the app drove: its switch off (DRIVE without on) */
    WALKER_STOP_TURN_UNKNOWN = 16,      /* a hip pitch outside its window, and its servo lost power since it was marked */
    WALKER_STOP_RETURN_FAILED = 17,     /* a hip pitch not brought back into its window in time */
    WALKER_STOP_UNDERVOLTAGE = 18,
    WALKER_STOP_GETUP_STALLED = 19
} walker_stop_t;

/* Who drives the session: the one that started it. */
typedef enum {
    WALKER_BY_NONE = 0,   /* limp */
    WALKER_BY_REMOTE = 1, /* the radio */
    WALKER_BY_APP = 2     /* DRIVE, over USB or Bluetooth */
} walker_driver_t;

/* The app's remote (DRIVE): the radio's switches and sticks by meaning. */
#define WALKER_APP_STICK_MAX 100
typedef struct {
    bool on;                   /* CH5 */
    bool mouth;                /* CH8 */
    uint8_t action;            /* the slot whose action's switch is on; 0: none */
    /* -WALKER_APP_STICK_MAX..WALKER_APP_STICK_MAX, a stick's full travel: forwards (CH2 up), to the
     * left (CH1 left) and anticlockwise (CH4 left). The radio's dead zone applies. */
    int8_t forward, left, turn;
} walker_app_t;

typedef struct {
    void *user;
    /* Newest channels in microseconds and their age; false before the first frame. */
    bool (*read_rc)(void *user, uint16_t channels_us[WALKER_CHANNELS], uint32_t *age_ms);
    /* Optional: the app's newest DRIVE and its age; false before the first. NULL: the radio alone. */
    bool (*read_app)(void *user, walker_app_t *app, uint32_t *age_ms);
    /* Present position and speed of all 15 joints (decoded sign-magnitude). */
    bool (*read_joints)(void *user, int32_t position[JOINT_COUNT], int32_t speed[JOINT_COUNT]);
    /* Optional AIO45 VBAT sample, independently of the servo bus. */
    bool (*read_board_voltage)(void *user, uint16_t *mv);
    /* Newest IMU sample; false unless ready, valid and fresh. */
    bool (*read_imu)(void *user, int16_t accel[3], int16_t gyro[3]);
    /* Run gains, goal = hold at speed (NULL or 0: no limit), then torque on. */
    bool (*arm)(void *user, const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT]);
    /* One servo's register (the power mark of the hip pitches and the head yaw, JOINT_MARK_ADDRESS);
     * false without a good reply. NULL: no mark can be read, so such a joint outside its window is
     * never trusted. */
    bool (*read_register)(void *user, uint8_t id, uint8_t address, uint8_t *value);
    bool (*write_register)(void *user, uint8_t id, uint8_t address, uint8_t value);
    bool (*write_goals)(void *user, const uint16_t goals[JOINT_COUNT]);
    /* The same with each joint's speed (address 46; 0 no limit): bringing the hip pitches back. */
    bool (*write_goals_speed)(void *user, const uint16_t goals[JOINT_COUNT], const uint16_t speed[JOINT_COUNT]);
    void (*disarm)(void *user);
    /* False while a USB host has armed the bridge and owns the bus. */
    bool (*bus_free)(void *user);
    /* Clock for pacing after a step's own I/O time. */
    uint32_t (*millis)(void *user);
    /* Optional cycle counter around the policy; NULL skips timing. */
    uint32_t (*cycles)(void *user);
    /* Optional, for walker.model: make the model runnable and return it. The board has one buffer
     * in SRAM for all of them: it keeps the walk model there and reads an action's model
     * over it for the action (about 75 ms), then the walk model back before walking on. NULL
     * refuses this use. A NULL callback runs the model in place (the tests). */
    const policy_model_t *(*prepare_model)(void *user, const policy_model_t *stored);
} walker_io_t;

/* One slot's counters, walker.t.slot. The walk model's loads are the times it was made ready for a
 * stand-up or to walk on after an action; its done and timeouts stay 0. */
typedef struct {
    uint32_t loads, load_failures, load_cycles; /* prepare_model calls, the runs refused for no model, the last call's duration */
    uint32_t done;     /* runs that handed back to walking */
    uint32_t timeouts; /* runs that ended tilted at their steps (WALKER_ENDS_STOOD) */
} walker_slot_stats_t;

/* Last cycle, for USB status and logs. */
typedef struct {
    uint32_t steps, policy_steps, lost_replies, write_errors;
    uint32_t policy_cycles, policy_cycles_max;
    walker_slot_stats_t slot[WALKER_SLOTS];
    bool rc_valid, imu_valid; /* rc_*, channels_us: the radio's, whoever drives */
    uint32_t rc_age_ms;
    uint16_t channels_us[WALKER_CHANNELS];
    float cmd[3];
    float mouth_deg;
    float grav[3], gyro_rad[3];
    int32_t position[JOINT_COUNT], speed[JOINT_COUNT];
    int16_t accel[3], gyro[3];
    float obs[POLICY_OBS], action[POLICY_ACTIONS];
    uint16_t goals[JOINT_COUNT];
} walker_telemetry_t;

typedef struct {
    walker_io_t io;
    /* Each slot's model that can run, and its parameters; the board sets them when a slot
     * changes, only limp. model[WALKER_WALK_SLOT] NULL: no walk model, every start is refused
     * (WALKER_STOP_NOT_READY). An action's NULL: walking ignores its switch; without a fall action
     * a fall past the walking limit stops. */
    const policy_model_t *model[WALKER_SLOTS];
    walker_action_t action[WALKER_SLOTS];
    /* each action's switch channel index, WALKER_NO_CHANNEL without (none after walker_init): its
     * model's, by actions.h */
    uint8_t channel[WALKER_SLOTS];
    joint_cal_t cal[JOINT_COUNT];
    bool ready;
    bool servo_io_failed; /* Servo I/O failure, cleared by a successful joint read while limp. */
    bool undervoltage, voltage_sitting, low_voltage_pending;
    uint8_t voltage_samples;
    uint16_t board_voltage_mv;
    uint32_t voltage_sit_at, low_voltage_since;
    walker_state_t state;
    walker_stop_t last_stop;
    walker_driver_t driver;  /* from the stand-up until the stop */
    bool remote_off, app_off; /* each remote's switch seen off, fresh, since boot or the last stop */
    bool remote_was_on;       /* an app's session: the radio's CH5 at its last fresh frame */
    uint32_t next_ms;
    /* standing up from limp: first, if needed, the hip pitches back into their windows */
    bool returning;
    uint32_t return_start_ms, return_check_ms;
    int32_t return_left[JOINT_COUNT]; /* counts outside the window at the last check, 0 if not returning */
    uint16_t return_goal[JOINT_COUNT], return_speed[JOINT_COUNT]; /* what is sent after settling */
    bool return_sent;                 /* the return goals went out (WALKER_RETURN_SETTLE_MS after torque on) */
    uint32_t return_sent_ms;          /* when they last went out */
    bool head_first, head_sent;       /* the neck and head pitch go to the stand pose first; their goals went out */
    uint16_t first_goal[JOINT_COUNT], first_speed[JOINT_COUNT]; /* what is sent while the head goes */
    bool frozen[JOINT_COUNT];         /* held at frozen_goal this session (joint_never_stops) */
    uint16_t frozen_goal[JOINT_COUNT];
    uint32_t ramp_start_ms, ramp_ms;
    int32_t ramp_from[JOINT_COUNT], ramp_to[JOINT_COUNT];
    unsigned ramp_misses;
    /* walking */
    uint32_t walk_scheduled_ms, last_ok_ms;
    attitude_t att;
    /* limp: joints and IMU read for STATUS only, with their own attitude filter */
    attitude_t limp_att;
    uint32_t limp_retry_ms;
    bool limp_unanswered;
    uint8_t limp_imu_misses; /* limp cycles in a row without a usable IMU sample, up to UINT8_MAX */
    float prev_action[POLICY_ACTIONS], act_filt[POLICY_ACTIONS];
    /* the actions, from a walk */
    uint32_t base_since_ms;   /* when the current walk began */
    bool armed[WALKER_SLOTS]; /* the action's switch was seen off since then or since its last use (while
                               * it runs with WALKER_COMMAND_HOLD, its command's) */
    uint8_t app_action;       /* an app's session: the slot its latest DRIVE names (walker_app_t.action) */
    uint8_t slot;             /* the running action (WALKER_ACTING), or the fall action (WALKER_FALLEN) */
    const policy_model_t *active; /* its runnable model */
    unsigned action_step;      /* cycles it has run */
    unsigned up_steps;        /* WALKER_ENDS_STOOD: cycles in a row stood */
    double phase_cos, phase_sin; /* WALKER_COMMAND_PHASE: the phase in the command */
    /* the fall rule: fresh cycles in a row past the fall tilt; when the home pose began */
    unsigned fall_steps;
    uint32_t recover_since_ms;
    bool stall_retry_used, getup_still;
    uint16_t stall_joints;
    uint32_t stall_since_ms, stall_released_at, getup_still_since_ms;
    unsigned stall_clear_steps;
    int32_t stall_position[WALKER_LEG_JOINTS];
    float getup_still_grav[3];
    walker_telemetry_t t;
} walker_t;

/* No models yet, no switches. ready=false (failed calibration) refuses every start. */
void walker_init(walker_t *walker, const walker_io_t *io, bool ready);
/* A model's parameters in the walker's form. The file header's checks (model_header_parse) make
 * them sound; this only computes. */
void walker_action_make(walker_action_t *action, const walker_params_t *params);
/* A switch may start a session: the joint calibration loaded and a walk model there. */
bool walker_can_start(const walker_t *walker);
/* The radio is there now: its channels came within WALKER_RC_LOST_LIMP_MS at the last read, the rule the
 * walker stops by (stop 3). STATUS's flags and the radio's link notice go by it, whoever drives. */
bool walker_rc_connected(const walker_t *walker);
/* Runs one step if now_ms has reached walker->next_ms; returns the next due time. */
uint32_t walker_service(walker_t *walker, uint32_t now_ms);
/* Ends a stand-up or walk at once (USB DISARM); no effect while limp. */
void walker_stop(walker_t *walker, walker_stop_t reason);
/* True from the stand-up until the stop: the walker alone drives the bus. */
bool walker_owns_bus(const walker_t *walker);
/* True from preparing an action's model until its run ends (for the fall action, from the home
 * pose on): the memory prepare_model gave stays the walker's. */
bool walker_holds_model(const walker_t *walker);

/* Remote helpers, exposed for tests. CRSF 11-bit value to microseconds,
 * round((raw - 992) * 5 / 8 + 1500) with Python's round-half-even. */
uint16_t walker_crsf_to_us(uint16_t raw);
bool walker_switch_on(const uint16_t channels_us[WALKER_CHANNELS]);
void walker_twist(const uint16_t channels_us[WALKER_CHANNELS], float cmd[3]);
float walker_mouth_deg(const uint16_t channels_us[WALKER_CHANNELS]);
/* A switch channel, CH n as n - 1, is up. */
bool walker_channel_on(const uint16_t channels_us[WALKER_CHANNELS], unsigned index);
/* A channel an action's switch may use: not a stick (CH1-CH4), CH5 or CH8. */
bool walker_switch_channel_ok(unsigned index);
/* Channel indexes by slot (WALKER_NO_CHANNEL: no switch; the walk slot has none): each a switch
 * channel, and those given differ. */
bool walker_channels_ok(const uint8_t channel[WALKER_SLOTS]);
/* The switches on these channels: false, and no change, unless walker_channels_ok. Each switch
 * must then be seen off before it counts. */
bool walker_set_channels(walker_t *walker, const uint8_t channel[WALKER_SLOTS]);
/* The fall action's slot: the lowest whose model can run and is one; 0 without. */
unsigned walker_fall_slot(const walker_t *walker);

#endif
