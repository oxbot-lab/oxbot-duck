#include "model_store.h"
#include <string.h>

/* W25Q64JV 的命令；都走普通 SPI，板子出得了的时钟频率都能用。 */
#define CMD_WRITE_ENABLE 0x06u
#define CMD_READ_STATUS1 0x05u
#define CMD_PAGE_PROGRAM 0x02u
#define CMD_BLOCK_ERASE 0xd8u /* 64 KiB */
#define CMD_SECTOR_ERASE 0x20u /* 4 KiB */
#define CMD_FAST_READ 0x0bu   /* 地址后面跟一个 dummy 字节 */
#define CMD_JEDEC_ID 0x9fu
#define STATUS_BUSY 0x01u

/* 文件头的排法（docs/protocol.md） */
static const uint8_t MAGIC[4] = {'D', 'O', 'M', 'F'};
#define H_VERSION 4u
#define H_SIZE 6u
#define H_COMMAND 8u
#define H_WEIGHTS 9u
#define H_SELFTEST 10u
#define H_PAYLOAD 12u
#define H_PAYLOAD_CRC 16u
#define H_SHA 20u
#define H_LAYERS 24u
#define H_NAME 56u
#define H_TRIGGER 88u   /* 88..107：模型的参数 */
#define H_FLAGS 89u
#define H_TILT 90u
#define H_ZERO 91u      /* 是 0：以前是配哪组声音，现在配音是板上的设置 */
#define H_STEPS 92u
#define H_MIN_STEPS 94u
#define H_PHASE_STEPS 96u
#define H_MOUTH_STEPS 98u
#define H_LEG_ALPHA 100u
#define H_HEAD_ALPHA 104u
#define H_SPARE 108u    /* 108..123 是 0 */
#define H_CRC 124u

static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t get32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { for (unsigned i = 0; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); } }
static float getf(const uint8_t *p) { const uint32_t u = get32(p); float f; memcpy(&f, &u, 4u); return f; }
static void putf(uint8_t *p, float f) { uint32_t u; memcpy(&u, &f, 4u); put32(p, u); }
static size_t min_size(size_t a, size_t b) { return a < b ? a : b; }
static size_t align16(size_t n) { return (n + 15u) & ~(size_t)15u; }

uint32_t model_crc32(uint32_t crc, const uint8_t *p, size_t len)
{
    static uint32_t table[256];
    if (table[1] == 0u) {
        for (uint32_t i = 0; i < 256u; ++i) {
            uint32_t c = i;
            for (unsigned k = 0; k < 8u; ++k) { c = (c & 1u) != 0u ? 0xedb88320u ^ (c >> 1) : c >> 1; }
            table[i] = c;
        }
    }
    crc = ~crc;
    for (size_t i = 0; i < len; ++i) { crc = table[(crc ^ p[i]) & 0xffu] ^ (crc >> 8); }
    return ~crc;
}

/* 按文件头得到的模型大小和权重格式，不带数组。 */
static policy_model_t dims_of(const model_header_t *h)
{
    policy_model_t m;
    memset(&m, 0, sizeof(m));
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        m.layer[k].in = h->layer[k].in;
        m.layer[k].out = h->layer[k].out;
        m.layer[k].stride = h->layer[k].stride;
        m.layer[k].group = h->layer[k].group;
    }
    m.weights = h->weights;
    m.onnx_sha_prefix = h->onnx_sha_prefix;
    return m;
}
static size_t obs_bytes(uint16_t count) { return align16((size_t)count * POLICY_OBS * sizeof(float)); }
static size_t action_bytes(uint16_t count) { return align16((size_t)count * POLICY_ACTIONS * sizeof(float)); }

/* 平滑系数：0 <= alpha < 1（NaN 不算）。 */
static bool alpha_ok(float a) { return a >= 0.0f && a < 1.0f; }

/* 模型的参数说得通（docs/protocol.md 的 MODELS）：走路模型的指令是摇杆，只用平滑、倾斜
 * 和摔倒规则；动作要能结束，相位要转得动，按住的指令只给手动的、站好了才结束的动作。 */
static bool params_ok(const walker_params_t *p, const uint8_t raw[MODEL_HEADER_BYTES])
{
    for (unsigned i = H_SPARE; i < H_CRC; ++i) {
        if (raw[i] != 0u) { return false; }
    }
    if (raw[H_ZERO] != 0u || p->command > WALKER_COMMAND_HOLD || p->trigger > WALKER_BY_FALL ||
        (p->flags & ~WALKER_FLAGS) != 0u || p->tilt_deg >= 90u || !alpha_ok(p->leg_alpha) || !alpha_ok(p->head_alpha)) {
        return false;
    }
    const bool stood = (p->flags & WALKER_ENDS_STOOD) != 0u;
    if (p->command == WALKER_COMMAND_STICKS) {
        return p->trigger == WALKER_BY_HAND && (p->flags & ~WALKER_FALL_RULE) == 0u && p->steps == 0u &&
               p->min_steps == 0u && p->phase_steps == 0u && p->mouth_steps == 0u;
    }
    return (p->command == WALKER_COMMAND_PHASE ? p->phase_steps >= 50u : p->phase_steps == 0u) &&
           (p->command != WALKER_COMMAND_HOLD || (p->trigger == WALKER_BY_HAND && stood)) &&
           (p->steps != 0u || stood) && ((p->flags & WALKER_STOOD_KNEES) == 0u || stood) &&
           (stood || p->min_steps == 0u) && (p->steps == 0u || p->min_steps <= p->steps);
}

model_result_t model_header_parse(const uint8_t raw[MODEL_HEADER_BYTES], model_header_t *h)
{
    if (memcmp(raw, MAGIC, sizeof(MAGIC)) != 0) { return MODEL_EMPTY; }
    if (get16(raw + H_VERSION) != MODEL_FORMAT_VERSION || get16(raw + H_SIZE) != MODEL_HEADER_BYTES ||
        get32(raw + H_CRC) != model_crc32(0u, raw, H_CRC)) {
        return MODEL_BAD_HEADER;
    }
    model_header_t v;
    memset(&v, 0, sizeof(v));
    v.params.command = raw[H_COMMAND];
    v.params.trigger = raw[H_TRIGGER];
    v.params.flags = raw[H_FLAGS];
    v.params.tilt_deg = raw[H_TILT];
    v.params.steps = get16(raw + H_STEPS);
    v.params.min_steps = get16(raw + H_MIN_STEPS);
    v.params.phase_steps = get16(raw + H_PHASE_STEPS);
    v.params.mouth_steps = get16(raw + H_MOUTH_STEPS);
    v.params.leg_alpha = getf(raw + H_LEG_ALPHA);
    v.params.head_alpha = getf(raw + H_HEAD_ALPHA);
    v.weights = raw[H_WEIGHTS];
    v.selftest_count = get16(raw + H_SELFTEST);
    v.payload_bytes = get32(raw + H_PAYLOAD);
    v.payload_crc = get32(raw + H_PAYLOAD_CRC);
    v.onnx_sha_prefix = get32(raw + H_SHA);
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const uint8_t *l = raw + H_LAYERS + 8u * k;
        v.layer[k].in = get16(l);
        v.layer[k].out = get16(l + 2);
        v.layer[k].stride = get16(l + 4);
        v.layer[k].group = get16(l + 6);
    }
    memcpy(v.name, raw + H_NAME, MODEL_NAME_BYTES);
    const policy_model_t dims = dims_of(&v);
    const size_t arrays = policy_copy_size(&dims);
    if (!params_ok(&v.params, raw) || v.selftest_count == 0u || v.selftest_count > MODEL_MAX_SELFTEST ||
        arrays == 0u || v.payload_bytes != arrays + obs_bytes(v.selftest_count) + action_bytes(v.selftest_count)) {
        return MODEL_BAD_HEADER;
    }
    *h = v;
    return MODEL_OK;
}

bool model_bind(const model_header_t *h, const uint8_t *payload, size_t size, policy_model_t *model,
                policy_selftest_t *selftest)
{
    const policy_model_t dims = dims_of(h);
    const size_t arrays = policy_copy_size(&dims);
    if (arrays == 0u || size < h->payload_bytes ||
        h->payload_bytes != arrays + obs_bytes(h->selftest_count) + action_bytes(h->selftest_count) ||
        !policy_bind(&dims, payload, arrays, model)) {
        return false;
    }
    selftest->count = h->selftest_count;
    selftest->obs = (const float (*)[POLICY_OBS])(const void *)(payload + arrays);
    selftest->action = (const float (*)[POLICY_ACTIONS])(const void *)(payload + arrays + obs_bytes(h->selftest_count));
    return true;
}

/* Flash 的收发 ------------------------------------------------------------- */

static uint32_t slot_address(uint8_t slot) { return (uint32_t)slot * MODEL_SLOT_BYTES; }

static bool simple(model_store_t *s, uint8_t op, uint8_t *rx, size_t len)
{
    return s->io.transfer(s->io.user, &op, 1u, NULL, rx, len);
}
static bool addressed(model_store_t *s, uint8_t op, uint32_t address, const uint8_t *tx, uint8_t *rx, size_t len)
{
    const uint8_t cmd[5] = {op, (uint8_t)(address >> 16), (uint8_t)(address >> 8), (uint8_t)address, 0u};
    return s->io.transfer(s->io.user, cmd, op == CMD_FAST_READ ? 5u : 4u, tx, rx, len);
}
static model_result_t read_flash(model_store_t *s, uint32_t address, uint8_t *rx, size_t len)
{
    return addressed(s, CMD_FAST_READ, address, NULL, rx, len) ? MODEL_OK : MODEL_SPI_ERROR;
}
/* 等到芯片不再忙，最多等 limit_ms。 */
static model_result_t wait_ready(model_store_t *s, uint32_t limit_ms)
{
    const uint32_t start = s->io.millis(s->io.user);
    for (;;) {
        uint8_t status = 0u;
        if (!simple(s, CMD_READ_STATUS1, &status, 1u)) { return MODEL_SPI_ERROR; }
        if ((status & STATUS_BUSY) == 0u) { return MODEL_OK; }
        if ((uint32_t)(s->io.millis(s->io.user) - start) >= limit_ms) { return MODEL_TIMEOUT; }
        if (s->io.waiting != NULL) { s->io.waiting(s->io.user); }
    }
}

/* 写入一页并等它写完：最多几毫秒。 */
static model_result_t program(model_store_t *s, uint32_t address, const uint8_t *data, size_t len)
{
    if (!simple(s, CMD_WRITE_ENABLE, NULL, 0u) || !addressed(s, CMD_PAGE_PROGRAM, address, data, NULL, len)) {
        return MODEL_SPI_ERROR;
    }
    return wait_ready(s, MODEL_PROGRAM_LIMIT_MS);
}

/* 一个位置的文件头：芯片在擦除、或者后台读占着总线时是 BUSY。 */
static model_result_t read_header(model_store_t *s, uint8_t slot, model_header_t *h)
{
    if (!s->chip) { return MODEL_NO_CHIP; }
    if (slot >= s->slots) { return MODEL_NO_SLOT; }
    if (s->upload == MODEL_UPLOAD_ERASING || s->holds == MODEL_HOLDS_READING) { return MODEL_BUSY; }
    uint8_t raw[MODEL_HEADER_BYTES];
    if (read_flash(s, slot_address(slot), raw, sizeof(raw)) != MODEL_OK) { return MODEL_SPI_ERROR; }
    return model_header_parse(raw, h);
}

/* 存储 --------------------------------------------------------------------- */

void model_store_init(model_store_t *s, const ext_flash_io_t *io, uint8_t *buffer, size_t capacity,
                      uint8_t resident_slot)
{
    memset(s, 0, sizeof(*s));
    s->io = *io;
    s->buffer = buffer;
    s->capacity = buffer != NULL ? capacity : 0u;
    s->resident_slot = resident_slot;
    uint8_t id[3] = {0u, 0u, 0u};
    /* JEDEC 的容量字节：容量（字节数）的 log2（0x17 = 8 MiB）。时钟快得板子跟不上时，
     * ID 会错位，这里也通不过。 */
    s->chip = simple(s, CMD_JEDEC_ID, id, sizeof(id)) && id[0] != 0x00u && id[0] != 0xffu && id[2] >= 16u && id[2] <= 31u;
    memcpy(s->jedec, id, sizeof(id));
    s->calib.pages = 1u;
    s->actions.pages = MODEL_ACTIONS_PAGES;
    if (s->chip) {
        const uint64_t bytes = (uint64_t)1u << id[2];
        /* 在设置、标定、动作设置三个扇区下面；个数和只有设置扇区时一样。 */
        const uint32_t slots = (uint32_t)((bytes - 3u * EXT_FLASH_SECTOR) / MODEL_SLOT_BYTES);
        s->slots = (uint8_t)(slots < MODEL_SLOTS ? slots : MODEL_SLOTS);
        s->settings_address = (uint32_t)(bytes - EXT_FLASH_SECTOR);
        s->calib.address = (uint32_t)(bytes - 2u * EXT_FLASH_SECTOR);
        s->actions.address = (uint32_t)(bytes - 3u * EXT_FLASH_SECTOR);
    }
}

model_result_t model_store_load(model_store_t *s)
{
    model_store_release(s);
    s->resident_known = s->resident_unread = false;
    model_header_t h;
    model_result_t r = read_header(s, s->resident_slot, &h);
    if (r == MODEL_OK && h.payload_bytes > s->capacity) { r = MODEL_TOO_LARGE; }
    if (r == MODEL_OK) {
        const uint32_t c0 = s->io.cycles(s->io.user);
        r = read_flash(s, slot_address(s->resident_slot) + MODEL_PAYLOAD_OFFSET, s->buffer, h.payload_bytes);
        if (r == MODEL_OK && model_crc32(0u, s->buffer, h.payload_bytes) != h.payload_crc) { r = MODEL_CRC_MISMATCH; }
        s->load_cycles = s->io.cycles(s->io.user) - c0;
    }
    if (r == MODEL_EMPTY) { return r; }
    if (r != MODEL_OK) { ++s->load_failures; return r; }
    s->resident = h;
    s->resident_known = true;
    s->holds = MODEL_HOLDS_LOADED;
    ++s->loads;
    return MODEL_OK;
}

const model_header_t *model_store_resident(const model_store_t *s) { return s->resident_known ? &s->resident : NULL; }

bool model_store_holds(const model_store_t *s) { return s->resident_known && s->holds == MODEL_HOLDS_LOADED; }

void model_store_release(model_store_t *s)
{
    if (s->holds == MODEL_HOLDS_READING) { s->io.read_stop(s->io.user); }
    s->holds = MODEL_HOLDS_NOTHING;
    s->retry_wait = false;
}

void model_store_switch(model_store_t *s, uint8_t slot)
{
    if (slot == s->resident_slot) { return; }
    model_store_release(s);
    s->resident_slot = slot;
    s->resident_known = false;
    s->resident_unread = true;
}

/* 上传结束，结果是 r。 */
static void upload_end(model_store_t *s, model_result_t r)
{
    if (s->upload == MODEL_UPLOAD_ERASING) { /* 擦除失败了：原因在 MODELS 的进度里 */
        s->erase = BRIDGE_PROGRESS_FAILED;
        s->erase_result = (uint8_t)r;
    }
    s->upload = MODEL_UPLOAD_IDLE;
    s->upload_result = (uint8_t)r;
}

static void erase_step(model_store_t *s, uint32_t now)
{
    if (s->erase_waiting) {
        uint8_t status = 0u;
        if (!simple(s, CMD_READ_STATUS1, &status, 1u)) { upload_end(s, MODEL_SPI_ERROR); return; }
        if ((status & STATUS_BUSY) != 0u) {
            if ((uint32_t)(now - s->erase_started_ms) >= MODEL_ERASE_LIMIT_MS) { upload_end(s, MODEL_TIMEOUT); }
            return;
        }
        s->erase_waiting = false;
    }
    if (s->erased >= s->blocks) {
        s->upload = MODEL_UPLOAD_WRITING;
        s->erase = BRIDGE_PROGRESS_DONE;
        return;
    }
    const uint32_t address = slot_address(s->upload_slot) + (uint32_t)s->erased * EXT_FLASH_BLOCK;
    if (!simple(s, CMD_WRITE_ENABLE, NULL, 0u) || !addressed(s, CMD_BLOCK_ERASE, address, NULL, NULL, 0u)) {
        upload_end(s, MODEL_SPI_ERROR);
        return;
    }
    ++s->erased;
    s->erase_waiting = true;
    s->erase_started_ms = now;
}

static void reload_failed(model_store_t *s, uint32_t now)
{
    s->holds = MODEL_HOLDS_NOTHING;
    ++s->load_failures;
    s->retry_wait = true;
    s->retry_at_ms = now + MODEL_RETRY_MS;
}

void model_store_poll(model_store_t *s, bool reload_allowed)
{
    const uint32_t now = s->io.millis(s->io.user);
    if (s->upload == MODEL_UPLOAD_ERASING) {
        erase_step(s, now);
        return;
    }
    const size_t len = s->resident.payload_bytes;
    switch (s->holds) {
    case MODEL_HOLDS_READING: {
        const int done = s->io.read_poll(s->io.user);
        if (done == 0) { return; }
        if (done < 0) { reload_failed(s, now); return; }
        s->holds = MODEL_HOLDS_CHECKING;
        s->checked = 0u;
        s->crc = 0u;
        return;
    }
    case MODEL_HOLDS_CHECKING: {
        /* 分段算，这样核对不会耽误走路的任何一拍。 */
        const size_t n = min_size(MODEL_CRC_CHUNK, len - s->checked);
        s->crc = model_crc32(s->crc, s->buffer + s->checked, n);
        s->checked += n;
        if (s->checked < len) { return; }
        if (s->crc != s->resident.payload_crc) { reload_failed(s, now); return; }
        s->holds = MODEL_HOLDS_LOADED;
        s->load_cycles = s->io.cycles(s->io.user) - s->read_started_cycles;
        ++s->loads;
        return;
    }
    case MODEL_HOLDS_NOTHING: {
        if (!reload_allowed || (s->retry_wait && (int32_t)(now - s->retry_at_ms) < 0)) { return; }
        if (s->resident_unread) {
            model_header_t h;
            const model_result_t r = read_header(s, s->resident_slot, &h);
            if (r == MODEL_SPI_ERROR) { reload_failed(s, now); return; }
            s->resident_unread = false; /* 位置是空的或者文件头不对：仍然算不知道 */
            if (r != MODEL_OK || h.payload_bytes > s->capacity) { return; }
            s->resident = h;
            s->resident_known = true;
        }
        if (!s->resident_known) { return; }
        const uint32_t address = slot_address(s->resident_slot) + MODEL_PAYLOAD_OFFSET;
        const uint8_t cmd[5] = {CMD_FAST_READ, (uint8_t)(address >> 16), (uint8_t)(address >> 8), (uint8_t)address, 0u};
        s->read_started_cycles = s->io.cycles(s->io.user);
        if (!s->io.read_start(s->io.user, cmd, sizeof(cmd), s->buffer, s->resident.payload_bytes)) {
            reload_failed(s, now);
            return;
        }
        s->holds = MODEL_HOLDS_READING;
        return;
    }
    default:
        return;
    }
}

model_result_t model_store_begin(model_store_t *s, uint8_t slot, const uint8_t header[MODEL_HEADER_BYTES])
{
    if (!s->chip) { return MODEL_NO_CHIP; }
    if (slot >= s->slots) { return MODEL_NO_SLOT; }
    if (s->upload == MODEL_UPLOAD_ERASING) { return MODEL_BUSY; }
    model_header_t h;
    const model_result_t parsed = model_header_parse(header, &h);
    if (parsed != MODEL_OK) { return MODEL_BAD_HEADER; }
    if (h.payload_bytes > MODEL_SLOT_BYTES - MODEL_PAYLOAD_OFFSET || h.payload_bytes > s->capacity) {
        return MODEL_TOO_LARGE;
    }
    if (s->holds == MODEL_HOLDS_READING) { model_store_release(s); } /* 擦除和写入要用总线 */
    uint8_t status = 0u;
    if (!simple(s, CMD_READ_STATUS1, &status, 1u)) { return MODEL_SPI_ERROR; }
    if ((status & STATUS_BUSY) != 0u) { return MODEL_BUSY; }
    if (slot == s->resident_slot) { /* 要被换掉：到 COMMIT 成功之前都不认它 */
        model_store_release(s);
        s->resident_known = false;
    }
    s->upload_slot = slot;
    memcpy(s->upload_raw, header, MODEL_HEADER_BYTES);
    s->upload_header = h;
    s->written = 0u;
    s->blocks = (uint8_t)((MODEL_PAYLOAD_OFFSET + h.payload_bytes + EXT_FLASH_BLOCK - 1u) / EXT_FLASH_BLOCK);
    s->erased = 0u;
    s->erase_waiting = false;
    s->upload = MODEL_UPLOAD_ERASING;
    s->upload_result = MODEL_OK;
    s->erase = BRIDGE_PROGRESS_RUNNING;
    s->erase_result = MODEL_OK;
    erase_step(s, s->io.millis(s->io.user)); /* 先擦文件头所在的那一块：从现在起这个位置是空的 */
    return (model_result_t)s->upload_result;
}

model_result_t model_store_write(model_store_t *s, uint32_t offset, const uint8_t *data, size_t len)
{
    if (s->upload == MODEL_UPLOAD_ERASING || s->holds == MODEL_HOLDS_READING) { return MODEL_BUSY; }
    const uint32_t total = s->upload_header.payload_bytes;
    if (s->upload != MODEL_UPLOAD_WRITING || len == 0u || len > EXT_FLASH_PAGE || offset % EXT_FLASH_PAGE != 0u ||
        offset > total || len > total - offset || (len < EXT_FLASH_PAGE && offset + len != total)) {
        return MODEL_BAD_STEP;
    }
    if (offset + len == s->written) { return MODEL_OK; } /* 上一页的回复丢了 */
    if (offset != s->written) { return MODEL_BAD_STEP; }
    const model_result_t r = program(s, slot_address(s->upload_slot) + MODEL_PAYLOAD_OFFSET + offset, data, len);
    if (r != MODEL_OK) {
        upload_end(s, r);
        return r;
    }
    s->written += (uint32_t)len;
    return MODEL_OK;
}

model_result_t model_store_commit(model_store_t *s)
{
    const model_header_t *h = &s->upload_header;
    if (s->upload != MODEL_UPLOAD_WRITING || s->written != h->payload_bytes) { return MODEL_BAD_STEP; }
    model_store_release(s); /* 读回的数据要放进模型缓冲区 */
    const uint32_t base = slot_address(s->upload_slot);
    model_result_t r = read_flash(s, base + MODEL_PAYLOAD_OFFSET, s->buffer, h->payload_bytes);
    if (r == MODEL_OK && model_crc32(0u, s->buffer, h->payload_bytes) != h->payload_crc) { r = MODEL_CRC_MISMATCH; }
    if (r == MODEL_OK) { r = program(s, base, s->upload_raw, MODEL_HEADER_BYTES); }
    uint8_t back[MODEL_HEADER_BYTES];
    if (r == MODEL_OK) { r = read_flash(s, base, back, sizeof(back)); }
    if (r == MODEL_OK && memcmp(back, s->upload_raw, sizeof(back)) != 0) { r = MODEL_CRC_MISMATCH; }
    upload_end(s, r);
    if (r == MODEL_OK && s->upload_slot == s->resident_slot) {
        s->resident = *h;
        s->resident_known = true;
        s->resident_unread = false;
        s->holds = MODEL_HOLDS_LOADED;
    }
    return r;
}

model_result_t model_store_clear(model_store_t *s, uint8_t slot)
{
    if (!s->chip) { return MODEL_NO_CHIP; }
    if (slot >= s->slots) { return MODEL_NO_SLOT; }
    if (s->upload == MODEL_UPLOAD_ERASING) { return MODEL_BUSY; }
    if (s->holds == MODEL_HOLDS_READING) { model_store_release(s); }
    uint8_t status = 0u;
    if (!simple(s, CMD_READ_STATUS1, &status, 1u)) { return MODEL_SPI_ERROR; }
    if ((status & STATUS_BUSY) != 0u) { return MODEL_BUSY; }
    if (s->upload != MODEL_UPLOAD_IDLE && s->upload_slot == slot) { upload_end(s, MODEL_BAD_STEP); }
    if (slot == s->resident_slot) {
        model_store_release(s);
        s->resident_known = false;
    }
    /* 文件头在第一个扇区里：擦掉它，这个位置就是空的。 */
    return simple(s, CMD_WRITE_ENABLE, NULL, 0u) && addressed(s, CMD_SECTOR_ERASE, slot_address(slot), NULL, NULL, 0u)
               ? wait_ready(s, MODEL_SECTOR_ERASE_LIMIT_MS) : MODEL_SPI_ERROR;
}

/* 设置 --------------------------------------------------------------------- */

static bool erased(const uint8_t *p, size_t len)
{
    for (size_t i = 0; i < len; ++i) {
        if (p[i] != 0xffu) { return false; }
    }
    return true;
}
static void settings_entry(const uint8_t payload[MODEL_SETTINGS_BYTES], uint8_t entry[MODEL_SETTINGS_ENTRY])
{
    memcpy(entry, payload, MODEL_SETTINGS_BYTES);
    put32(entry + MODEL_SETTINGS_BYTES, model_crc32(0u, payload, MODEL_SETTINGS_BYTES));
}
static model_result_t settings_write(model_store_t *s, unsigned index, const uint8_t entry[MODEL_SETTINGS_ENTRY])
{
    const uint32_t address = s->settings_address + MODEL_SETTINGS_ENTRY * index;
    model_result_t r = program(s, address, entry, MODEL_SETTINGS_ENTRY);
    uint8_t back[MODEL_SETTINGS_ENTRY];
    if (r == MODEL_OK) { r = read_flash(s, address, back, sizeof(back)); }
    return r == MODEL_OK && memcmp(back, entry, sizeof(back)) != 0 ? MODEL_CRC_MISMATCH : r;
}

model_result_t model_store_settings_load(model_store_t *s, uint8_t payload[MODEL_SETTINGS_BYTES])
{
    s->settings_known = false;
    if (!s->chip) { return MODEL_NO_CHIP; }
    if (s->upload == MODEL_UPLOAD_ERASING || s->holds == MODEL_HOLDS_READING) { return MODEL_BUSY; }
    bool found = false;
    unsigned next = 0u; /* 最后一条不是擦除状态的记录的下一条 */
    uint8_t page[EXT_FLASH_PAGE];
    for (unsigned p = 0; p < EXT_FLASH_SECTOR / EXT_FLASH_PAGE; ++p) {
        if (read_flash(s, s->settings_address + p * EXT_FLASH_PAGE, page, sizeof(page)) != MODEL_OK) {
            return MODEL_SPI_ERROR;
        }
        for (unsigned e = 0; e < EXT_FLASH_PAGE / MODEL_SETTINGS_ENTRY; ++e) {
            const uint8_t *entry = page + MODEL_SETTINGS_ENTRY * e;
            if (erased(entry, MODEL_SETTINGS_ENTRY)) { continue; }
            next = p * (EXT_FLASH_PAGE / MODEL_SETTINGS_ENTRY) + e + 1u;
            if (get32(entry + MODEL_SETTINGS_BYTES) == model_crc32(0u, entry, MODEL_SETTINGS_BYTES)) {
                memcpy(payload, entry, MODEL_SETTINGS_BYTES);
                found = true;
            }
        }
    }
    s->settings_next = (uint16_t)next;
    s->settings_known = true;
    return found ? MODEL_OK : MODEL_EMPTY;
}

model_result_t model_store_settings_save(model_store_t *s, const uint8_t payload[MODEL_SETTINGS_BYTES])
{
    if (!s->chip) { return MODEL_NO_CHIP; }
    if (!s->settings_known) { return MODEL_BAD_STEP; }
    if (s->upload == MODEL_UPLOAD_ERASING || s->holds == MODEL_HOLDS_READING) { return MODEL_BUSY; }
    if (s->settings_next >= MODEL_SETTINGS_ENTRIES) {
        /* 每一条都用过了（Betaflight 留下的黑匣子数据看起来也是这样）：这个扇区从头写起，和标定一样。
         * 正在保存的这条里什么都有，旧的不用留；它写进去之前的几十毫秒里复位，开机用默认的。 */
        const model_result_t r = simple(s, CMD_WRITE_ENABLE, NULL, 0u) &&
                                         addressed(s, CMD_SECTOR_ERASE, s->settings_address, NULL, NULL, 0u)
                                     ? wait_ready(s, MODEL_SECTOR_ERASE_LIMIT_MS) : MODEL_SPI_ERROR;
        if (r != MODEL_OK) { return r; }
        s->settings_next = 0u;
    }
    uint8_t entry[MODEL_SETTINGS_ENTRY];
    settings_entry(payload, entry);
    return settings_write(s, s->settings_next++, entry); /* 写失败的那条也算用掉了 */
}

/* 一个扇区一个日志，一条记录占几页：标定一页，动作设置两页 ---- */

static const uint8_t CALIB_MAGIC[4] = {'D', 'O', 'C', 'L'};
static const uint8_t ACTIONS_MAGIC[4] = {'D', 'O', 'A', 'C'};

/* 记录的框：魔数、长度（不超过 max）、CRC-32。只读长度以内的字节。 */
static bool framed(const uint8_t magic[4], const uint8_t *record, size_t max)
{
    const size_t len = get16(record + 4);
    return memcmp(record, magic, 4u) == 0 && len >= MODEL_CALIB_MIN_BYTES && len <= max &&
           get32(record + len - 4u) == model_crc32(0u, record, len - 4u);
}

static size_t log_record_bytes(const model_log_t *log) { return (size_t)EXT_FLASH_PAGE * log->pages; }
static unsigned log_records(const model_log_t *log) { return MODEL_CALIB_RECORDS / log->pages; }

/* 写第 index 条：一页一页写（页编程不能跨页），每页写完读回来比。 */
static model_result_t log_write(model_store_t *s, const model_log_t *log, unsigned index, const uint8_t *record, size_t len)
{
    const uint32_t address = log->address + (uint32_t)(log_record_bytes(log) * index);
    for (size_t at = 0u; at < len; at += EXT_FLASH_PAGE) {
        const size_t n = len - at < EXT_FLASH_PAGE ? len - at : EXT_FLASH_PAGE;
        uint8_t back[EXT_FLASH_PAGE];
        model_result_t r = program(s, address + (uint32_t)at, record + at, n);
        if (r == MODEL_OK) { r = read_flash(s, address + (uint32_t)at, back, n); }
        if (r != MODEL_OK) { return r; }
        if (memcmp(back, record + at, n) != 0) { return MODEL_CRC_MISMATCH; }
    }
    return MODEL_OK;
}

/* 擦除日志的扇区并等它擦完：一般 45 ms，最多 400 ms。 */
static model_result_t log_erase(model_store_t *s, const model_log_t *log)
{
    return simple(s, CMD_WRITE_ENABLE, NULL, 0u) && addressed(s, CMD_SECTOR_ERASE, log->address, NULL, NULL, 0u)
               ? wait_ready(s, MODEL_SECTOR_ERASE_LIMIT_MS) : MODEL_SPI_ERROR;
}

/* record 要放得下这个日志的一条（log_record_bytes）。 */
static model_result_t log_load(model_store_t *s, model_log_t *log, const uint8_t magic[4], uint8_t *record,
                               uint8_t *found)
{
    log->known = false;
    *found = MODEL_CALIB_NONE;
    if (!s->chip) { return MODEL_NO_CHIP; }
    if (s->upload == MODEL_UPLOAD_ERASING || s->holds == MODEL_HOLDS_READING) { return MODEL_BUSY; }
    int good = -1;
    unsigned next = 0u; /* 最后一条不全是擦除状态的记录的下一条 */
    const size_t size = log_record_bytes(log);
    uint8_t page[MODEL_ACTIONS_RECORD_MAX];
    _Static_assert(MODEL_ACTIONS_RECORD_MAX >= EXT_FLASH_PAGE, "the larger of the logs' records");
    for (unsigned p = 0; p < log_records(log); ++p) {
        if (read_flash(s, log->address + (uint32_t)(p * size), page, size) != MODEL_OK) { return MODEL_SPI_ERROR; }
        if (erased(page, size)) { continue; }
        next = p + 1u;
        if (framed(magic, page, size)) {
            memcpy(record, page, size);
            good = (int)p;
        }
    }
    *found = good < 0 ? (next == 0u ? MODEL_CALIB_NONE : MODEL_CALIB_DAMAGED)
                      : (unsigned)good + 1u == next ? MODEL_CALIB_NEWEST : MODEL_CALIB_OLDER;
    if (next > log_records(log) / 2u) { /* 用过一半以上：带着最后一条好的记录从头开始 */
        model_result_t r = log_erase(s, log);
        if (r != MODEL_OK) { return r; }
        next = 0u;
        if (good >= 0) {
            r = log_write(s, log, 0u, record, get16(record + 4));
            next = 1u;
            if (r != MODEL_OK) { return r; }
        }
    }
    log->next = (uint8_t)next;
    log->known = true;
    return MODEL_OK;
}

static model_result_t log_save(model_store_t *s, model_log_t *log, const uint8_t magic[4], const uint8_t *record,
                               size_t len)
{
    if (!s->chip) { return MODEL_NO_CHIP; }
    if (!log->known) { return MODEL_BAD_STEP; }
    if (len < MODEL_CALIB_MIN_BYTES || len > log_record_bytes(log) || get16(record + 4) != len ||
        !framed(magic, record, len)) {
        return MODEL_BAD_HEADER;
    }
    if (s->upload == MODEL_UPLOAD_ERASING || s->holds == MODEL_HOLDS_READING) { return MODEL_BUSY; }
    if (log->next >= log_records(log)) {
        /* 每一条都用过了：这个扇区从头写起。正在保存的这条记录里什么都有，旧的一条都不用留。
         * 它写进去之前，扇区里没有记录：在这几十毫秒里复位，开机用的是默认的（标定是编译进固件的那份）。 */
        const model_result_t r = log_erase(s, log);
        if (r != MODEL_OK) { return r; }
        log->next = 0u;
    }
    return log_write(s, log, log->next++, record, len); /* 写失败的那一条也算用掉了 */
}

static unsigned log_left(const model_log_t *log)
{
    return log->known ? log_records(log) - log->next : 0u;
}

bool model_calib_framed(const uint8_t record[EXT_FLASH_PAGE]) { return framed(CALIB_MAGIC, record, EXT_FLASH_PAGE); }
model_result_t model_store_calib_load(model_store_t *s, uint8_t record[EXT_FLASH_PAGE], uint8_t *found)
{
    return log_load(s, &s->calib, CALIB_MAGIC, record, found);
}
model_result_t model_store_calib_save(model_store_t *s, const uint8_t *record, size_t len)
{
    return log_save(s, &s->calib, CALIB_MAGIC, record, len);
}
unsigned model_store_calib_left(const model_store_t *s) { return log_left(&s->calib); }

bool model_actions_framed(const uint8_t record[MODEL_ACTIONS_RECORD_MAX])
{
    return framed(ACTIONS_MAGIC, record, MODEL_ACTIONS_RECORD_MAX);
}
model_result_t model_store_actions_load(model_store_t *s, uint8_t record[MODEL_ACTIONS_RECORD_MAX], uint8_t *found)
{
    return log_load(s, &s->actions, ACTIONS_MAGIC, record, found);
}
model_result_t model_store_actions_save(model_store_t *s, const uint8_t *record, size_t len)
{
    return log_save(s, &s->actions, ACTIONS_MAGIC, record, len);
}
unsigned model_store_actions_left(const model_store_t *s) { return log_left(&s->actions); }

bridge_reason_t model_store_why(model_result_t r)
{
    switch (r) {
    case MODEL_OK: return BRIDGE_DONE;
    case MODEL_BUSY: return BRIDGE_WHY_FLASH_BUSY;
    case MODEL_EMPTY:
    case MODEL_BAD_HEADER:
    case MODEL_TOO_LARGE: return BRIDGE_WHY_MODEL_FILE;
    case MODEL_NO_SLOT: return BRIDGE_WHY_VALUE;
    case MODEL_BAD_STEP: return BRIDGE_WHY_ORDER;
    default: return BRIDGE_WHY_FLASH; /* 没有芯片、读写出错、一直忙、读回来不一样 */
    }
}

_Static_assert(38u + MODEL_NAME_BYTES == MODEL_INFO_SKILL && MODEL_INFO_SKILL + MODEL_INFO_SKILL_BYTES + 17u == MODEL_INFO_PARAMS &&
               MODEL_INFO_PARAMS + 19u == MODEL_INFO_SIZE, "MODELS reply layout");

size_t model_store_info(model_store_t *s, uint8_t slot, uint32_t cycles_per_us, uint8_t *out, size_t capacity)
{
    if (capacity < MODEL_INFO_SIZE) { return MODEL_INFO_SIZE; }
    memset(out, 0, MODEL_INFO_SIZE);
    model_header_t h;
    memset(&h, 0, sizeof(h));
    /* 后台读常驻位置的时候，它的文件头是已经知道的。 */
    const bool cached = slot == s->resident_slot && s->resident_known && s->holds == MODEL_HOLDS_READING;
    const model_result_t r = cached ? MODEL_OK : read_header(s, slot, &h);
    if (cached) { h = s->resident; }
    /* 进度：最近一次 BEGIN 的擦除，按字节算；还在擦的那一块不算擦完。 */
    const uint32_t erased = (uint32_t)(s->erased - (s->erase_waiting ? 1u : 0u)) * EXT_FLASH_BLOCK;
    bridge_put_progress(out, MODEL_INFO_VERSION, s->erase,
                        model_store_why((model_result_t)s->erase_result), s->upload_slot,
                        s->erase == BRIDGE_PROGRESS_NONE ? 0u : erased, (uint32_t)s->blocks * EXT_FLASH_BLOCK);
    /* 上传：没有大小就是没有在进行的上传（没开始过，或者已经结束了）。 */
    put32(out + 12, s->written);
    put32(out + 16, s->upload == MODEL_UPLOAD_IDLE ? 0u : s->upload_header.payload_bytes);
    /* 问的那个位置。 */
    out[20] = slot;
    out[21] = r == MODEL_OK ? 1u : r == MODEL_EMPTY ? 0u : r == MODEL_BAD_HEADER ? 2u : r == MODEL_BUSY ? 3u : 4u;
    out[22] = h.params.command;
    out[23] = h.weights;
    put16(out + 24, h.selftest_count);
    put32(out + 26, h.payload_bytes);
    put32(out + 30, h.payload_crc);
    put32(out + 34, h.onnx_sha_prefix);
    memcpy(out + 38, h.name, MODEL_NAME_BYTES);
    /* MODEL_INFO_SKILL：调用方的。后面是存储的。 */
    uint8_t *store = out + MODEL_INFO_SKILL + MODEL_INFO_SKILL_BYTES;
    memcpy(store, s->jedec, 3u);
    store[3] = s->holds;
    store[4] = s->resident_slot;
    put32(store + 5, s->loads);
    put32(store + 9, s->load_failures);
    put32(store + 13, cycles_per_us != 0u ? s->load_cycles / cycles_per_us : 0u);
    /* 这个位置的模型的参数，和文件头里的一样，只是去掉了文件头里的 0。 */
    uint8_t *p = out + MODEL_INFO_PARAMS;
    p[0] = h.params.trigger;
    p[1] = h.params.flags;
    p[2] = h.params.tilt_deg;
    put16(p + 3, h.params.steps);
    put16(p + 5, h.params.min_steps);
    put16(p + 7, h.params.phase_steps);
    put16(p + 9, h.params.mouth_steps);
    putf(p + 11, h.params.leg_alpha);
    putf(p + 15, h.params.head_alpha);
    return MODEL_INFO_SIZE;
}
