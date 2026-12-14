#include "actions.h"

#include "factory_audio_ids.h"
#include "settings.h"

#include <string.h>

/* 每个动作自己的设置：开关通道、配音，按模型（网络的指纹）存，不按位置。片外 Flash 里
 * 动作设置那份日志的最后一条好的记录：DOAC、长度（u16）、版本、ACTIONS_MAX 条，每条是模型的指纹
 * （u32，0 是空条目）、开关（CH 编号，0 是没有）、5 个时刻各 3 个曲目号；最后是 CRC-32。
 * 一条记录占两页。 */
#define RECORD_VERSION 2u
#define R_LENGTH 4u
#define R_VERSION 6u
#define R_TABLE 7u
#define ENTRY_BYTES (4u + 1u + MOTION_CUE_MOMENTS * MOTION_CUE_TRACKS)
#define R_CRC (R_TABLE + ACTIONS_MAX * ENTRY_BYTES)
#define RECORD_BYTES (R_CRC + 4u)
_Static_assert(RECORD_BYTES <= MODEL_ACTIONS_RECORD_MAX, "the table is one record");

typedef struct {
    uint32_t model;                                     /* 网络的指纹；0：空条目 */
    uint8_t channel;                                    /* CH 编号，0 是没有开关 */
    uint8_t cue[MOTION_CUE_MOMENTS][MOTION_CUE_TRACKS]; /* 曲目号，不是 0 的在前面 */
} entry_t;

static model_store_t *store; /* NULL：存不了 */
static entry_t table[ACTIONS_MAX];
static uint32_t slot_model[WALKER_SLOTS];
static uint8_t source; /* SETTINGS_FROM_* */
static uint32_t changes;

static uint32_t get32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static void put32(uint8_t *p, uint32_t v) { for (unsigned i = 0; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); } }

static const entry_t *find(const entry_t *t, uint32_t model)
{
    for (unsigned i = 0; model != 0u && i < ACTIONS_MAX; ++i) {
        if (t[i].model == model) { return &t[i]; }
    }
    return NULL;
}

/* 这个位置上的模型的设置；空位置、走路模型、没设过的是 NULL。 */
static const entry_t *of_slot(unsigned slot)
{
    return slot == WALKER_WALK_SLOT || slot >= WALKER_SLOTS ? NULL : find(table, slot_model[slot]);
}

static bool installed(uint32_t model)
{
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
        if (slot_model[s] == model) { return true; }
    }
    return false;
}

static bool channel_ok(uint8_t ch) { return ch == 0u || (ch <= WALKER_CHANNELS && walker_switch_channel_ok(ch - 1u)); }

/* 叫声的曲目号，不是提示语音（factory_audio_ids.h）。 */
static bool is_call(uint8_t track) { return track <= SOUND_TRACKS && (sound_call_bits[track / 8u] >> (track % 8u) & 1u); }

/* 一个时刻的几个曲目号：都是叫声、不重复，0 只在后面。 */
static bool moment_ok(const uint8_t t[MOTION_CUE_TRACKS])
{
    for (unsigned i = 0; i < MOTION_CUE_TRACKS; ++i) {
        if (t[i] == 0u) {
            for (unsigned j = i + 1u; j < MOTION_CUE_TRACKS; ++j) {
                if (t[j] != 0u) { return false; }
            }
            return true;
        }
        if (!is_call(t[i])) { return false; }
        for (unsigned j = 0; j < i; ++j) {
            if (t[j] == t[i]) { return false; }
        }
    }
    return true;
}

static bool entry_ok(const entry_t *e)
{
    if (!channel_ok(e->channel)) { return false; }
    for (unsigned m = 0; m < MOTION_CUE_MOMENTS; ++m) {
        if (!moment_ok(e->cue[m])) { return false; }
    }
    return true;
}

void actions_boot(model_store_t *s)
{
    store = s;
    memset(table, 0, sizeof(table));
    memset(slot_model, 0, sizeof(slot_model));
    source = SETTINGS_FROM_DEFAULT;
    ++changes;
    if (s == NULL) { return; }
    static uint8_t page[MODEL_ACTIONS_RECORD_MAX];
    uint8_t found = MODEL_CALIB_NONE;
    if (model_store_actions_load(s, page, &found) != MODEL_OK) {
        source = SETTINGS_FROM_NO_FLASH;
        return;
    }
    if (found == MODEL_CALIB_NONE) { return; }
    entry_t got[ACTIONS_MAX];
    bool ok = found != MODEL_CALIB_DAMAGED && (page[R_LENGTH] | page[R_LENGTH + 1u] << 8) == RECORD_BYTES &&
              page[R_VERSION] == RECORD_VERSION;
    for (unsigned i = 0; ok && i < ACTIONS_MAX; ++i) {
        const uint8_t *p = page + R_TABLE + ENTRY_BYTES * i;
        got[i].model = get32(p);
        got[i].channel = p[4];
        memcpy(got[i].cue, p + 5, sizeof(got[i].cue));
        ok = entry_ok(&got[i]);
    }
    /* 框对的记录：版本和内容也要说得通，不然当作什么都没存（包括旧版记录） */
    if (ok) { memcpy(table, got, sizeof(table)); }
    source = ok ? SETTINGS_FROM_SAVED : SETTINGS_FROM_DAMAGED;
}

void actions_set_models(const uint32_t model[WALKER_SLOTS])
{
    memcpy(slot_model, model, sizeof(slot_model));
    slot_model[WALKER_WALK_SLOT] = 0u;
    ++changes;
}

uint8_t actions_source(void) { return source; }

uint32_t actions_changes(void) { return changes; }

void actions_channels(uint8_t channel[WALKER_SLOTS])
{
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) { channel[s] = WALKER_NO_CHANNEL; }
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
        const entry_t *e = of_slot(s);
        if (e == NULL || e->channel == 0u) { continue; }
        bool taken = false;
        for (unsigned t = 1u; t < s; ++t) { taken = taken || channel[t] == e->channel - 1u; }
        if (!taken) { channel[s] = (uint8_t)(e->channel - 1u); }
    }
}

/* 放这个模型的设置（channel 小于 0 不改开关，cue NULL 不改配音）：有它的条目就改；没有就占一个空
 * 条目，没有空的就顶掉一个没装着的模型的。设置全空的条目清掉。放不下返回 false。 */
static bool put(entry_t *w, uint32_t model, int channel, const uint8_t *cue)
{
    entry_t *e = NULL, *spare = NULL, *stale = NULL;
    for (unsigned i = 0; i < ACTIONS_MAX; ++i) {
        if (w[i].model == model) {
            e = &w[i];
        } else if (w[i].model == 0u) {
            if (spare == NULL) { spare = &w[i]; }
        } else if (stale == NULL && !installed(w[i].model)) {
            stale = &w[i];
        }
    }
    if (e == NULL) {
        e = spare != NULL ? spare : stale;
        if (e == NULL) { return false; }
        *e = (entry_t){.model = model};
    }
    if (channel >= 0) { e->channel = (uint8_t)channel; }
    if (cue != NULL) { memcpy(e->cue, cue, sizeof(e->cue)); }
    bool empty = e->channel == 0u;
    for (unsigned m = 0; m < MOTION_CUE_MOMENTS; ++m) { empty = empty && e->cue[m][0] == 0u; }
    if (empty) { *e = (entry_t){0}; }
    return true;
}

/* 存一整张表；存成了，正在用的才换成它。 */
static bridge_reason_t save(const entry_t *w)
{
    if (store == NULL) { return BRIDGE_WHY_FLASH; }
    static uint8_t record[RECORD_BYTES];
    memset(record, 0, sizeof(record));
    memcpy(record, "DOAC", 4u);
    record[R_LENGTH] = (uint8_t)RECORD_BYTES;
    record[R_LENGTH + 1u] = (uint8_t)(RECORD_BYTES >> 8);
    record[R_VERSION] = RECORD_VERSION;
    for (unsigned i = 0; i < ACTIONS_MAX; ++i) {
        uint8_t *p = record + R_TABLE + ENTRY_BYTES * i;
        put32(p, w[i].model);
        p[4] = w[i].channel;
        memcpy(p + 5, w[i].cue, sizeof(w[i].cue));
    }
    put32(record + R_CRC, model_crc32(0u, record, R_CRC));
    /* 日志写满了会先擦，不会"存不下" */
    const bridge_reason_t why = model_store_why(model_store_actions_save(store, record, sizeof(record)));
    if (why == BRIDGE_DONE) {
        memcpy(table, w, sizeof(table));
        source = SETTINGS_FROM_SAVED;
        ++changes;
    }
    return why;
}

bool actions_channels_ok(const uint8_t ch[WALKER_SLOTS])
{
    uint8_t index[WALKER_SLOTS];
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) {
        if (ch[s] > WALKER_CHANNELS || (ch[s] != 0u && (s == WALKER_WALK_SLOT || slot_model[s] == 0u))) { return false; }
        index[s] = ch[s] == 0u ? WALKER_NO_CHANNEL : (uint8_t)(ch[s] - 1u);
    }
    return walker_channels_ok(index);
}

/* 两份都是一整张表（ACTIONS_MAX 条），放在静态区：主循环的栈上不放这么大的东西。 */
static entry_t work[ACTIONS_MAX];

bridge_reason_t actions_save_channels(const uint8_t ch[WALKER_SLOTS])
{
    if (!actions_channels_ok(ch)) { return BRIDGE_WHY_VALUE; }
    memcpy(work, table, sizeof(work));
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
        if (slot_model[s] != 0u && !put(work, slot_model[s], ch[s], NULL)) { return BRIDGE_WHY_INTERNAL; }
    }
    return save(work);
}

unsigned actions_cue(unsigned slot, unsigned moment, uint8_t track[MOTION_CUE_TRACKS])
{
    const entry_t *e = of_slot(slot);
    unsigned n = 0;
    for (unsigned i = 0; i < MOTION_CUE_TRACKS; ++i) {
        track[i] = e == NULL || moment >= MOTION_CUE_MOMENTS ? 0u : e->cue[moment][i];
        n += track[i] != 0u;
    }
    return n;
}

void actions_cues_reply(uint8_t out[BRIDGE_SOUND_CUES_SIZE])
{
    out[0] = source;
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) {
        for (unsigned m = 0; m < MOTION_CUE_MOMENTS; ++m) {
            (void)actions_cue(s, m, out + 1u + MOTION_CUE_TRACKS * (MOTION_CUE_MOMENTS * s + m));
        }
    }
}

bool actions_cues_ok(const uint8_t t[MOTION_CUES_BYTES])
{
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) {
        const bool none = s == WALKER_WALK_SLOT || slot_model[s] == 0u;
        for (unsigned m = 0; m < MOTION_CUE_MOMENTS; ++m) {
            const uint8_t *c = t + MOTION_CUE_TRACKS * (MOTION_CUE_MOMENTS * s + m);
            if (!moment_ok(c) || (none && c[0] != 0u)) { return false; }
        }
    }
    return true;
}

bridge_reason_t actions_save_cues(const uint8_t t[MOTION_CUES_BYTES])
{
    if (!actions_cues_ok(t)) { return BRIDGE_WHY_VALUE; }
    memcpy(work, table, sizeof(work));
    for (unsigned s = 1u; s < WALKER_SLOTS; ++s) {
        const uint8_t *cue = t + MOTION_CUE_TRACKS * MOTION_CUE_MOMENTS * s;
        if (slot_model[s] != 0u && !put(work, slot_model[s], -1, cue)) { return BRIDGE_WHY_INTERNAL; }
    }
    return save(work);
}
