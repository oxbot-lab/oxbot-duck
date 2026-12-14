/* 机器鸭自己说的话：语音板上放什么、什么时候放（sound.h）。只看走路状态机，从不碰它。 */
#include "sound.h"

#include "actions.h"
#include "audio.h"
#include "factory_audio_ids.h"
#include "settings.h"
#include "struggle_sound.h"

#include <string.h>

static sound_io_t io;
static const walker_t *walker;
static bool dfu_pending; /* BOOTLOADER 收下了：重启之前不再播报连接 */

enum { LINK_BLE, LINK_USB, LINK_RC, LINK_COUNT };
#define ALL_LINKS ((1u << LINK_COUNT) - 1u)
#define BLE_IDLE_MS 3000u
static struct {
    bool phone_seen, volume_sent;
    uint8_t up, mask, pending[LINK_COUNT];
    uint32_t phone_seen_at, sent_at, wait_ms;
} links;

#define FAULT_ALERT_PAUSE_MS 5000u

/* 自动配音（SOUND 01）。语音板上是出厂音库（sounds/factory-v1.json）：警告和连接播报不管配音开没开都响。 */
static struct {
    bool enabled, walked, mouth_open, sitting, panic_muted;
    bool long_call; /* 放的是走路张嘴时的兴奋长叫：嘴闭上就停 */
    uint8_t panic_phase;
    uint32_t panic_at, panic_wait;
    struggle_sound_t struggle;
    uint8_t volume, pending, playing, fault_alert;
    uint16_t remaining[CUE_COUNT], last[CUE_COUNT];             /* 走路自己的那几组 */
    /* 动作配的：每个位置、每个时刻自己轮；动作的设置变了（actions_changes）就从头轮 */
    uint16_t action_remaining[WALKER_SLOTS][MOTION_CUE_MOMENTS], action_last[WALKER_SLOTS][MOTION_CUE_MOMENTS];
    uint32_t action_changes;
    uint32_t rng;
    uint32_t queued_at, played_at, done, cycles; /* done：各位置做完的次数之和（walker.t.slot[].done） */
    walker_state_t state;
    uint8_t slot; /* 上一次看到的 walker.slot */
    unsigned step;
} cue;

static uint32_t cue_random(void)
{
    if (!cue.rng) { cue.rng = io.millis() | 1u; }
    cue.rng ^= cue.rng << 13;
    cue.rng ^= cue.rng >> 17;
    cue.rng ^= cue.rng << 5;
    return cue.rng;
}

/* One bit per remaining variant. At the boundary, keep the last variant
 * available for later in the new round but exclude it from the first draw
 * (a pool of one has nothing else to draw). */
#define DRAW_MAX 16u
_Static_assert(sizeof(cue_tracks[0]) <= DRAW_MAX && MOTION_CUE_TRACKS <= DRAW_MAX, "a pool's variants fit the masks");
static uint8_t draw(const uint8_t *tracks, uint8_t size, uint16_t *remaining, uint16_t *last)
{
    uint16_t mask = *remaining;
    const uint16_t full = (uint16_t)((1u << size) - 1u);
    if (!mask) { mask = full; }
    const uint16_t choices = mask == full && size > 1u ? (uint16_t)(mask & ~*last) : mask;
    unsigned available[DRAW_MAX], count = 0;
    for (unsigned i = 0; i < size; ++i) {
        if (choices & (1u << i)) { available[count++] = i; }
    }
    const unsigned index = available[cue_random() % count];
    *last = (uint16_t)(1u << index);
    *remaining = (uint16_t)(mask & ~*last);
    return tracks[index];
}

/* The walk's own events. */
static uint8_t choose_track(enum sound_event event)
{
    return draw(cue_tracks[event], cue_sizes[event], &cue.remaining[event], &cue.last[event]);
}

/* A slot's moment: one of the calls its model's settings give it, taking turns; 0 if none. */
static uint8_t choose_cue(unsigned slot, motion_cue_moment_t moment)
{
    if (cue.action_changes != actions_changes()) {
        memset(cue.action_remaining, 0, sizeof(cue.action_remaining));
        memset(cue.action_last, 0, sizeof(cue.action_last));
        cue.action_changes = actions_changes();
    }
    uint8_t tracks[MOTION_CUE_TRACKS];
    const unsigned n = actions_cue(slot, moment, tracks); /* 0 past the slots */
    return n == 0u ? 0u : draw(tracks, (uint8_t)n, &cue.action_remaining[slot][moment], &cue.action_last[slot][moment]);
}

static bool audio_command(uint8_t cmd, uint16_t param)
{
    uint8_t frame[AUDIO_FRAME_MAX];
    size_t n = audio_frame(cmd, param, 0, frame);
    return io.audio_send(frame, n, false);
}

static bool play_cue(uint8_t track)
{
    if (!audio_command(0x0f, 0x0100u | track)) { return false; }
    cue.playing = track;
    cue.played_at = io.millis();
    return true;
}

static uint16_t mouth_long_duration(uint8_t track)
{
    return track < sizeof(mouth_long_track_ms) / sizeof(mouth_long_track_ms[0]) ? mouth_long_track_ms[track] : 0u;
}

static void stop_closed_mouth_cue(void)
{
    if (!cue.long_call) { return; } /* 动作配的兴奋长叫放完 */
    if (mouth_long_duration(cue.pending)) { cue.pending = 0; }
    const uint16_t duration = mouth_long_duration(cue.playing);
    if (duration && (io.millis() - cue.played_at >= duration || audio_command(0x16, 0))) {
        cue.playing = 0;
    }
}

static void cancel_cue(void)
{
    cue.pending = 0;
    cue.panic_phase = 0;
    cue.fault_alert = 0;
    if (cue.playing && io.audio_send) { audio_command(0x16, 0); }
    cue.playing = 0;
}

static void clear_link_notices(void)
{
    memset(links.pending, 0, sizeof(links.pending));
    links.volume_sent = false;
}

static void sample_links(void)
{
    const uint32_t now = io.millis();
    if (links.phone_seen && now - links.phone_seen_at >= BLE_IDLE_MS) { links.phone_seen = false; }
    const bool up[LINK_COUNT] = {
        links.phone_seen, io.usb_open != NULL && io.usb_open(),
        walker_rc_connected(walker),
    };
    static const uint8_t tracks[LINK_COUNT][2] = {
        {BLE_DISCONNECTED_ALERT_TRACK, BLE_CONNECTED_ALERT_TRACK},
        {USB_DISCONNECTED_ALERT_TRACK, USB_CONNECTED_ALERT_TRACK},
        {RC_DISCONNECTED_ALERT_TRACK, RC_CONNECTED_ALERT_TRACK},
    };
    for (unsigned i = 0; i < LINK_COUNT; ++i) {
        const uint8_t bit = (uint8_t)(1u << i);
        if (up[i] == ((links.up & bit) != 0u)) { continue; }
        links.up ^= bit;
        links.pending[i] = links.mask & bit ? tracks[i][up[i]] : 0u;
    }
}

static void link_sound(void)
{
    if (!io.audio_send || !cue.volume || cue.fault_alert || walker->undervoltage || dfu_pending) {
        clear_link_notices();
        return;
    }
    const uint32_t now = io.millis();
    if (cue.pending || now - links.sent_at < links.wait_ms) { return; }
    static const uint16_t duration[] = {
        [BLE_CONNECTED_ALERT_TRACK] = BLE_CONNECTED_ALERT_MS,
        [BLE_DISCONNECTED_ALERT_TRACK] = BLE_DISCONNECTED_ALERT_MS,
        [USB_CONNECTED_ALERT_TRACK] = USB_CONNECTED_ALERT_MS,
        [USB_DISCONNECTED_ALERT_TRACK] = USB_DISCONNECTED_ALERT_MS,
        [RC_CONNECTED_ALERT_TRACK] = RC_CONNECTED_ALERT_MS,
        [RC_DISCONNECTED_ALERT_TRACK] = RC_DISCONNECTED_ALERT_MS,
    };
    for (unsigned i = 0; i < LINK_COUNT; ++i) {
        const uint8_t track = links.pending[i];
        if (!track) { continue; }
        if (links.volume_sent) {
            if (!audio_command(0x0f, 0x0100u | track)) { return; }
            cue.playing = 0; /* The notification replaced any previous automatic playback. */
            links.pending[i] = 0;
            links.wait_ms = duration[track] + 100u;
        } else {
            if (!audio_command(0x06, cue.volume)) { return; }
            links.wait_ms = 150u;
        }
        links.volume_sent = !links.volume_sent;
        links.sent_at = now;
        return;
    }
}

/* Recovery cancels repeats. The player should finish the current sentence naturally. */
static bool finish_undervoltage_audio(void)
{
    if (cue.fault_alert != UNDERVOLTAGE_ALERT_TRACK) { return false; }
    const uint32_t now = io.millis();
    if (!cue.playing) {
        if (now - cue.queued_at >= 150u) { play_cue(UNDERVOLTAGE_ALERT_TRACK); }
        return true;
    }
    if (now - cue.played_at < UNDERVOLTAGE_ALERT_MS + 100u) { return true; }
    cue.playing = 0;
    cue.fault_alert = 0;
    return false;
}

/* The voltage latch survives torque release and wins over a bus error while sitting. */
static void fault_sound(walker_state_t previous)
{
    uint8_t track = 0;
    if (walker->state == WALKER_WAIT_OFF && previous != walker->state) {
        if (walker->last_stop == WALKER_STOP_UNDERVOLTAGE && walker->undervoltage) {
            track = UNDERVOLTAGE_ALERT_TRACK;
        } else if (walker->servo_io_failed && (walker->last_stop == WALKER_STOP_BUS_ERROR ||
                                               walker->last_stop == WALKER_STOP_FEEDBACK_LOST)) {
            track = SERVO_LINK_ALERT_TRACK;
        }
    }
    if (track && track != cue.fault_alert) {
        cancel_cue();
        if (cue.volume && io.audio_send && audio_command(0x06, cue.volume)) {
            cue.fault_alert = track;
            cue.queued_at = io.millis();
        }
        return;
    }
    const bool fault_active = cue.fault_alert == UNDERVOLTAGE_ALERT_TRACK ? walker->undervoltage : walker->servo_io_failed;
    if (!cue.fault_alert || !fault_active) {
        if (!finish_undervoltage_audio()) { cancel_cue(); }
        return;
    }

    const uint32_t now = io.millis();
    const uint32_t duration = cue.fault_alert == UNDERVOLTAGE_ALERT_TRACK ? UNDERVOLTAGE_ALERT_MS : SERVO_LINK_ALERT_MS;
    const uint32_t wait = cue.playing ? duration + FAULT_ALERT_PAUSE_MS : 150u;
    if (now - cue.queued_at >= wait && play_cue(cue.fault_alert)) { cue.queued_at = now; }
}

/* Single-channel player: leave a short beat between the startle and the
 * comic reply, then draw another pair only while fresh motion persists. */
static bool struggle_audio(bool neutral, bool fresh)
{
    const uint32_t now = io.millis();
    if (!neutral || (cue.struggle.last_ms && now - cue.struggle.last_ms > 160u)) {
        if (cue.struggle.last_ms) { memset(&cue.struggle, 0, sizeof(cue.struggle)); }
    }
    if (neutral && fresh) {
        struggle_sample(&cue.struggle, now, walker->t.position, walker->t.goals, walker->t.gyro_rad);
    }
    if (!cue.struggle.latched) { cue.panic_muted = false; }
    if (!cue.struggle.latched || !cue.struggle.active_windows || cue.panic_muted) {
        if (cue.panic_phase) { cancel_cue(); }
        return false;
    }
    if (!cue.panic_phase) {
        cue.pending = 0;
        if (!audio_command(0x06, cue.volume)) { return true; }
        cue.panic_phase = 1;
        cue.panic_at = now;
        cue.panic_wait = 150;
    } else if (now - cue.panic_at >= cue.panic_wait) {
        const bool start = cue.panic_phase == 1;
        const uint8_t track = choose_track(start ? CUE_PANICSTART : CUE_PANICTAIL);
        play_cue(track);
        cue.panic_phase = start ? 2 : 1;
        cue.panic_at = now;
        cue.panic_wait = panic_track_ms[track] + (start ? 160u : 300u);
    }
    return true;
}

void sound_poll(void)
{
    sample_links();
    const walker_state_t state = walker->state;
    const walker_state_t previous = cue.state;
    const unsigned slot = walker->slot < WALKER_SLOTS ? walker->slot : WALKER_WALK_SLOT;
    const unsigned was = cue.slot; /* 上一次看到的动作 */
    const unsigned step = walker->action_step;
    const bool acting = state == WALKER_ACTING;
    /* 换了状态，或者换了一个动作 */
    const bool entered = previous != state || (acting && cue.slot != slot);
    uint32_t done = 0u;
    for (unsigned s = 0u; s < WALKER_SLOTS; ++s) { done += walker->t.slot[s].done; }
    /* 刚才那个动作做完了，回去走路 */
    const bool finished = state == WALKER_WALKING && previous == WALKER_ACTING && done != cue.done;
    const walker_params_t *p = &walker->action[slot].p;
    /* 嘴闭上的那一拍；不张嘴的动作没有这一下 */
    const bool closing = acting && p->mouth_steps != 0u && !entered && cue.step <= p->mouth_steps &&
                         step > p->mouth_steps;
    const bool ran_policy = cue.cycles != walker->t.policy_steps;
    cue.cycles = walker->t.policy_steps;
    const bool open = state == WALKER_WALKING && walker->t.mouth_deg > 0;
    const bool opened = open && !cue.mouth_open && ran_policy;
    cue.mouth_open = open;
    /* 按住的指令从 0 到 1、从 1 到 0（第一拍就是 1） */
    const bool hold = acting && p->command == WALKER_COMMAND_HOLD;
    const bool hold_cycle = hold && ran_policy;
    const bool held = hold_cycle && walker->t.cmd[0] > 0;
    const bool hold_on = held && !cue.sitting;
    const bool hold_off = hold_cycle && !held && cue.sitting;
    if (hold_cycle || !hold) { cue.sitting = held; }
    cue.state = state;
    cue.slot = (uint8_t)slot;
    cue.step = step;
    cue.done = done;
    if (!walker_owns_bus(walker)) {
        if (cue.struggle.last_ms) { memset(&cue.struggle, 0, sizeof(cue.struggle)); }
        cue.panic_muted = false;
        cue.walked = false;
        fault_sound(previous);
        link_sound();
        return;
    }
    if (finish_undervoltage_audio()) { clear_link_notices(); return; }
    if (walker->voltage_sitting) { cancel_cue(); clear_link_notices(); return; }
    if (cue.fault_alert) { cancel_cue(); }
    if (!cue.enabled || !io.audio_send || !cue.volume) { link_sound(); return; }
    if (!open) { stop_closed_mouth_cue(); }
    uint8_t track = 0;
    bool long_call = false;
    const bool neutral = state == WALKER_WALKING && walker->t.cmd[0] == 0 &&
                         walker->t.cmd[1] == 0 && walker->t.cmd[2] == 0 && walker->t.imu_valid;
    if (struggle_audio(neutral, ran_policy)) { return; }
    /* 一拍只放一首：做完 > 张嘴 > 按住、松开 > 站起 > 开始走 > 嘴闭上 > 开始做动作。动作的那几个
     * 时刻放它的位置配的那一类，没配就看下一样。 */
    if (finished && (track = choose_cue(was, MOTION_CUE_DONE)) != 0u) {
    } else if (opened) {
        long_call = cue_random() % 5u == 0;
        track = choose_track(long_call ? CUE_MOUTHLONG : CUE_MOUTH);
    } else if (hold_on && (track = choose_cue(slot, MOTION_CUE_HOLD_ON)) != 0u) {
    } else if (hold_off && (track = choose_cue(slot, MOTION_CUE_HOLD_OFF)) != 0u) {
    } else if (state == WALKER_STANDING_UP && entered) {
        track = choose_track(CUE_STAND);
    } else if (state == WALKER_WALKING && !entered && ran_policy && !cue.walked &&
               (walker->t.cmd[0] != 0 || walker->t.cmd[1] != 0)) {
        track = choose_track(CUE_WALK);
        cue.walked = true;
    } else if (closing) {
        track = choose_cue(slot, MOTION_CUE_MOUTH_CLOSED);
    } else if (acting && entered) {
        track = choose_cue(slot, MOTION_CUE_START);
    }
    if (entered) { cue.pending = 0; }
    if (track) {
        cue.pending = audio_command(0x06, cue.volume) ? track : 0;
        cue.long_call = long_call;
        cue.queued_at = io.millis();
    } else if (cue.pending && io.millis() - cue.queued_at >= 150u) {
        play_cue(cue.pending);
        cue.pending = 0;
    }
    link_sound();
}

/* SOUND（docs/protocol.md）：给语音板发一条命令，任何时候都行，因为它从不碰舵机总线。回复带的
 * 是这条请求之前语音板发来的字节；回 SOUND_FULL 时这些字节留到下一次。 */
bridge_reason_t sound_request(void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                              size_t *out_len)
{
    (void)user;
    *out_len = 0u;
    if ((len == 1 && request[0] == SOUND_LINKS_READ) || (len == 2 && request[0] == SOUND_LINKS_SAVE)) {
        if (capacity < 1) { return BRIDGE_WHY_INTERNAL; }
        if (len == 2) {
            if (request[1] > ALL_LINKS) { return BRIDGE_WHY_VALUE; }
            settings_t s;
            (void)settings_get(&s);
            s.links = (uint8_t)(SETTINGS_LINKS_SAVED | request[1]);
            const bridge_reason_t why = settings_save(&s);
            if (why != BRIDGE_DONE) { return why; }
            links.mask = request[1];
            for (unsigned i = 0; i < LINK_COUNT; ++i) {
                if ((links.mask & (1u << i)) == 0u) { links.pending[i] = 0; }
            }
        }
        out[0] = links.mask;
        *out_len = 1;
        return BRIDGE_DONE;
    }
    /* 每个位置上的模型的配音：04 读，05 加整张表保存，只在松力时（needs）。 */
    if ((len == 1 && request[0] == SOUND_CUES_READ) || (len == 1u + MOTION_CUES_BYTES && request[0] == SOUND_CUES_SAVE)) {
        if (capacity < BRIDGE_SOUND_CUES_SIZE) { return BRIDGE_WHY_INTERNAL; }
        if (len != 1) {
            if (!actions_cues_ok(request + 1)) { return BRIDGE_WHY_VALUE; }
            const bridge_reason_t why = actions_save_cues(request + 1);
            if (why != BRIDGE_DONE) { return why; }
        }
        actions_cues_reply(out);
        *out_len = BRIDGE_SOUND_CUES_SIZE;
        return BRIDGE_DONE;
    }
    if ((len == 1 && request[0] == SOUND_SETTINGS_READ) || (len == 3 && request[0] == SOUND_SETTINGS_SAVE)) {
        if (capacity < 2) { return BRIDGE_WHY_INTERNAL; }
        if (len == 3) {
            if (request[1] > 1 || request[2] > 30) { return BRIDGE_WHY_VALUE; }
            settings_t s;
            (void)settings_get(&s);
            s.sound = request[1] ? SETTINGS_SOUND_ON : SETTINGS_SOUND_OFF;
            s.volume = request[2];
            bridge_reason_t why = settings_save(&s);
            if (why != BRIDGE_DONE) { return why; }
            cue.enabled = request[1] != 0;
            cue.volume = request[2];
            cancel_cue();
        }
        out[0] = cue.enabled;
        out[1] = cue.volume;
        *out_len = 2;
        return BRIDGE_DONE;
    }
    if (len != 0u && len != AUDIO_REQUEST_SIZE) { return BRIDGE_WHY_MALFORMED; }
    if (len != 0u && (request[3] & ~AUDIO_FLAGS) != 0u) { return BRIDGE_WHY_VALUE; }
    if (len != 0u) {
        uint8_t frame[AUDIO_FRAME_MAX];
        const uint16_t parameter = (uint16_t)(request[1] | (uint16_t)request[2] << 8);
        const size_t n = audio_frame(request[0], parameter, request[3], frame);
        if (!io.audio_send(frame, n, (request[3] & AUDIO_FLAG_R7) != 0u)) { return BRIDGE_WHY_SOUND_FULL; }
    }
    if (len == 4 && (request[0] == 0x16 || request[0] == 0x0f || request[0] == 0x03)) {
        cue.pending = 0;
        cue.panic_phase = 0;
        cue.panic_muted = cue.struggle.latched;
        cue.fault_alert = 0;
        cue.playing = 0;
        clear_link_notices();
    }
    *out_len = io.audio_take(out, capacity);
    return BRIDGE_DONE;
}

void sound_init(const sound_io_t *board, const walker_t *w)
{
    io = *board;
    walker = w;
    dfu_pending = false;
    memset(&cue, 0, sizeof(cue));
    settings_t s;
    (void)settings_get(&s);
    /* 没存过（或者 1、2 这两个不用的值）：配音关，音量 SETTINGS_SOUND_VOLUME。 */
    const bool saved = (s.sound == SETTINGS_SOUND_OFF || s.sound == SETTINGS_SOUND_ON) && s.volume <= 30;
    cue.volume = saved ? s.volume : SETTINGS_SOUND_VOLUME;
    cue.enabled = saved && s.sound == SETTINGS_SOUND_ON;
    memset(&links, 0, sizeof(links));
    links.mask = s.links & SETTINGS_LINKS_SAVED ? s.links & ALL_LINKS : ALL_LINKS;
    links.sent_at = io.millis();
    links.wait_ms = 600u;
}

/* 手机那个口发出了一条回复：蓝牙芯片不说连没连上，就按最近有没有回复算。 */
void sound_phone_replied(void)
{
    links.phone_seen = true;
    links.phone_seen_at = io.millis();
}

void sound_dfu_pending(void) { dfu_pending = true; }
