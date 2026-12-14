#include "walker.h"
#include <stddef.h>

/* numpy 的 float32 deg2rad/rad2deg 系数。动作平滑 filt = filt * alpha + action * keep 和厂家的运行时
 * 一样用 float32：alpha 是模型文件头里的，keep 是 float32(1 - alpha)。 */
#define DEG2RAD_F 0x1.1df46ap-6f
#define RAD2DEG_F 0x1.ca5dc0p+5f
#define HEAD_FIRST 5u /* 推理的顺序：左腿 0..4，头 5..8，右腿 9..13 */
#define HEAD_LAST 8u

/* 遥控器（Mode 2）：CH1 右摇杆左右，CH2 右摇杆上下，CH4 左摇杆左右，CH5 启停开关，
 * CH8 嘴开关。duck.py rc --all-axes 的默认值。 */
#define CH_SIDEWAYS 0u
#define CH_FORWARD 1u
#define CH_TURN 3u
#define CH_START 4u
#define CH_MOUTH 7u
#define RC_DEADZONE 0.2   /* 右摇杆静止时最多偏离中位约 60 us */
#define RC_SWITCH_UP 1700u
#define MIN_VX 0.2        /* m/s，刚出死区时（约 0.17 以下推理出来只是站着） */
#define VX_FWD 0.2        /* m/s，向前最快，以及…… */
#define VX_BACK 0.18      /* ……向后最快：厂家现在的运行时的限值（b401d85..dd164fb） */
#define MIN_VY 0.15
#define MAX_VY 0.25
#define MIN_WZ 0.6        /* 与步态策略的原地转向指令范围一致 */
#define MAX_WZ 0.8
#define COS_MAX_TILT 0.90630778703664994 /* cos(WALKER_MAX_TILT_DEG)：倾斜 > 25 deg <=> -gz < 这个值 */
#define VOLTAGE_RECOVER_SAMPLES 10u
#define VOLTAGE_SIT_LIMIT_MS 2000u
#define VOLTAGE_SIT_KNEE_DEG 40.0
#define VOLTAGE_SIT_SETTLE_STEPS 5u
#define STALL_ERROR_COUNTS 200
#define STALL_CLEAR_COUNTS 80
#define STALL_JOINT_DPS 10.0
#define STALL_GYRO_SQUARED 0.01f  /* about 5.7 deg/s */
#define STALL_CLEAR_STEPS 4u
#define GETUP_RETRY_MIN_UP (-0.5f) /* Tilt no farther than 120 degrees for a passive restart. */
#define GETUP_PROGRESS_COUNTS 14 /* about 1.2 deg */
#define GETUP_PROGRESS_GRAV_DOT 0.997564f /* cos(4 deg) */
#define COS_FALL_TILT 0.573576436351046   /* cos(WALKER_FALL_DEG)，摔倒规则的倾斜 */
#define COS_UP 0.96592582628906831        /* cos(WALKER_UP_DEG)：倾斜 < 15 deg <=> -gz > 这个值 */
#define TAU 6.283185307179586476925286766559
/* 总线顺序里的膝（src/control/joints.c 的 joint_ids：每条腿是髋偏航、髋横滚、髋俯仰、膝、踝）。 */
#define LEFT_KNEE 3u
#define RIGHT_KNEE 8u
#define NO_TILT_LIMIT -2.0                /* 不限倾斜：没有哪个 -gz 比它小 */

/* 动作的参数 ---------------------------------------------------------------- */

/* 用级数算一个小角的 cos 和 sin：固件里没有 libm。先把高次项从小到大加起来，最后加首项：
 * 角度小于 1 rad 时 12 项就准到 double 的最后一位（2 pi / 200、2 pi / 150 和 cos 25 deg、
 * cos 55 deg 都和正确舍入的值相同，tests/test_walker.c 核对）。 */
static void turn(double a, double *c, double *s)
{
    double term_c = 1.0, term_s = a, tc[12], ts[12];
    for (unsigned k = 1; k <= 12u; ++k) {
        term_c *= -a * a / (double)((2u * k - 1u) * (2u * k));
        term_s *= -a * a / (double)((2u * k) * (2u * k + 1u));
        tc[k - 1u] = term_c;
        ts[k - 1u] = term_s;
    }
    double sum_c = 0.0, sum_s = 0.0;
    for (unsigned k = 12u; k-- > 0u;) {
        sum_c += tc[k];
        sum_s += ts[k];
    }
    *c = 1.0 + sum_c;
    *s = a + sum_s;
}

void walker_action_make(walker_action_t *a, const walker_params_t *p)
{
    *a = (walker_action_t){.p = *p};
    a->leg_keep = (float)(1.0 - (double)p->leg_alpha);
    a->head_keep = (float)(1.0 - (double)p->head_alpha);
    a->cos_tilt = NO_TILT_LIMIT;
    double unused;
    if (p->tilt_deg != 0u) { turn((double)p->tilt_deg * TAU / 360.0, &a->cos_tilt, &unused); }
    a->turn_cos = 1.0;
    if (p->command == WALKER_COMMAND_PHASE && p->phase_steps != 0u) {
        turn(TAU / (double)p->phase_steps, &a->turn_cos, &a->turn_sin);
    }
}

/* 遥控器 ------------------------------------------------------------------- */

uint16_t walker_crsf_to_us(uint16_t raw)
{
    const int32_t n = ((int32_t)raw - 992) * 5;
    const int32_t q = n >= 0 ? n / 8 : -((-n + 7) / 8); /* floor(n / 8) */
    const int32_t r = n - 8 * q;                        /* 0..7 个八分之一 */
    return (uint16_t)(1500 + q + (r > 4 || (r == 4 && (q & 1)) ? 1 : 0));
}

bool walker_switch_on(const uint16_t channels_us[WALKER_CHANNELS])
{
    return channels_us[CH_START] > RC_SWITCH_UP;
}

float walker_mouth_deg(const uint16_t channels_us[WALKER_CHANNELS])
{
    return channels_us[CH_MOUTH] > RC_SWITCH_UP ? (float)MOUTH_MAX_DEG : 0.0f;
}

bool walker_channel_on(const uint16_t channels_us[WALKER_CHANNELS], unsigned index)
{
    return index < WALKER_CHANNELS && channels_us[index] > RC_SWITCH_UP;
}

bool walker_switch_channel_ok(unsigned index)
{
    return index < WALKER_CHANNELS && index > CH_TURN && index != CH_START && index != CH_MOUTH;
}

bool walker_channels_ok(const uint8_t channel[WALKER_SLOTS])
{
    if (channel[WALKER_WALK_SLOT] != WALKER_NO_CHANNEL) { return false; }
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
        if (channel[s] == WALKER_NO_CHANNEL) { continue; }
        if (!walker_switch_channel_ok(channel[s])) { return false; }
        for (unsigned t = 1u; t < s; ++t) {
            if (channel[t] == channel[s]) { return false; }
        }
    }
    return true;
}

/* 每个动作的开关都要再见到关一次才算数。 */
static void reset_switches(walker_t *w)
{
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) { w->armed[s] = false; }
}

bool walker_set_channels(walker_t *w, const uint8_t channel[WALKER_SLOTS])
{
    if (!walker_channels_ok(channel)) { return false; }
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) { w->channel[s] = channel[s]; }
    reset_switches(w);
    return true;
}

/* 这个动作的开关开着：网页控制的这次上力里是它的 DRIVE 点了这个位置，否则是遥控器上这个动作
 * 的通道（没设通道就从不开）。 */
static bool action_on(const walker_t *w, const uint16_t ch[WALKER_CHANNELS], unsigned s)
{
    if (w->driver == WALKER_BY_APP) { return w->app_action == s; }
    return w->channel[s] != WALKER_NO_CHANNEL && walker_channel_on(ch, w->channel[s]);
}

/* 摇杆换成指令：死区里是 0，否则顺着摇杆的方向取 lo..hi。 */
static double axis(uint16_t us, double lo, double hi)
{
    double s = ((double)us - 1500.0) / 500.0;
    s = s < -1.0 ? -1.0 : s > 1.0 ? 1.0 : s;
    const double mag = s < 0.0 ? -s : s;
    if (mag < RC_DEADZONE) { return 0.0; }
    const double v = lo + (hi - lo) * (mag - RC_DEADZONE) / (1 - RC_DEADZONE);
    return s < 0.0 ? -v : v;
}

void walker_twist(const uint16_t channels_us[WALKER_CHANNELS], float cmd[3])
{
    /* 最快的指令向前是 VX_FWD，向后是 VX_BACK；死区边上给 MIN_VX，上限比它低时给上限。 */
    const double vx_hi = channels_us[CH_FORWARD] >= 1500u ? VX_FWD : VX_BACK;
    cmd[0] = (float)axis(channels_us[CH_FORWARD], vx_hi < MIN_VX ? vx_hi : MIN_VX, vx_hi); /* 摇杆向上 = 向前 */
    cmd[1] = (float)-axis(channels_us[CH_SIDEWAYS], MIN_VY, MAX_VY);  /* 摇杆向右 = -y */
    cmd[2] = (float)-axis(channels_us[CH_TURN], MIN_WZ, MAX_WZ);      /* 摇杆向右 = 顺时针 */
}

static bool any3(const float v[3]) { return v[0] != 0.0f || v[1] != 0.0f || v[2] != 0.0f; }
static bool finite(float v) { return v - v == 0.0f; }
static bool due(uint32_t now, uint32_t at) { return (int32_t)(now - at) >= 0; }

static bool sticks_centred(const uint16_t ch[WALKER_CHANNELS])
{
    float cmd[3];
    walker_twist(ch, cmd);
    return !any3(cmd);
}

/* 一次上力 ----------------------------------------------------------------- */

void walker_init(walker_t *walker, const walker_io_t *io, bool ready)
{
    *walker = (walker_t){0};
    walker->board_voltage_mv = UINT16_MAX;
    walker->io = *io;
    walker->ready = joints_load(walker->cal) && ready;
    walker->state = WALKER_BOOT;
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) { walker->channel[s] = WALKER_NO_CHANNEL; }
}

bool walker_owns_bus(const walker_t *walker)
{
    return walker->state == WALKER_STANDING_UP || walker->state == WALKER_WALKING ||
           walker->state == WALKER_FALLEN || walker->state == WALKER_ACTING;
}

/* 动作从开始到结束，板上唯一的模型缓冲区归它的模型用，摔倒后的动作从摔倒时起；
 * 别的时候缓冲区是走路模型的。 */
bool walker_holds_model(const walker_t *walker)
{
    return walker->state == WALKER_ACTING || walker->state == WALKER_FALLEN;
}

bool walker_can_start(const walker_t *walker)
{
    return walker->ready && walker->model[WALKER_WALK_SLOT] != NULL;
}

bool walker_rc_connected(const walker_t *walker)
{
    return walker->t.rc_valid && walker->t.rc_age_ms <= WALKER_RC_LOST_LIMP_MS;
}

unsigned walker_fall_slot(const walker_t *walker)
{
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
        if (walker->model[s] != NULL && walker->action[s].p.trigger == WALKER_BY_FALL) { return s; }
    }
    return 0u;
}

/* 遥控器最新的通道，不管谁在控制都留给 STATUS。 */
static bool read_rc(walker_t *w, uint16_t ch[WALKER_CHANNELS], uint32_t *age)
{
    w->t.rc_valid = w->io.read_rc(w->io.user, ch, age);
    if (w->t.rc_valid) {
        w->t.rc_age_ms = *age;
        for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { w->t.channels_us[i] = ch[i]; }
    }
    return w->t.rc_valid;
}

/* 网页的一个摇杆，-WALKER_APP_STICK_MAX..WALKER_APP_STICK_MAX，换成遥控器的 1000..2000 us。 */
static uint16_t app_stick_us(int v)
{
    v = v < -WALKER_APP_STICK_MAX ? -WALKER_APP_STICK_MAX : v > WALKER_APP_STICK_MAX ? WALKER_APP_STICK_MAX : v;
    return (uint16_t)(1500 + v * 500 / WALKER_APP_STICK_MAX);
}

/* 网页最新的 DRIVE 换成遥控器的通道：它的开关放在 CH5、CH8 上，别的通道关；它的
 * 摇杆放在 CH2、CH1、CH4 上，别的通道回中。它点的动作的位置记在 w->app_action。 */
static bool read_app(walker_t *w, uint16_t ch[WALKER_CHANNELS], uint32_t *age)
{
    walker_app_t app;
    if (w->io.read_app == NULL || !w->io.read_app(w->io.user, &app, age)) { return false; }
    for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { ch[i] = i <= CH_TURN ? 1500u : 1000u; }
    ch[CH_START] = app.on ? 2000u : 1000u;
    ch[CH_MOUTH] = app.mouth ? 2000u : 1000u;
    w->app_action = app.action;
    ch[CH_FORWARD] = app_stick_us(app.forward);   /* 摇杆向上 = 向前 */
    ch[CH_SIDEWAYS] = app_stick_us(-app.left);    /* 摇杆向右 = -y */
    ch[CH_TURN] = app_stick_us(-app.turn);        /* 摇杆向右 = 顺时针 */
    return true;
}

/* 有摔倒后的动作时，走路和带 WALKER_FALL_RULE 的动作里摔倒了会自己起来。 */
static bool auto_getup(const walker_t *w)
{
    return walker_fall_slot(w) != 0u;
}

/* 松力，然后等开关拨下来：每次停下都这样，起身管不了的摔倒也是。 */
static void end_session(walker_t *w, walker_stop_t why, uint32_t now)
{
    if (w->board_voltage_mv <= WALKER_UNDERVOLTAGE_MV &&
        (why == WALKER_STOP_BUS_ERROR || (why == WALKER_STOP_FEEDBACK_LOST && w->servo_io_failed))) {
        w->undervoltage = true;
    }
    w->io.disarm(w->io.user);
    w->last_stop = w->undervoltage ? WALKER_STOP_UNDERVOLTAGE : why;
    if (why == WALKER_STOP_BUS_ERROR) { w->servo_io_failed = true; }
    w->voltage_sitting = false;
    w->low_voltage_pending = false;
    w->voltage_samples = 0;
    w->stall_joints = 0;
    w->getup_still = false;
    w->state = WALKER_WAIT_OFF;
    w->driver = WALKER_BY_NONE;
    w->remote_off = w->app_off = false; /* 两个遥控器的开关 */
    w->next_ms = now;
}

/* 还没上力就拒绝这次启动。 */
static void refuse(walker_t *w, walker_stop_t why, uint32_t now)
{
    w->last_stop = why;
    w->stall_joints = 0;
    w->state = WALKER_WAIT_OFF;
    w->driver = WALKER_BY_NONE;
    w->remote_off = w->app_off = false;
    w->next_ms = now;
}

/* 下一拍排在上一拍原定时间的一个周期之后；上一拍超时了就马上跑，但不连着跑几拍去追。 */
static void schedule(walker_t *w)
{
    w->walk_scheduled_ms += WALKER_PERIOD_MS;
    const uint32_t end = w->io.millis(w->io.user);
    if (due(end, w->walk_scheduled_ms)) { w->walk_scheduled_ms = end; }
    w->next_ms = w->walk_scheduled_ms;
}

/* The 7.0 V bench supply held near 7.07 V at AIO45 VBAT, but taking the lowest servo
 * register 62 reading caused nuisance trips during stand-up. Use the board ADC so the
 * cutoff can still see a supply drop when the servo bus stops responding. Servo register
 * voltages are available for limp diagnostics. Before changing the source, threshold or
 * timing, verify a loaded 7.0 V stand-up and walk, a sustained drop through 6.6 V, bus
 * loss with healthy VBAT, recovery above 6.6 V, and the 50 Hz control cycle on hardware. */
static void sample_board_voltage(walker_t *w, uint32_t now)
{
    uint16_t voltage;
    const bool fresh = w->io.read_board_voltage != NULL && w->io.read_board_voltage(w->io.user, &voltage);
    w->board_voltage_mv = fresh ? voltage : UINT16_MAX;
    const bool active = walker_owns_bus(w);
    if (active && !w->undervoltage) {
        const uint32_t delay = w->state == WALKER_STANDING_UP ? WALKER_STAND_UNDERVOLTAGE_CONFIRM_MS : WALKER_UNDERVOLTAGE_CONFIRM_MS;
        if (w->board_voltage_mv > WALKER_UNDERVOLTAGE_MV) {
            w->low_voltage_pending = false;
        } else if (!w->low_voltage_pending) {
            w->low_voltage_pending = true;
            w->low_voltage_since = now;
        } else if (now - w->low_voltage_since >= delay) {
            w->undervoltage = true;
        }
    } else if (!active && w->undervoltage) {
        w->voltage_samples = fresh && voltage > WALKER_UNDERVOLTAGE_MV ? w->voltage_samples + 1u : 0u;
        if (w->voltage_samples >= VOLTAGE_RECOVER_SAMPLES) {
            w->undervoltage = false;
            w->voltage_samples = 0u;
        }
    }
}

static bool read_joints(walker_t *w)
{
    w->servo_io_failed = !w->io.read_joints(w->io.user, w->t.position, w->t.speed);
    return !w->servo_io_failed;
}

/* 舵机接受的目标：它的读数，限制在 0..4095 以内。 */
static uint16_t servo_goal(int32_t r)
{
    return (uint16_t)(r < 0 ? 0 : r > 4095 ? 4095 : r);
}

/* 每次写目标：定住的关节（walker.frozen）不管算出来是什么，都发它定住的目标。 */
static bool send_goals(walker_t *w)
{
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if (w->frozen[i]) { w->t.goals[i] = w->frozen_goal[i]; }
    }
    w->servo_io_failed = !w->io.write_goals(w->io.user, w->t.goals);
    return !w->servo_io_failed;
}

static void begin_walk(walker_t *w, uint32_t now);
static void walk_cycle(walker_t *w, uint32_t now);
static bool driver_on(walker_t *w, uint32_t now, uint16_t ch[WALKER_CHANNELS], uint32_t *age, bool standing_up);
static void run_action(walker_t *w, unsigned s);
static void begin_voltage_sit(walker_t *w, uint32_t now, double up);

static void ramp_cycle(walker_t *w, uint32_t now)
{
    /* 按原始计数用 smoothstep 从量到的姿势过渡到站姿。 */
    double s = (double)(now - w->ramp_start_ms) / (double)w->ramp_ms;
    s = s < 1.0 ? s : 1.0;
    s = s * s * (3 - 2 * s);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const double sent = w->ramp_from[i] + (w->ramp_to[i] - w->ramp_from[i]) * s;
        w->t.goals[i] = (uint16_t)joint_clamp(&w->cal[i], (int32_t)sent);
    }
    /* 这里丢一帧没关系；下一拍会再发。 */
    if (send_goals(w) && read_joints(w)) {
        w->ramp_misses = 0;
    } else if (++w->ramp_misses * WALKER_PERIOD_MS > WALKER_FEEDBACK_TIMEOUT_MS) {
        end_session(w, WALKER_STOP_FEEDBACK_LOST, now);
        return;
    }
    if (s >= 1.0) {
        begin_walk(w, now);
        return;
    }
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    if (!driver_on(w, now, ch, &age, true)) { return; }
    schedule(w);
}

/* 3 s 的过渡：从关节现在的位置（限制到各自的窗口里）到站姿；定住的关节停在现在读到的位置。 */
static void start_ramp(walker_t *w, uint32_t now)
{
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        w->ramp_from[i] = joint_clamp(&w->cal[i], w->t.position[i]);
        w->ramp_to[i] = joint_deg_to_raw(&w->cal[i], default_deg[i]);
        if (w->frozen[i]) { w->frozen_goal[i] = servo_goal(w->t.position[i]); }
    }
    w->returning = false;
    w->ramp_ms = WALKER_RAMP_MS;
    w->ramp_start_ms = w->walk_scheduled_ms = now;
    w->ramp_misses = 0;
    ramp_cycle(w, now);
}

/* 超出窗口多少个计数，在窗口里是 0。 */
static int32_t outside(const joint_cal_t *c, int32_t r)
{
    return r < c->lo ? c->lo - r : r > c->hi ? r - c->hi : 0;
}

/* 髋俯仰的舵机从板子给它写标记起一直有电：它的读数带着真实的圈数。 */
static bool marked(walker_t *w, unsigned i)
{
    uint8_t v = 0u;
    return w->io.read_register != NULL &&
           w->io.read_register(w->io.user, joint_ids[i], JOINT_MARK_ADDRESS, &v) && v == JOINT_MARK;
}

static void begin_stand_up(walker_t *w, uint32_t now)
{
    if (w->board_voltage_mv <= WALKER_UNDERVOLTAGE_MV) {
        w->undervoltage = true;
        refuse(w, WALKER_STOP_UNDERVOLTAGE, now);
        return;
    }
    if (!read_joints(w)) {
        end_session(w, WALKER_STOP_BUS_ERROR, now);
        return;
    }
    uint16_t hold[JOINT_COUNT], speed[JOINT_COUNT];
    bool returning = false, hip_out = false;
    w->return_sent = w->head_first = w->head_sent = false;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const joint_cal_t *c = &w->cal[i];
        const int32_t r = w->t.position[i];
        w->return_left[i] = 0;
        w->frozen[i] = false;
        speed[i] = w->return_speed[i] = 0u;
        hold[i] = (uint16_t)joint_clamp(c, r);
        w->return_goal[i] = hold[i];
        if (!joint_turns_freely(i)) {
            if (r < c->lo - WALKER_OUT_OF_WINDOW || r > c->hi + WALKER_OUT_OF_WINDOW) {
                /* 停在标定的窗口外面很远：先用手把它摆进来。 */
                end_session(w, WALKER_STOP_FAR_OUTSIDE_WINDOW, now);
                return;
            }
        } else if (outside(c, r) == 0) {
            /* 在窗口里：从这里起它的读数就当真。写丢了，只是以后这个舵机在窗口外时不被信任。 */
            if (!marked(w, i) && w->io.write_register != NULL) {
                (void)w->io.write_register(w->io.user, joint_ids[i], JOINT_MARK_ADDRESS, JOINT_MARK);
            }
        } else if (!marked(w, i)) {
            /* 在窗口外，而且舵机在那之后断过电：读数可能差一整圈。 */
            if (!joint_never_stops(i)) {
                end_session(w, WALKER_STOP_TURN_UNKNOWN, now);
                return;
            }
            /* 头偏航：定在原地，不管它在哪一圈。 */
            w->frozen[i] = true;
            hold[i] = servo_goal(r);
            w->return_goal[i] = hold[i];
        } else {
            /* 按原路回来：舵机转的量是 目标 - 读数。在它的读数处上力（超出 0..4095 的取那一头的
             * 边界，慢速，已经是往回走）；稳定以后再给目标。 */
            hold[i] = servo_goal(r);
            w->return_goal[i] = (uint16_t)(r < c->lo ? c->lo + WALKER_RETURN_INSIDE : c->hi - WALKER_RETURN_INSIDE);
            speed[i] = w->return_speed[i] = WALKER_RETURN_SPEED;
            w->return_left[i] = outside(c, r);
            returning = true;
            if (!joint_never_stops(i)) { hip_out = true; }
        }
    }
    if (hip_out) {
        /* 先让头给腿让开；这期间髋只是慢慢挪。 */
        w->head_first = true;
        for (unsigned i = 0; i < JOINT_COUNT; ++i) {
            if (w->return_left[i] != 0) { speed[i] = WALKER_HEAD_FIRST_HIP_SPEED; }
            w->first_goal[i] = hold[i];
            w->first_speed[i] = speed[i];
            if (joint_moves_first(i)) {
                const uint16_t pose = (uint16_t)joint_clamp(&w->cal[i], joint_deg_to_raw(&w->cal[i], default_deg[i]));
                w->first_goal[i] = w->return_goal[i] = pose;
                w->first_speed[i] = w->return_speed[i] = WALKER_RETURN_SPEED;
            }
        }
    }
    if (!w->io.arm(w->io.user, hold, returning ? speed : NULL)) {
        end_session(w, WALKER_STOP_BUS_ERROR, now);
        return;
    }
    w->state = WALKER_STANDING_UP;
    if (!returning) {
        start_ramp(w, now);
        return;
    }
    /* 全都回来之前不写目标：写目标发的速度是 0，也就是不限速。 */
    w->returning = true;
    w->return_start_ms = w->return_check_ms = w->walk_scheduled_ms = now;
    w->ramp_misses = 0;
    schedule(w);
}

/* 发带回的目标和各自的速度；定住的头偏航发它的读数。 */
static void send_return_goals(walker_t *w, uint32_t now)
{
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if (w->frozen[i]) { w->return_goal[i] = servo_goal(w->t.position[i]); }
    }
    if (!w->io.write_goals_speed(w->io.user, w->return_goal, w->return_speed)) { ++w->t.write_errors; }
    w->return_sent_ms = now;
}

/* 脖子和头俯仰还在往站姿走（而且没超时）。 */
static bool head_going(const walker_t *w, uint32_t now)
{
    if (now - w->return_start_ms >= WALKER_RETURN_SETTLE_MS + WALKER_HEAD_FIRST_MAX_MS) { return false; }
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if (!joint_moves_first(i)) { continue; }
        const int32_t d = w->t.position[i] - (int32_t)w->first_goal[i];
        if (d > WALKER_HEAD_FIRST_NEAR || d < -WALKER_HEAD_FIRST_NEAR) { return true; }
    }
    return false;
}

/* 带回髋俯仰：上力，等 WALKER_RETURN_SETTLE_MS，发目标（每 WALKER_RETURN_RESEND_MS 再发一次，
 * 丢一次不耽误检查）；读位置，看还差多远，全都进了窗口就开始过渡。 */
static void return_cycle(walker_t *w, uint32_t now)
{
    if (read_joints(w)) {
        w->ramp_misses = 0;
    } else if (++w->ramp_misses * WALKER_PERIOD_MS > WALKER_FEEDBACK_TIMEOUT_MS) {
        end_session(w, WALKER_STOP_FEEDBACK_LOST, now);
        return;
    } else {
        schedule(w);
        return;
    }
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    if (!driver_on(w, now, ch, &age, true)) { return; }
    if (!w->return_sent) {
        if (now - w->return_start_ms >= WALKER_RETURN_SETTLE_MS && w->head_first && head_going(w, now)) {
            if (!w->head_sent || now - w->return_sent_ms >= WALKER_RETURN_RESEND_MS) {
                if (!w->io.write_goals_speed(w->io.user, w->first_goal, w->first_speed)) { ++w->t.write_errors; }
                w->head_sent = true;
                w->return_sent_ms = now;
            }
        } else if (now - w->return_start_ms >= WALKER_RETURN_SETTLE_MS) {
            send_return_goals(w, now);
            w->return_sent = true;
            w->return_check_ms = now; /* 进度从发目标起算 */
            for (unsigned i = 0; i < JOINT_COUNT; ++i) {
                const int32_t left = outside(&w->cal[i], w->t.position[i]);
                if (w->return_left[i] != 0) { w->return_left[i] = left > 0 ? left : 1; }
            }
        }
        schedule(w);
        return;
    }
    bool in = true, failed = false, frozen_now = false;
    const bool check = now - w->return_check_ms >= WALKER_RETURN_CHECK_MS;
    const bool late = now - w->return_start_ms >= WALKER_RETURN_MAX_MS;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        if (w->return_left[i] == 0) { continue; }
        const int32_t left = outside(&w->cal[i], w->t.position[i]);
        bool slow = false;
        if (check) {
            slow = left > 0 && w->return_left[i] - left < WALKER_RETURN_PROGRESS;
            w->return_left[i] = left > 0 ? left : 1; /* 全都进来之前仍算在带回 */
        }
        if (left > 0 && (slow || late)) {
            if (!joint_never_stops(i)) {
                failed = true;
            } else {
                /* 头偏航：定在原地，不再等它。 */
                w->frozen[i] = true;
                w->return_left[i] = 0;
                frozen_now = true;
                continue;
            }
        }
        if (left > 0) { in = false; }
    }
    if (failed) {
        end_session(w, WALKER_STOP_RETURN_FAILED, now);
        return;
    }
    if (in) {
        start_ramp(w, now);
        return;
    }
    if (frozen_now || now - w->return_sent_ms >= WALKER_RETURN_RESEND_MS) {
        send_return_goals(w, now); /* 以防上一次丢了；定住的头偏航停在原地 */
    }
    if (check) { w->return_check_ms = now; }
    schedule(w);
}

/* 清空动作平滑，和厂家每次换模型时一样；姿态滤波接着跑。 */
static void clear_actions(walker_t *w)
{
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) { w->prev_action[j] = w->act_filt[j] = 0.0f; }
}

/* 从现在起是走路的推理：清空动作平滑，每个动作的开关都要再见到关一次。 */
static void start_walk(walker_t *w, uint32_t now)
{
    clear_actions(w);
    w->state = WALKER_WALKING;
    w->base_since_ms = now;
    reset_switches(w);
    w->fall_steps = 0u; /* 厂家回到走路阶段时也清它的摔倒计数 */
}

static void begin_walk(walker_t *w, uint32_t now)
{
    attitude_reset(&w->att);
    start_walk(w, now);
    w->walk_scheduled_ms = w->last_ok_ms = now;
    /* 第一拍推理紧接着过渡的最后一拍，中间不停。 */
    walk_cycle(w, now);
}

/* 把走路模型准备成能跑的（walker_io_t.prepare_model）：站起之前；还有动作做完接着走之前，
 * 那时板上的模型缓冲区被动作的模型占过。NULL：没有走路模型，或者读不回来。 */
static const policy_model_t *prepare_walk(walker_t *w)
{
    walker_slot_stats_t *st = &w->t.slot[WALKER_WALK_SLOT];
    const policy_model_t *model = w->model[WALKER_WALK_SLOT];
    if (model != NULL && w->io.prepare_model != NULL) {
        const uint32_t c0 = w->io.cycles != NULL ? w->io.cycles(w->io.user) : 0u;
        model = w->io.prepare_model(w->io.user, model);
        if (w->io.cycles != NULL) { st->load_cycles = w->io.cycles(w->io.user) - c0; }
        ++st->loads;
    }
    if (model == NULL) { ++st->load_failures; }
    return model;
}

/* 动作做完回到走路的推理，和厂家一样；这一拍的目标已经发了。先把走路模型读回来，这期间
 * 舵机保持这些目标；没有它，这次上力就结束。 */
static void resume_walk(walker_t *w, uint32_t now)
{
    if (prepare_walk(w) == NULL) {
        end_session(w, WALKER_STOP_NOT_READY, now);
        return;
    }
    /* 读它花的时间不算反馈中断。 */
    w->last_ok_ms = w->io.millis(w->io.user);
    start_walk(w, now);
    schedule(w);
}

/* 观测量、推理、动作平滑；出现非有限值时返回 false。 */
static bool run_policy(walker_t *w, const policy_model_t *model, const attitude_out_t *f,
                       const double angles[JOINT_COUNT], const walker_action_t *filter)
{
    float *obs = w->t.obs;
    for (unsigned k = 0; k < 3u; ++k) {
        obs[k] = (float)f->gyro_rad[k];
        obs[3u + k] = (float)f->grav[k];
        obs[48u + k] = w->t.cmd[k];
    }
    for (unsigned j = 0; j < POLICY_JOINTS; ++j) {
        const unsigned b = policy_index[j];
        obs[6u + j] = ((float)angles[b] - (float)default_deg[b]) * DEG2RAD_F;
        obs[20u + j] = (float)f->vels_deg[b] * DEG2RAD_F;
        obs[34u + j] = w->prev_action[j];
    }
    for (unsigned i = 51u; i < POLICY_OBS; ++i) { obs[i] = 0.0f; } /* 头的指令，填充 */
    for (unsigned i = 0; i < POLICY_OBS; ++i) {
        if (!finite(obs[i])) { return false; }
    }
    const uint32_t c0 = w->io.cycles != NULL ? w->io.cycles(w->io.user) : 0u;
    policy_run(model, obs, w->t.action);
    if (w->io.cycles != NULL) {
        w->t.policy_cycles = w->io.cycles(w->io.user) - c0;
        if (w->t.policy_cycles > w->t.policy_cycles_max) { w->t.policy_cycles_max = w->t.policy_cycles; }
    }
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
        if (!finite(w->t.action[j])) { return false; }
    }
    for (unsigned j = 0; j < POLICY_ACTIONS; ++j) {
        const bool head = j >= HEAD_FIRST && j <= HEAD_LAST;
        w->prev_action[j] = w->t.action[j];
        w->act_filt[j] = w->act_filt[j] * (head ? filter->p.head_alpha : filter->p.leg_alpha) +
                         w->t.action[j] * (head ? filter->head_keep : filter->leg_keep);
    }
    ++w->t.policy_steps;
    return true;
}

/* 关节、IMU、姿态滤波；回复丢了或者 IMU 的采样不能用时返回 false（保持上一次的目标）。 */
static bool sense(walker_t *w, uint32_t now, attitude_out_t *f, double angles[JOINT_COUNT])
{
    if (!read_joints(w)) {
        ++w->t.lost_replies; /* 断得更久的由反馈超时管 */
        return false;
    }
    w->t.imu_valid = w->io.read_imu(w->io.user, w->t.accel, w->t.gyro);
    if (!w->t.imu_valid) { return false; }
    double vels[JOINT_COUNT], acc_n[3], gyro_n[3];
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        angles[i] = joint_raw_to_deg(&w->cal[i], w->t.position[i]);
        vels[i] = joint_speed_to_dps(&w->cal[i], w->t.speed[i]);
    }
    attitude_imu_input(w->t.accel, w->t.gyro, acc_n, gyro_n);
    return attitude_update(&w->att, now, acc_n, gyro_n, vels, f);
}

/* 由平滑后的动作算目标：站姿 + 动作，单位是度；嘴用 w->t.mouth_deg。 */
static bool write_policy_goals(walker_t *w)
{
    double target[JOINT_COUNT];
    for (unsigned j = 0; j < POLICY_JOINTS; ++j) {
        const unsigned b = policy_index[j];
        target[b] = (double)((float)default_deg[b] + w->act_filt[j] * RAD2DEG_F);
    }
    target[MOUTH_INDEX] = w->t.mouth_deg;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        w->t.goals[i] = (uint16_t)joint_deg_to_raw(&w->cal[i], target[i]);
    }
    if (!send_goals(w)) {
        ++w->t.write_errors; /* 舵机保持上一个目标 */
        return false;
    }
    return true;
}

/* 站起以后每一拍都做的检查（走路、做动作、摔倒后摆站姿） -------- */

/* 在控制的那一方的通道放进 ch；这次上力结束了就返回 false：它丢了，或者它的开关关了；网页
 * 控制的这次上力里，遥控器的 CH5 从上拨到下也算。站起过程中，遥控器丢了和开关
 * 关了都是 WALKER_STOP_SWITCH_OFF_STANDING_UP，和还没有网页当遥控器的时候一样。 */
static bool driver_on(walker_t *w, uint32_t now, uint16_t ch[WALKER_CHANNELS], uint32_t *age, bool standing_up)
{
    const walker_stop_t radio_off = standing_up ? WALKER_STOP_SWITCH_OFF_STANDING_UP : WALKER_STOP_SWITCH_OFF;
    if (w->driver == WALKER_BY_APP) {
        uint16_t rc[WALKER_CHANNELS];
        uint32_t rc_age;
        if (read_rc(w, rc, &rc_age) && rc_age <= WALKER_RC_LOST_STOP_MS) {
            const bool on = walker_switch_on(rc);
            if (w->remote_was_on && !on) {
                end_session(w, radio_off, now);
                return false;
            }
            w->remote_was_on = on;
        }
        if (!read_app(w, ch, age) || *age > WALKER_RC_LOST_LIMP_MS) {
            end_session(w, WALKER_STOP_APP_LOST, now);
            return false;
        }
        if (!walker_switch_on(ch)) {
            end_session(w, WALKER_STOP_APP_OFF, now);
            return false;
        }
        return true;
    }
    if (!read_rc(w, ch, age) || *age > WALKER_RC_LOST_LIMP_MS) {
        end_session(w, standing_up ? radio_off : WALKER_STOP_RC_LOST, now);
        return false;
    }
    if (!walker_switch_on(ch)) {
        end_session(w, radio_off, now);
        return false;
    }
    return true;
}

/* 新的反馈：它的姿态给 STATUS 和 *up（限幅后的 -gz）。没有就返回 false：舵机保持上一次的
 * 目标，下一拍再试，直到 WALKER_FEEDBACK_TIMEOUT_MS 结束这次上力。 */
static bool feedback(walker_t *w, uint32_t now, attitude_out_t *f, double angles[JOINT_COUNT], double *up)
{
    if (!sense(w, now, f, angles)) {
        w->fall_steps = 0u; /* 厂家的 invalidate */
        w->stall_joints = 0;
        w->getup_still = false;
        if (w->undervoltage || now - w->last_ok_ms > WALKER_FEEDBACK_TIMEOUT_MS) {
            end_session(w, WALKER_STOP_FEEDBACK_LOST, now);
        } else {
            schedule(w);
        }
        return false;
    }
    w->last_ok_ms = now;
    for (unsigned k = 0; k < 3u; ++k) {
        w->t.grav[k] = (float)f->grav[k];
        w->t.gyro_rad[k] = (float)f->gyro_rad[k];
    }
    const double u = -f->grav[2];
    *up = u < -1.0 ? -1.0 : u > 1.0 ? 1.0 : u;
    if (w->undervoltage && !w->voltage_sitting) {
        begin_voltage_sit(w, now, *up);
        return false;
    }
    return true;
}

static void begin_recovery(walker_t *w, uint32_t now);

/* 摔倒规则：又一拍新反馈倾斜超过厂家的 55 deg 就多数一拍，否则重新数；持续满
 * WALKER_FALL_STEPS 拍返回 true。up 是限幅后的 -gz。 */
static bool count_fall(walker_t *w, double up)
{
    w->fall_steps = up < COS_FALL_TILT ? w->fall_steps + 1u : 0u;
    return w->fall_steps >= WALKER_FALL_STEPS;
}

/* 这个模型的倾斜限值；带 WALKER_FALL_RULE 又有摔倒后的动作时改用厂家的摔倒规则：没摔倒就
 * 接着做，摔倒了转去做那个动作。这一拍到此为止就返回 false。 */
static bool upright(walker_t *w, uint32_t now, double up, const walker_action_t *a)
{
    if ((a->p.flags & WALKER_FALL_RULE) != 0u && auto_getup(w)) {
        if (count_fall(w, up)) {
            begin_recovery(w, now);
            return false;
        }
    } else if (up < a->cos_tilt) {
        end_session(w, WALKER_STOP_TILT, now);
        return false;
    }
    return true;
}

/* 走路 --------------------------------------------------------------------- */

/* 动作的开关从开始走路起（或者从上次用它起；*armed 记着这件事）见到过关，然后过了
 * WALKER_SWITCH_MIN_BASE_MS 再开：返回一次 true。只看新的帧。 */
static bool switch_requested(walker_t *w, bool *armed, bool on, uint32_t now)
{
    if (!on) {
        *armed = true;
        return false;
    }
    if (!*armed) { return false; }
    *armed = false;
    return now - w->base_since_ms >= WALKER_SWITCH_MIN_BASE_MS;
}

/* 把这个位置存着的模型准备成能跑的（prepare_model，耗时和次数记在 w->t.slot 里）；没有
 * prepare_model 时（测试）就用存着的那个；准备不好返回 NULL。 */
static const policy_model_t *prepare(walker_t *w, unsigned s)
{
    walker_slot_stats_t *st = &w->t.slot[s];
    const policy_model_t *model = w->model[s];
    if (w->io.prepare_model != NULL) {
        const uint32_t c0 = w->io.cycles != NULL ? w->io.cycles(w->io.user) : 0u;
        model = w->io.prepare_model(w->io.user, model);
        if (w->io.cycles != NULL) { st->load_cycles = w->io.cycles(w->io.user) - c0; }
        ++st->loads;
    }
    if (model == NULL) { ++st->load_failures; }
    return model;
}

/* 从走路开始：这一拍里把动作的模型准备好，这期间舵机保持上一次的目标，下一拍起用新的反馈
 * 做动作。摇杆没回中（手动做的动作都要先回中；这一下不算，要再拨一次）或者模型
 * 没准备好时返回 false，机器鸭接着走；模型没能读进来时，缓冲区里的走路模型可能已经没了，
 * 这时在下一拍走路之前把它读回来（这也失败的话同样返回 false：这次上力已经结束）。 */
static bool begin_action(walker_t *w, unsigned s, const uint16_t ch[WALKER_CHANNELS], uint32_t now)
{
    if (!sticks_centred(ch)) { return false; }
    const policy_model_t *model = prepare(w, s);
    if (model == NULL) {
        if (prepare_walk(w) == NULL) { end_session(w, WALKER_STOP_NOT_READY, now); }
        return false;
    }
    w->active = model;
    /* 按住的指令：switch_requested 在这次拨开之前见到过开关关着。 */
    if (w->action[s].p.command == WALKER_COMMAND_HOLD) { w->armed[s] = true; }
    run_action(w, s);
    return true;
}

static void walk_cycle(walker_t *w, uint32_t now)
{
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    if (!driver_on(w, now, ch, &age, false)) { return; }
    /* 各动作的开关，按位置的顺序。摔倒后的动作从摔倒开始，没有开关。 */
    if (age <= WALKER_RC_LOST_STOP_MS) {
        for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
            if (w->model[s] != NULL && w->action[s].p.trigger == WALKER_BY_HAND &&
                switch_requested(w, &w->armed[s], action_on(w, ch, s), now) && begin_action(w, s, ch, now)) {
                return;
            }
            if (w->state != WALKER_WALKING) { return; } /* 走路模型随动作的模型一起丢了：已经停下 */
        }
    }
    float *cmd = w->t.cmd;
    if (age > WALKER_RC_LOST_STOP_MS) {
        cmd[0] = cmd[1] = cmd[2] = 0.0f;
        w->t.mouth_deg = 0.0f;
    } else {
        walker_twist(ch, cmd);
        w->t.mouth_deg = walker_mouth_deg(ch);
    }

    attitude_out_t f;
    double angles[JOINT_COUNT], up;
    const walker_action_t *walk = &w->action[WALKER_WALK_SLOT];
    if (!feedback(w, now, &f, angles, &up) || !upright(w, now, up, walk)) { return; }
    if (!run_policy(w, w->model[WALKER_WALK_SLOT], &f, angles, walk)) {
        end_session(w, WALKER_STOP_NOT_FINITE, now);
        return;
    }
    write_policy_goals(w);
    schedule(w);
}

/* 做动作 ------------------------------------------------------------------- */

/* 下一拍起用 w->active 做这个动作，动作平滑清空，相位从 0 起。 */
static void run_action(walker_t *w, unsigned s)
{
    clear_actions(w);
    w->stall_joints = 0;
    w->getup_still = false;
    w->slot = (uint8_t)s;
    w->action_step = w->up_steps = 0;
    w->phase_cos = 1.0;
    w->phase_sin = 0.0;
    w->state = WALKER_ACTING;
    schedule(w);
}

/* 欠压：用能跑的、指令是按住、站好要膝回位的那个模型（位置号最小的）坐下，在哪个位置都行。
 * 配音不算在内。 */
static void begin_voltage_sit(walker_t *w, uint32_t now, double up)
{
    if (up >= COS_MAX_TILT && w->state != WALKER_FALLEN) {
        for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
            const walker_params_t *p = &w->action[s].p;
            if (w->model[s] == NULL || p->command != WALKER_COMMAND_HOLD || (p->flags & WALKER_STOOD_KNEES) == 0u) {
                continue;
            }
            const policy_model_t *model = prepare(w, s);
            if (model == NULL) { break; }
            w->active = model;
            w->voltage_sitting = true;
            w->voltage_sit_at = now;
            w->up_steps = 0;
            w->t.mouth_deg = 0.0f;
            if (w->state == WALKER_ACTING && w->slot == s) { schedule(w); }
            else { run_action(w, s); }
            return;
        }
    }
    end_session(w, WALKER_STOP_UNDERVOLTAGE, now);
}

static void voltage_sit_cycle(walker_t *w, uint32_t now, const walker_action_t *a, const attitude_out_t *f,
                              const double angles[JOINT_COUNT], double up)
{
    const bool seated = angles[LEFT_KNEE] - default_deg[LEFT_KNEE] >= VOLTAGE_SIT_KNEE_DEG &&
                        default_deg[RIGHT_KNEE] - angles[RIGHT_KNEE] >= VOLTAGE_SIT_KNEE_DEG;
    w->up_steps = seated ? w->up_steps + 1u : 0u;
    if (up < COS_MAX_TILT || now - w->voltage_sit_at >= VOLTAGE_SIT_LIMIT_MS ||
        w->up_steps >= VOLTAGE_SIT_SETTLE_STEPS) {
        end_session(w, WALKER_STOP_UNDERVOLTAGE, now);
        return;
    }
    w->t.cmd[0] = 1.0f;  /* Hold the model's sit command until release. */
    w->t.cmd[1] = w->t.cmd[2] = w->t.mouth_deg = 0.0f;
    if (!run_policy(w, w->active, f, angles, a) || !write_policy_goals(w)) {
        end_session(w, WALKER_STOP_UNDERVOLTAGE, now);
        return;
    }
    schedule(w);
}

/* 这一拍喂给模型的指令和嘴。 */
static void action_command(walker_t *w, const walker_action_t *a, const uint16_t ch[WALKER_CHANNELS], uint32_t age)
{
    float *cmd = w->t.cmd;
    switch (a->p.command) {
    case WALKER_COMMAND_PHASE:
        cmd[0] = (float)w->phase_cos;
        cmd[1] = (float)w->phase_sin;
        break;
    case WALKER_COMMAND_HOLD:
        if (age <= WALKER_RC_LOST_STOP_MS) {
            const bool on = action_on(w, ch, w->slot);
            if (!on) { w->armed[w->slot] = true; }
            cmd[0] = on && w->armed[w->slot] ? 1.0f : 0.0f;
        }
        cmd[1] = 0.0f;
        break;
    default:
        cmd[0] = cmd[1] = 0.0f;
        break;
    }
    cmd[2] = 0.0f;
    w->t.mouth_deg = w->action_step < a->p.mouth_steps ? (float)MOUTH_MAX_DEG : 0.0f;
}

/* 两个膝关节离站姿都在 WALKER_STOOD_KNEE_DEG 以内。 */
static bool knees_home(const double angles[JOINT_COUNT])
{
    const double l = angles[LEFT_KNEE] - default_deg[LEFT_KNEE];
    const double r = angles[RIGHT_KNEE] - default_deg[RIGHT_KNEE];
    return l < WALKER_STOOD_KNEE_DEG && l > -WALKER_STOOD_KNEE_DEG &&
           r < WALKER_STOOD_KNEE_DEG && r > -WALKER_STOOD_KNEE_DEG;
}

typedef enum { ACTION_GOES_ON, ACTION_DONE, ACTION_TIMED_OUT } action_end_t;

/* 做完一拍以后（w->action_step 把它算进去了）：做完了（回去走路）、超时，或者还没完。
 * 带 WALKER_ENDS_STOOD 的：w->up_steps 数连续多少拍站好了（站正在 WALKER_UP_DEG 以内；要求的话
 * 两个膝也回到站姿附近；按住的指令要在站的指令下），满 WALKER_UP_STEPS 而且做了 min_steps 拍
 * 就结束；到 steps 拍（0：不限）还没站好时，倾斜没超过走路的限值也算做完，超过就是超时。
 * 不带的：做满 steps 拍结束。up 是限幅后的 -gz。 */
static action_end_t action_over(walker_t *w, const walker_action_t *a, double up, const double angles[JOINT_COUNT])
{
    if ((a->p.flags & WALKER_ENDS_STOOD) == 0u) { return w->action_step < a->p.steps ? ACTION_GOES_ON : ACTION_DONE; }
    const bool stood = up > COS_UP && ((a->p.flags & WALKER_STOOD_KNEES) == 0u || knees_home(angles)) &&
                       (a->p.command != WALKER_COMMAND_HOLD || w->t.cmd[0] == 0.0f);
    w->up_steps = stood ? w->up_steps + 1u : 0u;
    const bool level = w->action_step >= a->p.min_steps && w->up_steps >= WALKER_UP_STEPS;
    if (level) { return ACTION_DONE; }
    if (a->p.steps == 0u || w->action_step < a->p.steps) { return ACTION_GOES_ON; }
    return up >= COS_MAX_TILT ? ACTION_DONE : ACTION_TIMED_OUT;
}

static bool body_still(const walker_t *w)
{
    const float *g = w->t.gyro_rad;
    return g[0] * g[0] + g[1] * g[1] + g[2] * g[2] <= STALL_GYRO_SQUARED;
}

/* One bench stall had a 334-count tracking error at 99 degrees. Another sat at 84 degrees
 * with zero joint speed and under 37 counts of error: the model had settled in a fallen pose.
 * Keep the distinct checks so the second case does not require lowering the mechanical stall limit. */
static bool getup_without_progress(walker_t *w, uint32_t now, bool stationary)
{
    if (!stationary) { w->getup_still = false; return false; }
    const float *a = w->getup_still_grav, *b = w->t.grav;
    bool changed = !w->getup_still || a[0] * b[0] + a[1] * b[1] + a[2] * b[2] < GETUP_PROGRESS_GRAV_DOT;
    for (unsigned i = 0; i < WALKER_LEG_JOINTS && !changed; ++i) {
        const int32_t moved = w->t.position[i] - w->stall_position[i];
        changed = moved >= GETUP_PROGRESS_COUNTS || moved <= -GETUP_PROGRESS_COUNTS;
    }
    if (changed) {
        w->getup_still = true;
        w->getup_still_since_ms = now;
        for (unsigned i = 0; i < WALKER_LEG_JOINTS; ++i) { w->stall_position[i] = w->t.position[i]; }
        for (unsigned i = 0; i < 3u; ++i) { w->getup_still_grav[i] = b[i]; }
    }
    return now - w->getup_still_since_ms >= WALKER_GETUP_NO_PROGRESS_MS;
}

static bool stop_stalled_getup(walker_t *w, uint32_t now, const walker_action_t *a, double up)
{
    if (a->p.trigger != WALKER_BY_FALL || !w->action_step || up >= COS_MAX_TILT || !body_still(w)) {
        w->stall_joints = 0;
        w->getup_still = false;
        return false;
    }
    uint16_t blocked = 0;
    bool legs_still = true;
    for (unsigned i = 0; i < WALKER_LEG_JOINTS; ++i) {
        const int32_t error = (int32_t)w->t.goals[i] - w->t.position[i];
        const double speed = joint_speed_to_dps(&w->cal[i], w->t.speed[i]);
        const bool slow = speed >= -STALL_JOINT_DPS && speed <= STALL_JOINT_DPS;
        legs_still &= slow;
        if (slow && !w->frozen[i] && (error >= STALL_ERROR_COUNTS || error <= -STALL_ERROR_COUNTS)) {
            blocked |= (uint16_t)(1u << i);
        }
    }
    const uint16_t sustained = blocked & w->stall_joints;
    w->stall_joints = sustained ? sustained : blocked;
    if (!sustained) { w->stall_since_ms = now; }
    const bool mechanically_stalled = up < COS_FALL_TILT && sustained && now - w->stall_since_ms >= WALKER_STALL_CONFIRM_MS;
    /* The trained get-up phase is six seconds. A pause inside that window alone is not a failure;
     * count actual policy steps so servo feedback gaps cannot shorten the model's chance to move. */
    const bool no_progress = getup_without_progress(w, now, legs_still);
    if (w->action_step < WALKER_GETUP_MIN_POLICY_STEPS) { return false; }
    if (!mechanically_stalled && (!no_progress || (up < COS_FALL_TILT && blocked))) { return false; }

    const walker_driver_t driver = w->driver;
    end_session(w, WALKER_STOP_GETUP_STALLED, now);
    if (!w->stall_retry_used) {
        w->stall_retry_used = true;
        w->stall_joints = mechanically_stalled ? sustained : blocked;
        for (unsigned i = 0; i < WALKER_LEG_JOINTS; ++i) { w->stall_position[i] = w->t.position[i]; }
        w->stall_clear_steps = 0;
        w->stall_released_at = now;
        attitude_reset(&w->limp_att);
        w->driver = driver;
        w->state = WALKER_STALL_RETRY;
    }
    return true;
}

/* 正在做的动作的一拍：各项检查，把它的指令喂给它的模型，写目标；做完了就回到走路的推理。 */
static void action_cycle(walker_t *w, uint32_t now)
{
    const unsigned s = w->slot;
    const walker_action_t *a = &w->action[s];
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    attitude_out_t f;
    double angles[JOINT_COUNT], up;
    if (!driver_on(w, now, ch, &age, false) || !feedback(w, now, &f, angles, &up)) { return; }
    if (w->voltage_sitting) { voltage_sit_cycle(w, now, a, &f, angles, up); return; }
    if (!upright(w, now, up, a) || stop_stalled_getup(w, now, a, up)) { return; }
    action_command(w, a, ch, age);
    if (!run_policy(w, w->active, &f, angles, a)) {
        end_session(w, WALKER_STOP_NOT_FINITE, now);
        return;
    }
    write_policy_goals(w);
    ++w->action_step;
    if (a->p.command == WALKER_COMMAND_PHASE) {
        const double c = w->phase_cos, sn = w->phase_sin;
        w->phase_cos = c * a->turn_cos - sn * a->turn_sin;
        w->phase_sin = sn * a->turn_cos + c * a->turn_sin;
    }
    switch (action_over(w, a, up, angles)) {
    case ACTION_GOES_ON:
        schedule(w);
        break;
    case ACTION_DONE:
        ++w->t.slot[s].done;
        resume_walk(w, now);
        break;
    default:
        ++w->t.slot[s].timeouts;
        if (auto_getup(w)) {
            /* 到时长还倾斜着：接着走，让厂家的摔倒规则来判，和厂家前滚翻之后一样。 */
            resume_walk(w, now);
        } else {
            end_session(w, WALKER_STOP_ACTION_TIMEOUT, now); /* 没有摔倒后的动作：和别的摔倒一样停下 */
        }
        break;
    }
}

/* 摔倒以后 ----------------------------------------------------------------- */

/* 站姿的目标，嘴闭上：厂家的 default_pose，动作为 0。 */
static void write_home_goals(walker_t *w)
{
    w->t.cmd[0] = w->t.cmd[1] = w->t.cmd[2] = 0.0f;
    w->t.mouth_deg = 0.0f;
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const double deg = i == MOUTH_INDEX ? 0.0 : default_deg[i];
        w->t.goals[i] = (uint16_t)joint_deg_to_raw(&w->cal[i], deg);
    }
    if (!send_goals(w)) { ++w->t.write_errors; }
}

/* 摔倒以后，走路或带 WALKER_FALL_RULE 的动作里摔倒了：上着力，从这一拍起摆站姿，
 * 并在这一拍里把摔倒后的动作的模型读进来（约 75 ms，舵机已经在往站姿走）；站姿摆够
 * WALKER_FALLEN_POSE_MS 以后做这个动作。模型准备不好就松力，和没有摔倒后的动作时一样。 */
static void begin_recovery(walker_t *w, uint32_t now)
{
    write_home_goals(w);
    const unsigned s = walker_fall_slot(w);
    const policy_model_t *model = prepare(w, s);
    if (model == NULL) {
        end_session(w, WALKER_STOP_TILT, now);
        return;
    }
    w->active = model;
    w->slot = (uint8_t)s;
    w->fall_steps = 0u;
    w->state = WALKER_FALLEN;
    w->recover_since_ms = now;
    schedule(w);
}

/* 摆站姿，直到摔倒后过了 WALKER_FALLEN_POSE_MS，不限倾斜；
 * 然后下一拍起做摔倒后的动作，动作平滑清空。 */
static void recover_cycle(walker_t *w, uint32_t now)
{
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    attitude_out_t f;
    double angles[JOINT_COUNT], up;
    if (!driver_on(w, now, ch, &age, false) || !feedback(w, now, &f, angles, &up)) { return; }
    if (now - w->recover_since_ms >= WALKER_FALLEN_POSE_MS) {
        run_action(w, w->slot); /* 这一拍舵机保持站姿 */
        return;
    }
    write_home_goals(w);
    schedule(w);
}

/* 松力 ---------------------------------------------------------------------- */

/* 松力时：读关节和 IMU 给 STATUS（网页上的三维机器鸭），什么都不写。关节不回答（舵机没上电）
 * 不算丢回复：STATUS 显示 0，下一次隔一秒再试。控制用的滤波 w->att 不动；这个是显示用的。 */
static bool observe_limp(walker_t *w, uint32_t now)
{
    bool joints_fresh = false;
    if (w->io.bus_free(w->io.user) && (!w->limp_unanswered || due(now, w->limp_retry_ms))) {
        joints_fresh = read_joints(w);
        w->limp_unanswered = !joints_fresh;
        if (w->limp_unanswered) {
            for (unsigned i = 0; i < JOINT_COUNT; ++i) { w->t.position[i] = w->t.speed[i] = 0; }
            w->limp_retry_ms = now + WALKER_LIMP_RETRY_MS;
        }
    }
    w->t.imu_valid = w->io.read_imu(w->io.user, w->t.accel, w->t.gyro);
    /* 连着几拍没有能用的 IMU 样本：启动时要看（idle_cycle）。数到顶就不再加。 */
    if (w->t.imu_valid) { w->limp_imu_misses = 0u; }
    else if (w->limp_imu_misses < UINT8_MAX) { ++w->limp_imu_misses; }
    if (!w->t.imu_valid) { return false; }
    double acc_n[3], gyro_n[3], vels[JOINT_COUNT] = {0.0};
    attitude_imu_input(w->t.accel, w->t.gyro, acc_n, gyro_n);
    attitude_out_t f;
    if (!attitude_update(&w->limp_att, now, acc_n, gyro_n, vels, &f)) { return false; }
    for (unsigned k = 0; k < 3u; ++k) {
        w->t.grav[k] = (float)f.grav[k];
        w->t.gyro_rad[k] = (float)f.gyro_rad[k];
    }
    return joints_fresh;
}

/* Mechanical blocking requires joint movement and a safe stand-up angle. If the model instead
 * settled while the joints tracked their goals, it may use the get-up policy again from its side. */
static bool stall_clear(const walker_t *w)
{
    const double up = -w->t.grav[2];
    if (!body_still(w) || up < GETUP_RETRY_MIN_UP) { return false; }
    /* After release the filtered gravity can lag a newly upright body. Require the
     * accelerometer and filter to agree before choosing stand-up or side recovery. */
    double acc[3], gyro[3];
    attitude_imu_input(w->t.accel, w->t.gyro, acc, gyro);
    const double norm2 = acc[0]*acc[0] + acc[1]*acc[1] + acc[2]*acc[2];
    if (norm2 < 8.5*8.5 || norm2 > 11.0*11.0) { return false; }
    const bool upright_acc = acc[2] < 0 && acc[2]*acc[2] >= COS_MAX_TILT*COS_MAX_TILT*norm2;
    if (upright_acc != (up >= COS_MAX_TILT)) { return false; }
    for (unsigned i = 0; i < WALKER_LEG_JOINTS; ++i) {
        if (outside(&w->cal[i], w->t.position[i])) { return false; }
        if (w->stall_joints & (1u << i)) {
            const int32_t moved = w->t.position[i] - w->stall_position[i];
            if (moved < STALL_CLEAR_COUNTS && moved > -STALL_CLEAR_COUNTS) { return false; }
        }
    }
    return true;
}

static void retry_fallen_getup(walker_t *w, uint32_t now)
{
    const unsigned slot = walker_fall_slot(w);
    if (!slot) { refuse(w, WALKER_STOP_NOT_READY, now); return; }
    const policy_model_t *model = prepare(w, slot);
    if (model == NULL) { refuse(w, WALKER_STOP_NOT_READY, now); return; }

    now = w->io.millis(w->io.user);
    sample_board_voltage(w, now);
    if (w->board_voltage_mv == UINT16_MAX || w->board_voltage_mv <= WALKER_UNDERVOLTAGE_MV) { return; }
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    if (!driver_on(w, now, ch, &age, false)) { return; }
    if (age > WALKER_RC_LOST_STOP_MS || !sticks_centred(ch)) { return; }
    if (!read_joints(w)) { end_session(w, WALKER_STOP_BUS_ERROR, now); return; }

    uint16_t hold[JOINT_COUNT];
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const int32_t position = w->t.position[i];
        if (outside(&w->cal[i], position)) { refuse(w, WALKER_STOP_FAR_OUTSIDE_WINDOW, now); return; }
        hold[i] = (uint16_t)position;
        if (w->frozen[i]) { w->frozen_goal[i] = hold[i]; }
    }
    /* Re-enable torque at the measured angles. Do not force the standing pose onto a fallen duck. */
    if (!w->io.arm(w->io.user, hold, NULL)) { end_session(w, WALKER_STOP_BUS_ERROR, now); return; }
    w->active = model;
    w->slot = (uint8_t)slot;
    w->action_step = 0u;
    attitude_reset(&w->att);
    /* The home pose has its own one-second phase. run_action resets the counters after it. */
    w->recover_since_ms = w->walk_scheduled_ms = w->last_ok_ms = w->io.millis(w->io.user);
    w->state = WALKER_FALLEN;
    schedule(w);
}

static void stall_retry_cycle(walker_t *w, uint32_t now)
{
    if (now - w->stall_released_at >= WALKER_STALL_RETRY_LIMIT_MS) {
        refuse(w, WALKER_STOP_GETUP_STALLED, now);
        return;
    }
    uint16_t ch[WALKER_CHANNELS];
    uint32_t age;
    if (!driver_on(w, now, ch, &age, false)) { return; }
    if (age > WALKER_RC_LOST_STOP_MS) { refuse(w, WALKER_STOP_GETUP_STALLED, now); return; }
    w->next_ms = now + WALKER_IDLE_POLL_MS;
    const bool fresh = observe_limp(w, now);
    const bool available = w->board_voltage_mv > WALKER_UNDERVOLTAGE_MV && w->board_voltage_mv != UINT16_MAX &&
                           sticks_centred(ch) && walker_can_start(w);
    w->stall_clear_steps = fresh && available && stall_clear(w) ? w->stall_clear_steps + 1u : 0u;
    if (now - w->stall_released_at < WALKER_STALL_RELAX_MS || w->stall_clear_steps < STALL_CLEAR_STEPS) { return; }
    if (-w->t.grav[2] < COS_MAX_TILT) { retry_fallen_getup(w, now); return; }
    if (prepare_walk(w) == NULL) { refuse(w, WALKER_STOP_NOT_READY, now); return; }
    w->stall_joints = 0;
    begin_stand_up(w, now);
}

/* 松力时：每个遥控器的开关见到关了才算数（不因为开机时开关开着就启动；停下以后、遥控信号断了或者
 * DRIVE 停发超过 1 秒以后要明确关一次才重新算数）；然后第一个算数的开关拨开，就开始一次上力并控制它，同一拍里遥控器排在
 * 网页前面。 */
static void idle_cycle(walker_t *w, uint32_t now)
{
    uint16_t rc[WALKER_CHANNELS], app[WALKER_CHANNELS];
    uint32_t rc_age, app_age;
    observe_limp(w, now);
    const bool rc_fresh = read_rc(w, rc, &rc_age) && rc_age <= WALKER_RC_LOST_LIMP_MS;
    const bool app_fresh = read_app(w, app, &app_age) && app_age <= WALKER_RC_LOST_LIMP_MS;
    w->next_ms = now + WALKER_IDLE_POLL_MS;
    if (w->undervoltage) {
        w->remote_off = w->app_off = false;
        return;
    }
    /* 遥控信号断了超过 1 秒（RX_BIND 对频、遥控器关机、走出范围）：回来时开关开着不算数，要重新
     * 见到关，和开机时一样。DRIVE 停发超过 1 秒也一样：三个口共用这一份，不然一个口早先发过的关，
     * 会让后来另一个口一上来的开就算数。 */
    if (!rc_fresh) { w->remote_off = false; }
    if (!app_fresh) { w->app_off = false; }
    if (rc_fresh && !walker_switch_on(rc)) { w->remote_off = true; }
    if (app_fresh && !walker_switch_on(app)) { w->app_off = true; }
    switch (w->state) {
    case WALKER_BOOT:
    case WALKER_WAIT_OFF:
        if (w->remote_off || w->app_off) { w->state = WALKER_IDLE; }
        return;
    default:
        break;
    }
    const uint16_t *ch;
    if (w->remote_off && rc_fresh && walker_switch_on(rc)) {
        ch = rc;
        w->driver = WALKER_BY_REMOTE;
    } else if (w->app_off && app_fresh && walker_switch_on(app)) {
        ch = app;
        w->driver = WALKER_BY_APP;
        w->remote_was_on = rc_fresh && rc_age <= WALKER_RC_LOST_STOP_MS && walker_switch_on(rc);
    } else {
        return;
    }
    if (!sticks_centred(ch)) {
        refuse(w, WALKER_STOP_STICKS_NOT_CENTRED, now);
    } else if (!walker_can_start(w)) {
        refuse(w, WALKER_STOP_NOT_READY, now);
    } else if (!w->io.bus_free(w->io.user)) {
        refuse(w, WALKER_STOP_BUS_BUSY, now);
    } else if (!w->t.imu_valid) {
        /* 没有 IMU 就不上力：站起的 3 秒不用 IMU，走路的第一拍才会发现没有反馈，那时机器鸭已经
         * 站着了，断力就是从站着的高度摔下去。和走路时一样，超过 WALKER_FEEDBACK_TIMEOUT_MS 没有
         * 数据才算；只是这一拍没拿到（主循环刚被一条慢的命令占着）就等下一拍，开关还开着。 */
        if (w->limp_imu_misses * WALKER_IDLE_POLL_MS > WALKER_FEEDBACK_TIMEOUT_MS) {
            refuse(w, WALKER_STOP_FEEDBACK_LOST, now);
        } else {
            w->driver = WALKER_BY_NONE;
        }
    } else if (prepare_walk(w) == NULL) {
        /* 松力时：动作的模型或者上传把走路模型挤出了缓冲区的话，在这里读进来。 */
        refuse(w, WALKER_STOP_NOT_READY, now);
    } else {
        w->last_stop = WALKER_STOP_NONE;
        w->stall_retry_used = false;
        begin_stand_up(w, now);
    }
}

uint32_t walker_service(walker_t *walker, uint32_t now_ms)
{
    if (!due(now_ms, walker->next_ms)) { return walker->next_ms; }
    ++walker->t.steps;
    sample_board_voltage(walker, now_ms);
    if (walker->state == WALKER_ACTING) {
        action_cycle(walker, now_ms);
    } else if (walker->state == WALKER_STANDING_UP) {
        if (walker->undervoltage) {
            end_session(walker, WALKER_STOP_UNDERVOLTAGE, now_ms);
        } else if (walker->returning) {
            return_cycle(walker, now_ms);
        } else {
            ramp_cycle(walker, now_ms);
        }
    } else if (walker->state == WALKER_WALKING) {
        walk_cycle(walker, now_ms);
    } else if (walker->state == WALKER_FALLEN) {
        recover_cycle(walker, now_ms);
    } else if (walker->state == WALKER_STALL_RETRY) {
        stall_retry_cycle(walker, now_ms);
    } else {
        idle_cycle(walker, now_ms);
    }
    return walker->next_ms;
}

void walker_stop(walker_t *walker, walker_stop_t reason)
{
    if (walker_owns_bus(walker)) { end_session(walker, reason, walker->io.millis(walker->io.user)); }
    else if (walker->state == WALKER_STALL_RETRY) { refuse(walker, reason, walker->io.millis(walker->io.user)); }
}
