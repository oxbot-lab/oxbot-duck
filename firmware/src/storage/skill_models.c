#include "skill_models.h"

#include "actions.h"

#include <string.h>

/* 片外 Flash 里放走路状态机的模型的位置：位置 0 是走路模型，
 * 别的位置放动作，哪个动作放哪格都行；每个模型怎么跑写在它的文件头里。STATUS 按位置的顺序报
 * 每格的状态；MODELS 报所问位置的模型。 */
#define WALK_SLOT WALKER_WALK_SLOT
#define STORED_MODELS WALKER_SLOTS
enum {
    STORED_NONE = 0, STORED_READY = 1, STORED_NO_SRAM = 2, STORED_SELFTEST_FAILED = 3,
    STORED_BAD_FILE = 4, STORED_NO_FLASH = 5
};

/* 片外 Flash 一个位置里放的模型，和检查它得到的结果。 */
typedef struct {
    uint8_t status;            /* STORED_* */
    float selftest_error;      /* rad；负数：没跑或者失败 */
    uint32_t crc;              /* 自检用的那个文件的数据 CRC-32 */
    uint32_t network;          /* 网络的指纹（文件头里 ONNX sha256 的前 4 字节）：它的设置按这个认 */
    walker_params_t params;    /* 它的文件头里的参数 */
    policy_model_t model;      /* 绑在模型缓冲区上：缓冲区里放着这个位置时才能跑 */
    policy_selftest_t selftest;
} stored_model_t;

/* 只有一块模型缓冲区。平时放走路模型，开机时从片外 Flash 读进来；做动作时把动作的
 * 模型读进来盖掉它，接着走之前再把走路模型读回来（走路状态机来要，skill_models_prepare），
 * 松力时则由存储在后台读回。下标是位置。 */
static model_store_t models;
static stored_model_t stored[STORED_MODELS];
/* 走路模型最近一次自检里每次推理用的 CPU 周期数（DEBUG）；0：没跑过。 */
static uint32_t walk_selftest_cycles;
static uint8_t *arena; /* NULL：没有给它的 SRAM */
static size_t arena_bytes;
static walker_t *walker; /* skill_models_attach 以后才有 */
static uint32_t cycles_per_us; /* MODELS 报的是微秒 */

/* 模型缓冲区里放的是这个位置检查过的那个文件，也就是自检用的那个。 */
static bool arena_holds(uint8_t slot)
{
    return models.resident_slot == slot && model_store_holds(&models) &&
           model_store_resident(&models)->payload_crc == stored[slot].crc;
}

/* 各个位置的开关：这个位置上的模型的（actions.h），交给走路状态机。 */
static void offer_channels(void)
{
    uint8_t channel[WALKER_SLOTS];
    actions_channels(channel);
    (void)walker_set_channels(walker, channel); /* actions_channels 给的总是说得通 */
}

/* 一个位置的模型通过了检查，才连同它的参数交给走路状态机。走路模型没有：不能启动
 * （walker_can_start）。哪个位置装着哪个网络交给动作的设置（有文件头的都算），开关跟着重算。 */
static void offer_models(void)
{
    uint32_t network[STORED_MODELS];
    for (unsigned i = 0; i < STORED_MODELS; ++i) {
        const bool ready = stored[i].status == STORED_READY;
        walker->model[i] = ready ? &stored[i].model : NULL;
        if (ready) { walker_action_make(&walker->action[i], &stored[i].params); }
        const bool has = stored[i].status == STORED_READY || stored[i].status == STORED_SELFTEST_FAILED;
        network[i] = has ? stored[i].network : 0u;
    }
    actions_set_models(network);
    offer_channels();
}

/* 模型每次用都要读进模型缓冲区，除非缓冲区里已经是它（走路模型大多数时候是）：现在这种大小的
 * 模型约 75 ms（读加 CRC-32），这段时间舵机保持最后的目标，站起、起身之前则是松着力。 */
const policy_model_t *skill_models_prepare(void *user, const policy_model_t *wanted)
{
    (void)user;
    for (uint8_t slot = 0; slot < STORED_MODELS; ++slot) {
        if (wanted != &stored[slot].model) { continue; }
        if (stored[slot].status != STORED_READY) { return NULL; }
        if (!arena_holds(slot)) {
            model_store_switch(&models, slot);
            (void)model_store_load(&models);
        }
        return arena_holds(slot) ? wanted : NULL;
    }
    return NULL;
}

/* 位置 0 只收走路模型（指令是摇杆），别的位置只收动作。 */
static bool command_fits(uint8_t slot, uint8_t command)
{
    return (slot == WALK_SLOT) == (command == WALKER_COMMAND_STICKS);
}

/* 常驻位置读进模型缓冲区以后（model_store_load 或者 COMMIT 的结果）：在那里绑上它的模型，
 * 跑文件自带的自检。 */
static void check_loaded(uint8_t slot, model_result_t loaded)
{
    stored_model_t *m = &stored[slot];
    m->selftest_error = -1.0f;
    const model_header_t *h = model_store_resident(&models);
    if (loaded == MODEL_EMPTY) {
        m->status = STORED_NONE;
    } else if (loaded == MODEL_NO_CHIP || loaded == MODEL_SPI_ERROR || loaded == MODEL_TIMEOUT) {
        m->status = STORED_NO_FLASH;
    } else if (loaded != MODEL_OK || h == NULL || !command_fits(slot, h->params.command) ||
               !model_bind(h, arena, arena_bytes, &m->model, &m->selftest)) {
        m->status = STORED_BAD_FILE;
    } else {
        const uint32_t c0 = models.io.cycles(models.io.user);
        m->selftest_error = policy_selftest(&m->model, &m->selftest);
        if (slot == WALK_SLOT) { walk_selftest_cycles = (models.io.cycles(models.io.user) - c0) / m->selftest.count; }
        m->status = m->selftest_error >= 0.0f && m->selftest_error <= POLICY_SELFTEST_MAX_ERROR ? STORED_READY
                                                                                                  : STORED_SELFTEST_FAILED;
        m->crc = h->payload_crc;
        m->network = h->onnx_sha_prefix != 0u ? h->onnx_sha_prefix : h->payload_crc;
        m->params = h->params;
    }
    if (slot == WALK_SLOT && m->status != STORED_READY) { walk_selftest_cycles = 0u; }
}

/* 把一个位置读进模型缓冲区并检查；之后常驻的又是走路位置（走路状态机来要时读回，
 * 或者松力时在后台读回）。芯片上没有的位置是空的。 */
static void check_slot(uint8_t slot)
{
    if (models.chip && slot >= models.slots) {
        stored[slot].status = STORED_NONE;
        return;
    }
    model_store_switch(&models, slot);
    check_loaded(slot, model_store_load(&models));
    model_store_switch(&models, WALK_SLOT);
}

void skill_models_boot(const ext_flash_io_t *io, uint8_t *buffer, size_t buffer_bytes, uint32_t cpu_cycles_per_us)
{
    arena = buffer;
    arena_bytes = buffer_bytes;
    cycles_per_us = cpu_cycles_per_us;
    for (unsigned i = 0; i < STORED_MODELS; ++i) { stored[i] = (stored_model_t){.selftest_error = -1.0f}; }
    model_store_init(&models, io, arena, arena_bytes, WALK_SLOT);
    if (arena == NULL) {
        for (unsigned i = 0; i < STORED_MODELS; ++i) { stored[i].status = STORED_NO_SRAM; }
        return;
    }
    for (uint8_t slot = 1u; slot < STORED_MODELS; ++slot) { check_slot(slot); }
    /* 放在最后，这样模型缓冲区里留下的是走路模型（MODELS 里最近一次读进来用的时间也是它的）。 */
    check_loaded(WALK_SLOT, model_store_load(&models));
}

static uint8_t ch_number(uint8_t index) { return index == WALKER_NO_CHANNEL ? 0u : (uint8_t)(index + 1u); }

void skill_models_attach(walker_t *w)
{
    walker = w;
    offer_models();
}

void skill_models_poll(void)
{
    /* 模型缓冲区平时放走路模型，做动作时除外：动作从读进自己的模型到做完一直占着它。
     * 走路状态机接着走之前会让走路模型读回来；后台读只在松力时做（以停止结束的动作、上传），
     * 上着力时从不做。 */
    if (!walker_holds_model(walker)) { model_store_switch(&models, WALK_SLOT); }
    model_store_poll(&models, !walker_owns_bus(walker));
}

void skill_models_status(status_board_t *board)
{
    _Static_assert(STORED_MODELS == BRIDGE_STATUS_MODELS, "STATUS has one byte for each stored model, in slot order");
    for (unsigned slot = 0; slot < STORED_MODELS; ++slot) { board->model_status[slot] = stored[slot].status; }
    board->selftest_error = stored[WALK_SLOT].selftest_error;
    board->selftest_cycles = walk_selftest_cycles;
}

model_store_t *skill_models_store(void)
{
    return &models;
}

/* SWITCHES（docs/protocol.md）：每个位置正在用的开关的通道和允许用的通道。开关是这个位置上的模型的
 * ：空位置是 0。带 WALKER_SLOTS 个字节（每个位置的通道，写成 CH 编号，0 是没有开关）
 * 就给这些位置上的模型保存并启用它们，只在松力时（host.c 的 needs 查过了）。 */
bridge_reason_t skill_models_switches(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                      size_t capacity, size_t *out_len)
{
    (void)user;
    *out_len = 0u;
    if (capacity < BRIDGE_SWITCHES_SIZE) { return BRIDGE_WHY_INTERNAL; }
    if (len == WALKER_SLOTS) {
        const bridge_reason_t why = actions_save_channels(request);
        if (why != BRIDGE_DONE) { return why; } /* 什么都没存，正在用的通道不变 */
        offer_channels();
    } else if (len != 0u) {
        return BRIDGE_WHY_MALFORMED;
    }
    uint16_t allowed = 0u;
    for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { allowed |= (uint16_t)(walker_switch_channel_ok(i) ? 1u << i : 0u); }
    out[0] = BRIDGE_SWITCHES_VERSION;
    out[1] = actions_source();
    for (unsigned s = 0; s < WALKER_SLOTS; ++s) { out[2 + s] = ch_number(walker->channel[s]); }
    out[2 + WALKER_SLOTS] = (uint8_t)allowed;
    out[3 + WALKER_SLOTS] = (uint8_t)(allowed >> 8);
    *out_len = BRIDGE_SWITCHES_SIZE;
    return BRIDGE_DONE;
}
_Static_assert(4u + WALKER_SLOTS == BRIDGE_SWITCHES_SIZE, "SWITCHES layout");

/* MODELS 回复里这个位置的模型，和别的部分一样是小端：先是它的自检误差，然后是它的
 * 计数（walker.t.slot）：要用的次数、要用时没准备好的次数、做完交回走路的次数、到时长还倾斜着
 * 的次数，以及最近一次使用的准备时间（微秒）。它的状态在 STATUS 里。 */
static void put_model(uint8_t *x, uint8_t slot)
{
    const walker_slot_stats_t *st = &walker->t.slot[slot];
    const uint32_t counts[5] = {st->loads, st->load_failures, st->done, st->timeouts,
                                cycles_per_us != 0u ? st->load_cycles / cycles_per_us : 0u};
    memcpy(x, &stored[slot].selftest_error, sizeof(float));
    for (unsigned i = 0u; i < 5u; ++i) {
        for (unsigned b = 0u; b < 4u; ++b) { x[4u + 4u * i + b] = (uint8_t)(counts[i] >> (8u * b)); }
    }
}
_Static_assert(4u + 4u * 5u == MODEL_INFO_SKILL_BYTES, "MODELS: the slot's model");

/* MODELS（docs/protocol.md）：片外 Flash 的一个位置里放着什么，上传，清空。上传和清空只在松力时
 * 做（host.c 的 needs 查过了）：COMMIT 时要把文件读回模型缓冲区。位置 0 只收走路模型，别的只收动作；往一个位置上传，原来
 * 的模型就没有了，直到 COMMIT 检查过新的那个（走路模型的位置：这期间不能启动）。 */
bridge_reason_t skill_models_request(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                     size_t capacity, size_t *out_len)
{
    (void)user;
    *out_len = 0u;
    if (len == 0u) { return BRIDGE_WHY_MALFORMED; }
    const uint8_t command = request[0];
    if (command > MODELS_CLEAR) { return BRIDGE_WHY_MALFORMED; }
    uint8_t slot = models.upload_slot;
    model_result_t r = MODEL_OK;
    switch (command) {
    case MODELS_READ:
        if (len != 2u) { return BRIDGE_WHY_MALFORMED; }
        slot = request[1];
        break;
    case MODELS_BEGIN: {
        if (len != 2u + MODEL_HEADER_BYTES) { return BRIDGE_WHY_MALFORMED; }
        slot = request[1];
        model_header_t h;
        if (slot < STORED_MODELS && model_header_parse(request + 2, &h) == MODEL_OK && !command_fits(slot, h.params.command)) {
            return BRIDGE_WHY_MODEL_KIND;
        }
        r = model_store_begin(&models, slot, request + 2);
        if (slot < STORED_MODELS && (r == MODEL_OK || r == MODEL_SPI_ERROR)) { /* 从现在起这个位置可能已经被擦除 */
            stored[slot].status = STORED_NONE;
            stored[slot].selftest_error = -1.0f;
            offer_models();
        }
        break;
    }
    case MODELS_WRITE: {
        if (len < 6u) { return BRIDGE_WHY_MALFORMED; }
        const uint32_t offset = (uint32_t)request[1] | (uint32_t)request[2] << 8 | (uint32_t)request[3] << 16 |
                                (uint32_t)request[4] << 24;
        r = model_store_write(&models, offset, request + 5, len - 5u);
        break;
    }
    case MODELS_COMMIT:
        if (len != 1u) { return BRIDGE_WHY_MALFORMED; }
        r = model_store_commit(&models);
        if (r == MODEL_OK && slot == WALK_SLOT) {
            check_loaded(WALK_SLOT, r); /* COMMIT 以后常驻的就是它 */
        } else if (r == MODEL_OK && slot < STORED_MODELS) {
            check_slot(slot); /* 再多约 75 ms，松着力 */
        }
        offer_models();
        break;
    case MODELS_CLEAR:
        if (len != 2u) { return BRIDGE_WHY_MALFORMED; }
        slot = request[1];
        r = model_store_clear(&models, slot);
        if (slot < STORED_MODELS && (r == MODEL_OK || r == MODEL_SPI_ERROR || r == MODEL_TIMEOUT)) {
            stored[slot].status = STORED_NONE; /* 可能已经擦了 */
            stored[slot].selftest_error = -1.0f;
            if (slot == WALK_SLOT) { walk_selftest_cycles = 0u; }
            offer_models();
        }
        break;
    default:
        return BRIDGE_WHY_MALFORMED;
    }
    /* 没做成的一步是一次失败，不是一条说它没做成的回复：这个位置的信息再发一次
     * READ 就有。 */
    const bridge_reason_t why = model_store_why(r);
    if (why != BRIDGE_DONE) { return why; }
    if (model_store_info(&models, slot, cycles_per_us, out, capacity) != MODEL_INFO_SIZE || capacity < MODEL_INFO_SIZE) {
        return BRIDGE_WHY_INTERNAL;
    }
    if (slot < STORED_MODELS) { put_model(out + MODEL_INFO_SKILL, slot); } /* 别的位置：没有模型，是 0 */
    *out_len = MODEL_INFO_SIZE;
    return BRIDGE_DONE;
}
