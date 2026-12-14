/* Model files in the external flash, against a RAM model of a W25Q chip:
 * write enable, busy time, erase to 0xff, program that can only clear bits,
 * and a DMA read that moves one 64 KiB piece per poll. Also the model file
 * export_model.py wrote for the walk model, against the C one (WALK_IMAGE). */
#include "model_store.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHIP_BYTES (1u << 21) /* JEDEC capacity byte 0x15: 3 slots of 512 KiB and the settings sector */
#define SELFTESTS 8u

typedef struct {
    uint8_t mem[CHIP_BYTES];
    uint8_t jedec[3];
    uint32_t now, cycles;
    bool wel;
    unsigned busy_polls;   /* status reads that still report busy */
    unsigned erase_polls, program_polls;
    bool stuck_busy;
    long stuck_bit_at;     /* this byte keeps bit 0 set; -1 for none */
    unsigned erases, sector_erases, programs, fail_on, transfers;
    /* background read */
    uint8_t *bg_rx;
    uint32_t bg_address;
    size_t bg_len, bg_done;
    bool bg_active, bg_fail;
    unsigned bg_starts, bg_stops;
} chip_t;

static chip_t chip;
static model_store_t store;
static _Alignas(16) uint8_t buffer[MODEL_SLOT_BYTES];

static uint32_t f_millis(void *u) { return ((chip_t *)u)->now; }
static uint32_t f_cycles(void *u) { return ((chip_t *)u)->cycles; }
static uint32_t address(const uint8_t *cmd) { return (uint32_t)cmd[1] << 16 | (uint32_t)cmd[2] << 8 | cmd[3]; }

static bool f_transfer(void *u, const uint8_t *cmd, size_t cmd_len, const uint8_t *tx, uint8_t *rx, size_t len)
{
    chip_t *c = u;
    if (c->bg_active || ++c->transfers == c->fail_on) { return false; }
    assert(cmd_len >= 1u);
    const bool busy = c->stuck_busy || c->busy_polls > 0u;
    switch (cmd[0]) {
    case 0x9f:
        assert(cmd_len == 1u && len == 3u);
        memcpy(rx, c->jedec, 3u);
        return true;
    case 0x05:
        assert(cmd_len == 1u && len == 1u);
        rx[0] = (uint8_t)((busy ? 1u : 0u) | (c->wel ? 2u : 0u));
        if (c->busy_polls > 0u) { --c->busy_polls; }
        return true;
    case 0x06:
        assert(cmd_len == 1u && len == 0u && !busy);
        c->wel = true;
        return true;
    case 0xd8: {
        assert(cmd_len == 4u && len == 0u && !busy && c->wel);
        const uint32_t a = address(cmd);
        assert(a % 65536u == 0u && a < CHIP_BYTES);
        memset(c->mem + a, 0xff, 65536u);
        c->wel = false;
        c->busy_polls = c->erase_polls;
        ++c->erases;
        return true;
    }
    case 0x20: {
        assert(cmd_len == 4u && len == 0u && !busy && c->wel);
        const uint32_t a = address(cmd);
        assert(a % 4096u == 0u && a < CHIP_BYTES);
        memset(c->mem + a, 0xff, 4096u);
        c->wel = false;
        c->busy_polls = c->erase_polls;
        ++c->sector_erases;
        return true;
    }
    case 0x02: {
        assert(cmd_len == 4u && len >= 1u && len <= 256u && !busy && c->wel && tx != NULL);
        const uint32_t a = address(cmd);
        assert(a % 256u + len <= 256u); /* never wraps inside a page */
        for (size_t i = 0; i < len; ++i) {
            uint8_t v = tx[i];
            if ((long)(a + i) == c->stuck_bit_at) { v |= 1u; }
            c->mem[a + i] &= v;
        }
        c->wel = false;
        c->busy_polls = c->program_polls;
        ++c->programs;
        return true;
    }
    case 0x0b: {
        assert(cmd_len == 5u && !busy && rx != NULL);
        const uint32_t a = address(cmd);
        assert(a + len <= CHIP_BYTES);
        memcpy(rx, c->mem + a, len);
        c->cycles += (uint32_t)len * 32u;
        return true;
    }
    default:
        assert(!"unexpected command");
        return false;
    }
}

static bool f_read_start(void *u, const uint8_t *cmd, size_t cmd_len, uint8_t *rx, size_t len)
{
    chip_t *c = u;
    assert(!c->bg_active && cmd_len == 5u && cmd[0] == 0x0bu && address(cmd) + len <= CHIP_BYTES);
    c->bg_rx = rx;
    c->bg_address = address(cmd);
    c->bg_len = len;
    c->bg_done = 0u;
    c->bg_active = true;
    ++c->bg_starts;
    return true;
}
static int f_read_poll(void *u)
{
    chip_t *c = u;
    assert(c->bg_active);
    if (c->bg_fail) { c->bg_active = false; return -1; }
    const size_t n = c->bg_len - c->bg_done < 65536u ? c->bg_len - c->bg_done : 65536u;
    memcpy(c->bg_rx + c->bg_done, c->mem + c->bg_address + c->bg_done, n);
    c->bg_done += n;
    c->cycles += (uint32_t)n * 32u;
    if (c->bg_done < c->bg_len) { return 0; }
    c->bg_active = false;
    return 1;
}
static void f_read_stop(void *u)
{
    chip_t *c = u;
    c->bg_active = false;
    ++c->bg_stops;
}

static const ext_flash_io_t io = {.user = &chip, .transfer = f_transfer, .millis = f_millis, .cycles = f_cycles,
                                  .read_start = f_read_start, .read_poll = f_read_poll, .read_stop = f_read_stop};

static void setup(void)
{
    memset(&chip, 0, sizeof(chip));
    memset(chip.mem, 0x5a, sizeof(chip.mem)); /* old blackbox data */
    chip.jedec[0] = 0xef; chip.jedec[1] = 0x40; chip.jedec[2] = 0x15;
    chip.erase_polls = 3u;
    chip.program_polls = 1u;
    chip.stuck_bit_at = -1;
    chip.now = 1000u;
    memset(buffer, 0, sizeof(buffer));
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
}

static uint32_t u32(const uint8_t *p)
{ return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { for (unsigned i = 0; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); } }

/* Parameters that make sense for each command: the walk model's, then a pick, a roll
 * and a sit as tools/export_model.py writes them, each with its sounds (byte 91). */
static void put_params(uint8_t header[MODEL_HEADER_BYTES], uint8_t command)
{
    memset(header + 88, 0, 36u);
    header[8] = command;
    float leg = 0.35f, head = 0.45f;
    switch (command) {
    case WALKER_COMMAND_STICKS:
        header[89] = WALKER_FALL_RULE;
        header[90] = 25u;
        break;
    case WALKER_COMMAND_PHASE:
        header[89] = WALKER_FALL_RULE;
        header[90] = 55u;
        put16(header + 92, 180u);
        put16(header + 96, 200u);
        put16(header + 98, 80u);
        break;
    case WALKER_COMMAND_ZERO:
        header[89] = WALKER_ENDS_STOOD;
        put16(header + 92, 250u);
        put16(header + 94, 95u);
        leg = head = 0.15f;
        break;
    default:
        header[89] = WALKER_ENDS_STOOD | WALKER_STOOD_KNEES;
        header[90] = 25u;
        break;
    }
    memcpy(header + 100, &leg, 4u);
    memcpy(header + 104, &head, 4u);
}

/* A model file of the vendor's int8-g32 shape with random contents, laid out
 * as export_model.py writes it. Returns the payload size. */
static const uint16_t SHAPE[POLICY_LAYERS][4] = {{61, 512, 64, 32}, {512, 256, 512, 32}, {256, 128, 256, 32}, {128, 14, 128, 32}};
static size_t make_file(uint8_t command, unsigned seed, uint8_t header[MODEL_HEADER_BYTES], uint8_t *payload)
{
    policy_model_t dims;
    memset(&dims, 0, sizeof(dims));
    dims.weights = POLICY_INT8_G32;
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        dims.layer[k].in = SHAPE[k][0];
        dims.layer[k].out = SHAPE[k][1];
        dims.layer[k].stride = SHAPE[k][2];
        dims.layer[k].group = SHAPE[k][3];
    }
    const size_t len = policy_copy_size(&dims) + SELFTESTS * POLICY_OBS * 4u + SELFTESTS * POLICY_ACTIONS * 4u;
    srand(seed);
    for (size_t i = 0; i < len; ++i) { payload[i] = (uint8_t)rand(); }
    payload[0] = 0xfe; /* bit 0 clear, for the stuck-bit test */
    memset(header, 0, MODEL_HEADER_BYTES);
    memcpy(header, "DOMF", 4u);
    put16(header + 4, MODEL_FORMAT_VERSION);
    put16(header + 6, MODEL_HEADER_BYTES);
    put_params(header, command);
    header[9] = POLICY_INT8_G32;
    put16(header + 10, SELFTESTS);
    put32(header + 12, (uint32_t)len);
    put32(header + 16, model_crc32(0u, payload, len));
    put32(header + 20, 0x12345678u);
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        for (unsigned j = 0; j < 4u; ++j) { put16(header + 24 + 8u * k + 2u * j, SHAPE[k][j]); }
    }
    memcpy(header + 56, "pick int8-g32", 13u);
    put32(header + 124, model_crc32(0u, header, 124u));
    return len;
}
static void reseal(uint8_t header[MODEL_HEADER_BYTES]) { put32(header + 124, model_crc32(0u, header, 124u)); }

/* Polls a millisecond apart until the erase is done. */
static void erase(void)
{
    for (unsigned polls = 0; store.upload == MODEL_UPLOAD_ERASING; ++polls) {
        assert(polls < 1000u);
        model_store_poll(&store, false);
        ++chip.now;
    }
}
static model_result_t upload(uint8_t slot, const uint8_t *header, const uint8_t *payload, size_t len)
{
    model_result_t r = model_store_begin(&store, slot, header);
    if (r != MODEL_OK) { return r; }
    erase();
    for (size_t offset = 0; offset < len; offset += 256u) {
        r = model_store_write(&store, (uint32_t)offset, payload + offset, len - offset < 256u ? len - offset : 256u);
        if (r != MODEL_OK) { return r; }
    }
    return model_store_commit(&store);
}

static void test_crc32(void)
{
    assert(model_crc32(0u, (const uint8_t *)"123456789", 9u) == 0xcbf43926u);
    assert(model_crc32(model_crc32(0u, (const uint8_t *)"1234", 4u), (const uint8_t *)"56789", 5u) == 0xcbf43926u);
    assert(model_crc32(0u, NULL, 0u) == 0u);
}

static void test_header_checks(void)
{
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t raw[MODEL_HEADER_BYTES], bad[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 1u, raw, payload);
    model_header_t h;
    assert(model_header_parse(raw, &h) == MODEL_OK);
    assert(h.params.command == WALKER_COMMAND_PHASE && h.weights == POLICY_INT8_G32 && h.selftest_count == SELFTESTS);
    assert(h.payload_bytes == len && h.payload_crc == model_crc32(0u, payload, len) && h.onnx_sha_prefix == 0x12345678u);
    assert(h.layer[0].in == 61u && h.layer[0].stride == 64u && h.layer[3].out == 14u && h.layer[3].group == 32u);
    assert(strcmp(h.name, "pick int8-g32") == 0);

    memset(bad, 0xff, sizeof(bad)); /* erased */
    assert(model_header_parse(bad, &h) == MODEL_EMPTY);
    memcpy(bad, raw, sizeof(bad)); bad[0] = 'X';
    assert(model_header_parse(bad, &h) == MODEL_EMPTY); /* something else, such as old blackbox data */
    memcpy(bad, raw, sizeof(bad)); bad[60] ^= 1u;
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER); /* header CRC */
    memcpy(bad, raw, sizeof(bad)); put16(bad + 4, 1u); reseal(bad); /* format 1: kinds, in the previous model format */
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER);
    memcpy(bad, raw, sizeof(bad)); put16(bad + 4, 2u); reseal(bad); /* format 2: no sounds, in the previous model format */
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER);
    memcpy(bad, raw, sizeof(bad)); put16(bad + 4, 3u); reseal(bad); /* format 3: sounds in the file, in the previous model format */
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER);
    memcpy(bad, raw, sizeof(bad)); put16(bad + 4, 4u); reseal(bad); /* format 4: the centred flag, in the previous model format */
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER);
    memcpy(bad, raw, sizeof(bad)); put16(bad + 6, 256u); reseal(bad);
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER);
    /* The parameters: the pick's as written; each command with its own; what makes no sense. */
    assert(h.params.trigger == WALKER_BY_HAND && h.params.flags == WALKER_FALL_RULE && h.params.tilt_deg == 55u);
    assert(h.params.steps == 180u && h.params.min_steps == 0u && h.params.phase_steps == 200u && h.params.mouth_steps == 80u);
    assert(h.params.leg_alpha == 0.35f && h.params.head_alpha == 0.45f);
    for (uint8_t c = WALKER_COMMAND_STICKS; c <= WALKER_COMMAND_HOLD; ++c) {
        memcpy(bad, raw, sizeof(bad)); put_params(bad, c); reseal(bad);
        assert(model_header_parse(bad, &h) == MODEL_OK && h.params.command == c);
    }
    assert(h.params.steps == 0u && (h.params.flags & WALKER_STOOD_KNEES) != 0u); /* the sit's */
    const float one = 1.0f, nan = NAN;
#define BAD_IF(edit) do { memcpy(bad, raw, sizeof(bad)); edit; reseal(bad); assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER); } while (0)
    BAD_IF(bad[8] = 4u);                                          /* no such command */
    BAD_IF(bad[8] = WALKER_COMMAND_ZERO);                         /* a phase with another command */
    BAD_IF(put16(bad + 96, 49u));                                 /* a phase too fast to turn */
    BAD_IF(bad[88] = 2u);                                         /* no such trigger */
    BAD_IF(bad[89] |= 0x08u);                                     /* no such flag (format 4's fall rule) */
    BAD_IF(bad[90] = 90u);                                        /* a tilt limit past level */
    BAD_IF(bad[91] = 1u);                                         /* sounds, which are the board's now */
    BAD_IF(bad[110] = 1u);                                        /* the zeros */
    BAD_IF(memcpy(bad + 100, &one, 4u));                          /* smoothing of 1 or more ... */
    BAD_IF(memcpy(bad + 104, &nan, 4u));                          /* ... or not a number */
    BAD_IF(put16(bad + 92, 0u));                                  /* never ends */
    BAD_IF(bad[89] |= WALKER_STOOD_KNEES);                        /* knees without ending when stood */
    BAD_IF(put16(bad + 94, 10u));                                 /* a minimum without ending when stood */
    BAD_IF(put_params(bad, WALKER_COMMAND_ZERO); put16(bad + 94, 251u));       /* a minimum past the steps */
    BAD_IF(put_params(bad, WALKER_COMMAND_HOLD); bad[88] = WALKER_BY_FALL);   /* held by a fall */
    BAD_IF(put_params(bad, WALKER_COMMAND_HOLD); bad[89] = 0u; put16(bad + 92, 100u)); /* held, never stood */
    BAD_IF(put_params(bad, WALKER_COMMAND_STICKS); put16(bad + 98, 1u));      /* the walk model with an action's part */
    BAD_IF(put_params(bad, WALKER_COMMAND_STICKS); bad[89] |= WALKER_ENDS_STOOD);  /* the walk model with an action's flag */
#undef BAD_IF
    memcpy(bad, raw, sizeof(bad)); bad[9] = 7u; reseal(bad);
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER);
    memcpy(bad, raw, sizeof(bad)); put16(bad + 10, 0u); reseal(bad);
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER);
    memcpy(bad, raw, sizeof(bad)); put32(bad + 12, (uint32_t)len + 16u); reseal(bad);
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER); /* not what the shape needs */
    memcpy(bad, raw, sizeof(bad)); put16(bad + 24 + 6, 0u); reseal(bad);
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER); /* group 0 */
    memcpy(bad, raw, sizeof(bad)); put16(bad + 24 + 8 + 2, 600u); reseal(bad);
    assert(model_header_parse(bad, &h) == MODEL_BAD_HEADER); /* wider than POLICY_MAX_WIDTH */
}

static uint8_t *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    assert(f != NULL);
    fseek(f, 0, SEEK_END);
    *len = (size_t)ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t *data = aligned_alloc(16u, (*len + 15u) & ~(size_t)15u);
    assert(data != NULL && fread(data, 1u, *len, f) == *len);
    fclose(f);
    return data;
}

/* export_model.py and policy.c agree on the layout: the arrays in the file are
 * the C model's, and its self-test passes on them. */
static void test_exported_walk_image(void)
{
    size_t len;
    uint8_t *data = read_file(WALK_IMAGE, &len);
    model_header_t h;
    assert(len > MODEL_HEADER_BYTES && model_header_parse(data, &h) == MODEL_OK);
    assert(h.params.command == WALKER_COMMAND_STICKS && h.weights == walk_model.weights && h.onnx_sha_prefix == walk_model.onnx_sha_prefix);
    assert(h.payload_bytes == len - MODEL_HEADER_BYTES);
    /* The payload starts on a 16-byte boundary in flash; here, copy it to one. */
    uint8_t *payload = aligned_alloc(16u, (h.payload_bytes + 15u) & ~(size_t)15u);
    assert(payload != NULL);
    memcpy(payload, data + MODEL_HEADER_BYTES, h.payload_bytes);
    assert(model_crc32(0u, payload, h.payload_bytes) == h.payload_crc);
    policy_model_t m;
    policy_selftest_t t;
    assert(!model_bind(&h, payload, h.payload_bytes - 1u, &m, &t));
    assert(model_bind(&h, payload, h.payload_bytes, &m, &t));
    assert(memcmp(m.obs_mean, walk_model.obs_mean, POLICY_OBS * 4u) == 0);
    assert(memcmp(m.obs_div, walk_model.obs_div, POLICY_OBS * 4u) == 0);
    for (unsigned k = 0; k < POLICY_LAYERS; ++k) {
        const policy_layer_t *a = &m.layer[k], *b = &walk_model.layer[k];
        assert(a->in == b->in && a->out == b->out && a->stride == b->stride);
        assert(memcmp(a->bias, b->bias, b->out * 4u) == 0);
        if (walk_model.weights == POLICY_FP16) {
            assert(memcmp(a->weight, b->weight, (size_t)b->out * b->stride * 2u) == 0);
        } else {
            assert(a->group == b->group);
            assert(memcmp(a->weight_q, b->weight_q, (size_t)b->out * b->stride) == 0);
            assert(memcmp(a->scale, b->scale, (size_t)b->out * (b->stride / b->group) * 4u) == 0);
        }
    }
    assert(t.count == walk_selftest.count);
    assert(memcmp(t.obs, walk_selftest.obs, t.count * POLICY_OBS * 4u) == 0);
    assert(memcmp(t.action, walk_selftest.action, t.count * POLICY_ACTIONS * 4u) == 0);
    const float e = policy_selftest(&m, &t);
    assert(e >= 0.0f && e <= 1e-4f);
    free(payload);
    free(data);
}

static void test_upload_then_load(void)
{
    setup();
    assert(store.chip && store.slots == 3u && store.settings_address == CHIP_BYTES - 4096u);
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t header[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 2u, header, payload);
    assert(model_store_load(&store) == MODEL_EMPTY && store.load_failures == 0u); /* old blackbox data */

    assert(model_store_begin(&store, 0u, header) == MODEL_OK);
    assert(store.upload == MODEL_UPLOAD_ERASING && chip.erases == 1u); /* the header's block at once */
    {
        /* the progress head while it erases: the block sent is not done yet */
        uint8_t head[MODEL_INFO_SIZE];
        assert(model_store_info(&store, 1u, 1u, head, sizeof(head)) == MODEL_INFO_SIZE);
        assert(head[1] == BRIDGE_PROGRESS_RUNNING && head[3] == 0u && u32(head + 4) == 0u && u32(head + 8) == 4u * 65536u);
        assert(u32(head + 16) == len && head[20] == 1u); /* the upload open; the slot asked about */
    }
    assert(model_store_write(&store, 0u, payload, 256u) == MODEL_BUSY);
    assert(model_store_begin(&store, 0u, header) == MODEL_BUSY);
    erase();
    assert(store.upload == MODEL_UPLOAD_WRITING && chip.erases == 4u && store.erase == BRIDGE_PROGRESS_DONE);
    assert(chip.mem[4u * 65536u] == 0x5a); /* only the slot */
    assert(model_store_commit(&store) == MODEL_BAD_STEP);
    assert(model_store_write(&store, 256u, payload + 256u, 256u) == MODEL_BAD_STEP); /* in order */
    assert(model_store_write(&store, 1u, payload, 255u) == MODEL_BAD_STEP);
    assert(model_store_write(&store, 0u, payload, 255u) == MODEL_BAD_STEP); /* short, not the last page */
    for (size_t offset = 0; offset < len; offset += 256u) {
        const size_t n = len - offset < 256u ? len - offset : 256u;
        assert(model_store_write(&store, (uint32_t)offset, payload + offset, n) == MODEL_OK);
        assert(model_store_write(&store, (uint32_t)offset, payload + offset, n) == MODEL_OK); /* a lost reply */
    }
    assert(chip.programs == (len + 255u) / 256u);
    assert(model_store_write(&store, (uint32_t)len, payload, 1u) == MODEL_BAD_STEP);
    uint8_t info[MODEL_INFO_SIZE];
    assert(model_store_info(&store, 0u, 1u, info, sizeof(info)) == MODEL_INFO_SIZE);
    /* the erase as MODELS's progress head: done, all of the slot's blocks; the upload open */
    assert(info[0] == MODEL_INFO_VERSION && info[1] == BRIDGE_PROGRESS_DONE && info[2] == 0u && info[3] == 0u);
    assert(u32(info + 4) == 4u * 65536u && u32(info + 8) == 4u * 65536u);
    assert(u32(info + 12) == len && u32(info + 16) == len && info[20] == 0u && info[21] == 0u);

    assert(model_store_commit(&store) == MODEL_OK);
    assert(store.upload == MODEL_UPLOAD_IDLE && store.upload_result == MODEL_OK);
    assert(memcmp(chip.mem, header, MODEL_HEADER_BYTES) == 0 && chip.mem[MODEL_HEADER_BYTES] == 0xff);
    assert(memcmp(chip.mem + MODEL_PAYLOAD_OFFSET, payload, len) == 0);
    assert(memcmp(buffer, payload, len) == 0 && model_store_holds(&store));
    assert(model_store_resident(&store) != NULL && model_store_resident(&store)->payload_bytes == len);
    assert(model_store_commit(&store) == MODEL_BAD_STEP); /* once */

    /* A restart reads it back. */
    memset(buffer, 0, sizeof(buffer));
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(!model_store_holds(&store) && model_store_resident(&store) == NULL);
    assert(model_store_load(&store) == MODEL_OK && model_store_holds(&store));
    assert(memcmp(buffer, payload, len) == 0 && store.loads == 1u && store.load_cycles >= len * 32u);
    memset(info, 0xaa, sizeof(info));
    assert(model_store_info(&store, 0u, 4u, info, sizeof(info)) == MODEL_INFO_SIZE);
    /* after a start: no erase, no upload; the slot's header; the caller's 24 bytes zero; the store */
    assert(info[0] == MODEL_INFO_VERSION && info[1] == BRIDGE_PROGRESS_NONE && info[2] == 0u && info[3] == 0u);
    assert(u32(info + 4) == 0u && u32(info + 8) == 0u && u32(info + 12) == 0u && u32(info + 16) == 0u);
    assert(info[20] == 0u && info[21] == 1u && info[22] == WALKER_COMMAND_PHASE && info[23] == POLICY_INT8_G32);
    assert((info[24] | info[25] << 8) == SELFTESTS && u32(info + 26) == len);
    assert(u32(info + 30) == model_crc32(0u, payload, len) && u32(info + 34) == 0x12345678u);
    assert(memcmp(info + 38, "pick int8-g32", 14u) == 0 && info[38 + MODEL_NAME_BYTES - 1u] == 0u);
    for (unsigned i = 0u; i < MODEL_INFO_SKILL_BYTES; ++i) { assert(info[MODEL_INFO_SKILL + i] == 0u); }
    assert(info[94] == 0xef && info[95] == 0x40 && info[96] == 0x15 && info[97] == MODEL_HOLDS_LOADED && info[98] == 0u);
    assert(u32(info + 99) == 1u && u32(info + 103) == 0u && u32(info + 107) == store.load_cycles / 4u); /* microseconds */
    /* the parameters, without the header's zeros */
    const uint8_t *pa = info + MODEL_INFO_PARAMS;
    float leg, head;
    memcpy(&leg, pa + 11, 4u);
    memcpy(&head, pa + 15, 4u);
    assert(pa[0] == WALKER_BY_HAND && pa[1] == WALKER_FALL_RULE && pa[2] == 55u && (pa[3] | pa[4] << 8) == 180u);
    assert((pa[5] | pa[6] << 8) == 0u && (pa[7] | pa[8] << 8) == 200u && (pa[9] | pa[10] << 8) == 80u);
    assert(leg == 0.35f && head == 0.45f && MODEL_INFO_PARAMS + 19u == MODEL_INFO_SIZE);
    assert(model_store_info(&store, 0u, 0u, info, sizeof(info)) == MODEL_INFO_SIZE && u32(info + 107) == 0u); /* no clock */
    assert(model_store_info(&store, 1u, 1u, info, sizeof(info)) == MODEL_INFO_SIZE && info[20] == 1u && info[21] == 0u);
    assert(model_store_info(&store, 4u, 1u, info, sizeof(info)) == MODEL_INFO_SIZE && info[21] == 4u);
    assert(model_store_info(&store, 0u, 1u, info, MODEL_INFO_SIZE - 1u) == MODEL_INFO_SIZE);
}

/* CLEAR: the slot's first sector erased, so its header is gone; the resident slot is
 * forgotten. */
static void test_clear(void)
{
    setup();
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t header[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 12u, header, payload);
    assert(upload(0u, header, payload, len) == MODEL_OK && upload(1u, header, payload, len) == MODEL_OK);
    assert(model_store_load(&store) == MODEL_OK && model_store_holds(&store));
    const unsigned erases = chip.sector_erases;
    assert(model_store_clear(&store, 1u) == MODEL_OK && chip.sector_erases == erases + 1u);
    assert(chip.mem[MODEL_SLOT_BYTES] == 0xffu && model_store_holds(&store)); /* another slot: the resident one stays */
    uint8_t info[MODEL_INFO_SIZE];
    assert(model_store_info(&store, 1u, 1u, info, sizeof(info)) == MODEL_INFO_SIZE && info[21] == 0u);
    assert(model_store_clear(&store, 0u) == MODEL_OK && !model_store_holds(&store) && model_store_resident(&store) == NULL);
    assert(model_store_load(&store) == MODEL_EMPTY);
    assert(model_store_clear(&store, 3u) == MODEL_NO_SLOT); /* past the chip */
    chip.stuck_busy = true;
    assert(model_store_clear(&store, 1u) == MODEL_BUSY); /* busy before it starts */
    chip.stuck_busy = false;
}

static void test_bad_upload_leaves_the_slot_empty(void)
{
    setup();
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t header[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 3u, header, payload);
    chip.stuck_bit_at = MODEL_PAYLOAD_OFFSET; /* payload[0] has bit 0 clear */
    assert(upload(0u, header, payload, len) == MODEL_CRC_MISMATCH);
    assert(store.upload == MODEL_UPLOAD_IDLE && store.upload_result == MODEL_CRC_MISMATCH);
    assert(chip.mem[0] == 0xff && model_store_resident(&store) == NULL); /* no header */
    assert(model_store_load(&store) == MODEL_EMPTY);

    /* A damaged payload under a good header (written some other way) fails its CRC. */
    chip.stuck_bit_at = -1;
    assert(upload(0u, header, payload, len) == MODEL_OK);
    chip.mem[MODEL_PAYLOAD_OFFSET + 1000u] ^= 0x10u;
    assert(model_store_load(&store) == MODEL_CRC_MISMATCH && store.load_failures == 1u);
    assert(!model_store_holds(&store) && model_store_resident(&store) == NULL);

    /* Headers the store refuses before erasing anything. */
    const unsigned erases = chip.erases;
    uint8_t bad[MODEL_HEADER_BYTES];
    memcpy(bad, header, sizeof(bad)); bad[60] ^= 1u;
    assert(model_store_begin(&store, 0u, bad) == MODEL_BAD_HEADER);
    memset(bad, 0xff, sizeof(bad));
    assert(model_store_begin(&store, 0u, bad) == MODEL_BAD_HEADER);
    assert(model_store_begin(&store, 4u, header) == MODEL_NO_SLOT); /* past the 1 MiB chip */
    model_store_init(&store, &io, buffer, len - 1u, 0u);
    assert(model_store_begin(&store, 0u, header) == MODEL_TOO_LARGE);
    assert(chip.erases == erases);
}

static void test_flash_errors(void)
{
    setup();
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t header[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 4u, header, payload);
    /* The erase never ends. */
    chip.stuck_busy = true;
    assert(model_store_begin(&store, 0u, header) == MODEL_BUSY); /* busy before it starts */
    chip.stuck_busy = false;
    assert(model_store_begin(&store, 0u, header) == MODEL_OK);
    chip.stuck_busy = true;
    for (unsigned i = 0; i <= MODEL_ERASE_LIMIT_MS && store.upload == MODEL_UPLOAD_ERASING; ++i) {
        model_store_poll(&store, false);
        ++chip.now;
    }
    assert(store.upload == MODEL_UPLOAD_IDLE && store.upload_result == MODEL_TIMEOUT);
    assert(model_store_write(&store, 0u, payload, 256u) == MODEL_BAD_STEP);
    chip.stuck_busy = false;
    chip.busy_polls = 0u;
    {
        /* the progress head: failed, and why; the upload closed */
        uint8_t head[MODEL_INFO_SIZE];
        assert(model_store_info(&store, 0u, 1u, head, sizeof(head)) == MODEL_INFO_SIZE);
        assert(head[1] == BRIDGE_PROGRESS_FAILED && head[2] == BRIDGE_WHY_FLASH && u32(head + 16) == 0u);
        assert(u32(head + 4) < u32(head + 8));
    }

    /* A page program that fails on the bus ends the upload. */
    assert(model_store_begin(&store, 0u, header) == MODEL_OK);
    erase();
    chip.fail_on = chip.transfers + 2u; /* write enable, then the program */
    assert(model_store_write(&store, 0u, payload, 256u) == MODEL_SPI_ERROR);
    assert(store.upload == MODEL_UPLOAD_IDLE && store.upload_result == MODEL_SPI_ERROR);
    assert(store.erase == BRIDGE_PROGRESS_DONE); /* the write answered with its failure; the erase was done */
    chip.fail_on = 0u;
    assert(upload(0u, header, payload, len) == MODEL_OK);

    /* No chip: nothing goes. */
    chip.jedec[0] = 0xff;
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(!store.chip && store.slots == 0u);
    assert(model_store_load(&store) == MODEL_NO_CHIP && model_store_begin(&store, 0u, header) == MODEL_NO_CHIP);
    uint8_t info[MODEL_INFO_SIZE];
    assert(model_store_info(&store, 0u, 1u, info, sizeof(info)) == MODEL_INFO_SIZE);
    assert(info[1] == BRIDGE_PROGRESS_NONE && info[21] == 4u && info[94] == 0xff);
    /* A shifted ID (a clock too fast for the board): EF 40 17 read as F7 20 0B. */
    chip.jedec[0] = 0xf7; chip.jedec[1] = 0x20; chip.jedec[2] = 0x0b;
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(!store.chip);
    /* No buffer (no SRAM for the arena): nothing to load into. */
    chip.jedec[0] = 0xef; chip.jedec[1] = 0x40; chip.jedec[2] = 0x15;
    model_store_init(&store, &io, NULL, sizeof(buffer), 0u);
    assert(model_store_load(&store) == MODEL_TOO_LARGE && model_store_begin(&store, 0u, header) == MODEL_TOO_LARGE);
}

/* Runs polls a millisecond apart until the buffer holds the model again. */
static unsigned reload(void)
{
    unsigned polls = 0u;
    while (!model_store_holds(&store)) {
        model_store_poll(&store, true);
        ++chip.now;
        assert(++polls < 10000u);
    }
    return polls;
}

static void test_reads_back_after_a_release(void)
{
    setup();
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t header[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 5u, header, payload);
    assert(upload(0u, header, payload, len) == MODEL_OK);
    assert(model_store_load(&store) == MODEL_OK && store.loads == 1u);

    /* Nothing to do while it holds the model. */
    model_store_poll(&store, true);
    assert(chip.bg_starts == 0u);

    model_store_release(&store); /* a getup copies its model over it */
    memset(buffer, 0x33, len);
    assert(!model_store_holds(&store) && model_store_resident(&store) != NULL);
    model_store_poll(&store, false);
    assert(chip.bg_starts == 0u && store.holds == MODEL_HOLDS_NOTHING);
    model_store_poll(&store, true);
    assert(chip.bg_starts == 1u && chip.bg_address == MODEL_PAYLOAD_OFFSET && store.holds == MODEL_HOLDS_READING);
    assert(!model_store_holds(&store));
    /* While it reads, the header comes from memory and uploads wait. */
    uint8_t info[MODEL_INFO_SIZE];
    assert(model_store_info(&store, 0u, 1u, info, sizeof(info)) == MODEL_INFO_SIZE);
    assert(info[21] == 1u && info[97] == MODEL_HOLDS_READING && u32(info + 26) == len);
    assert(model_store_info(&store, 1u, 1u, info, sizeof(info)) == MODEL_INFO_SIZE && info[21] == 3u);
    const unsigned polls = reload();
    /* 4 pieces of 64 KiB, then the CRC in 4 KiB pieces. */
    assert(polls == 4u + (len + MODEL_CRC_CHUNK - 1u) / MODEL_CRC_CHUNK);
    assert(memcmp(buffer, payload, len) == 0 && store.loads == 2u && store.load_failures == 0u);
    assert(store.load_cycles == len * 32u);

    /* A release stops a read at once. */
    model_store_release(&store);
    model_store_poll(&store, true);
    assert(chip.bg_active);
    model_store_release(&store);
    assert(!chip.bg_active && chip.bg_stops == 1u && store.holds == MODEL_HOLDS_NOTHING);

    /* A read that fails, or reads something else, is tried again a second later. */
    chip.bg_fail = true;
    model_store_poll(&store, true);
    model_store_poll(&store, true);
    assert(store.load_failures == 1u && store.holds == MODEL_HOLDS_NOTHING);
    chip.bg_fail = false;
    const unsigned starts = chip.bg_starts;
    chip.now += MODEL_RETRY_MS - 1u;
    model_store_poll(&store, true);
    assert(chip.bg_starts == starts);
    chip.now += 1u;
    chip.mem[MODEL_PAYLOAD_OFFSET + 5000u] ^= 1u;
    for (unsigned i = 0; i < 100u && store.load_failures == 1u; ++i) { model_store_poll(&store, true); }
    assert(store.load_failures == 2u && chip.bg_starts == starts + 1u && !model_store_holds(&store));
    chip.mem[MODEL_PAYLOAD_OFFSET + 5000u] ^= 1u;
    chip.now += MODEL_RETRY_MS;
    reload();
    assert(memcmp(buffer, payload, len) == 0 && store.loads == 3u);
}

static void test_upload_of_another_slot(void)
{
    setup();
    static uint8_t pick[MODEL_SLOT_BYTES], other[MODEL_SLOT_BYTES];
    uint8_t pick_header[MODEL_HEADER_BYTES], other_header[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 6u, pick_header, pick);
    assert(upload(0u, pick_header, pick, len) == MODEL_OK);
    assert(model_store_load(&store) == MODEL_OK);

    /* The resident model stays until the commit needs the buffer. */
    make_file(WALKER_COMMAND_ZERO, 7u, other_header, other);
    assert(model_store_begin(&store, 1u, other_header) == MODEL_OK);
    erase();
    assert(model_store_holds(&store));
    for (size_t offset = 0; offset < len; offset += 256u) {
        assert(model_store_write(&store, (uint32_t)offset, other + offset, len - offset < 256u ? len - offset : 256u) == MODEL_OK);
    }
    assert(model_store_commit(&store) == MODEL_OK);
    assert(memcmp(chip.mem + MODEL_SLOT_BYTES, other_header, MODEL_HEADER_BYTES) == 0);
    assert(!model_store_holds(&store) && model_store_resident(&store) != NULL);
    reload();
    assert(memcmp(buffer, pick, len) == 0);

    /* Replacing the resident slot forgets it until the commit, once the chip takes it. */
    chip.stuck_busy = true;
    assert(model_store_begin(&store, 0u, pick_header) == MODEL_BUSY);
    assert(model_store_holds(&store) && store.upload == MODEL_UPLOAD_IDLE);
    chip.stuck_busy = false;
    assert(model_store_begin(&store, 0u, pick_header) == MODEL_OK);
    assert(model_store_resident(&store) == NULL && !model_store_holds(&store));
    erase();
    model_store_poll(&store, true);
    assert(chip.bg_starts == 1u); /* no read back of a slot being written */
}

/* A roll: the roll slot read in over the pick model, then the pick
 * model made resident again and read back in the background, header first. */
static void test_switch_slots(void)
{
    setup();
    static uint8_t pick[MODEL_SLOT_BYTES], roll[MODEL_SLOT_BYTES];
    uint8_t pick_header[MODEL_HEADER_BYTES], roll_header[MODEL_HEADER_BYTES];
    const size_t len = make_file(WALKER_COMMAND_PHASE, 8u, pick_header, pick);
    make_file(WALKER_COMMAND_ZERO, 9u, roll_header, roll);
    assert(upload(0u, pick_header, pick, len) == MODEL_OK && upload(1u, roll_header, roll, len) == MODEL_OK);
    assert(model_store_load(&store) == MODEL_OK && memcmp(buffer, pick, len) == 0);

    model_store_switch(&store, 0u); /* resident already: nothing changes */
    assert(model_store_holds(&store));
    model_store_switch(&store, 1u);
    assert(store.resident_slot == 1u && !model_store_holds(&store) && model_store_resident(&store) == NULL);
    assert(model_store_load(&store) == MODEL_OK && model_store_holds(&store));
    assert(memcmp(buffer, roll, len) == 0 && model_store_resident(&store)->params.command == WALKER_COMMAND_ZERO);

    /* Back to the pick slot: its header, then its payload by DMA, once allowed. */
    model_store_switch(&store, 0u);
    const unsigned transfers = chip.transfers;
    model_store_poll(&store, false);
    assert(chip.transfers == transfers && chip.bg_starts == 0u && model_store_resident(&store) == NULL);
    model_store_poll(&store, true);
    assert(chip.transfers == transfers + 1u && chip.bg_starts == 1u && store.holds == MODEL_HOLDS_READING);
    assert(model_store_resident(&store)->params.command == WALKER_COMMAND_PHASE);
    reload();
    assert(memcmp(buffer, pick, len) == 0);

    /* A switch stops a background read at once. */
    model_store_release(&store);
    model_store_poll(&store, true);
    assert(chip.bg_active);
    model_store_switch(&store, 1u);
    assert(!chip.bg_active && store.holds == MODEL_HOLDS_NOTHING);

    /* An empty slot stays unknown: its header is read once, not at every poll. */
    model_store_switch(&store, 2u);
    const unsigned before = chip.transfers;
    model_store_poll(&store, true);
    model_store_poll(&store, true);
    assert(chip.transfers == before + 1u && model_store_resident(&store) == NULL && store.holds == MODEL_HOLDS_NOTHING);

    /* A header read that fails on the bus is tried again a second later. */
    model_store_switch(&store, 0u);
    chip.fail_on = chip.transfers + 1u;
    model_store_poll(&store, true);
    model_store_poll(&store, true);
    assert(model_store_resident(&store) == NULL && store.retry_wait && chip.transfers == before + 2u);
    chip.now += MODEL_RETRY_MS;
    reload();
    assert(memcmp(buffer, pick, len) == 0);
}

/* The settings log in the chip's last sector: entries appended; a save that finds every entry
 * used erases the sector first, so there is no limit on the number of saves. */
static void test_settings(void)
{
    setup();
    const uint32_t at = CHIP_BYTES - 4096u;
    uint8_t p[MODEL_SETTINGS_BYTES], got[MODEL_SETTINGS_BYTES];
    memset(p, 1, sizeof(p));
    assert(model_store_settings_save(&store, p) == MODEL_BAD_STEP); /* before the load */
    /* Old blackbox data fills the sector: nothing good, nothing free. The load only reads; the first save
     * erases the sector and starts it with itself. */
    assert(model_store_settings_load(&store, got) == MODEL_EMPTY && chip.sector_erases == 0u);
    assert(store.settings_next == MODEL_SETTINGS_ENTRIES);
    assert(model_store_settings_save(&store, p) == MODEL_OK && chip.sector_erases == 1u);
    assert(store.settings_next == 1u && chip.mem[at] == 1u && chip.mem[at + MODEL_SETTINGS_ENTRY] == 0xffu);
    assert(chip.mem[at - 1u] == 0x5au); /* only the sector */

    /* Saves append without erasing; the last one holds after a restart. */
    for (uint8_t i = 2; i <= 3u; ++i) {
        memset(p, i, sizeof(p));
        assert(model_store_settings_save(&store, p) == MODEL_OK);
    }
    assert(store.settings_next == 3u && chip.mem[at + 2u * MODEL_SETTINGS_ENTRY] == 3u && chip.sector_erases == 1u);
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_settings_load(&store, got) == MODEL_OK && got[0] == 3u && got[11] == 3u);
    assert(store.settings_next == 3u && chip.sector_erases == 1u);

    /* A damaged last entry (power lost while programming): the one before holds; the damaged one stays used. */
    chip.mem[at + 2u * MODEL_SETTINGS_ENTRY + 5u] ^= 0x10u;
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_settings_load(&store, got) == MODEL_OK && got[0] == 2u && store.settings_next == 3u);

    /* Every entry used: the next save erases the sector and starts it again, the new entry alone in it. */
    memset(p, 9, sizeof(p));
    while (store.settings_next < MODEL_SETTINGS_ENTRIES) { assert(model_store_settings_save(&store, p) == MODEL_OK); }
    assert(chip.sector_erases == 1u);
    memset(p, 10, sizeof(p));
    assert(model_store_settings_save(&store, p) == MODEL_OK && chip.sector_erases == 2u && store.settings_next == 1u);
    assert(chip.mem[at] == 10u && chip.mem[at + MODEL_SETTINGS_ENTRY] == 0xffu);
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_settings_load(&store, got) == MODEL_OK && got[0] == 10u && store.settings_next == 1u);

    /* A program that fails on the bus uses up its entry; the chip busy with an erase, or a background read, refuses. */
    chip.fail_on = chip.transfers + 2u; /* write enable, then the program */
    assert(model_store_settings_save(&store, p) == MODEL_SPI_ERROR);
    chip.fail_on = 0u;
    assert(store.settings_next == 2u);
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t header[MODEL_HEADER_BYTES];
    make_file(WALKER_COMMAND_PHASE, 10u, header, payload);
    assert(model_store_begin(&store, 0u, header) == MODEL_OK && store.upload == MODEL_UPLOAD_ERASING);
    assert(model_store_settings_save(&store, p) == MODEL_BUSY);
    erase();
    assert(model_store_settings_save(&store, p) == MODEL_OK);

    /* No chip: nothing loads. */
    chip.jedec[0] = 0xff;
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_settings_load(&store, got) == MODEL_NO_CHIP && model_store_settings_save(&store, p) == MODEL_NO_CHIP);
}

/* A framed calibration record of len bytes, its content seed. */
static void calib_record(uint8_t *r, size_t len, uint8_t seed)
{
    memset(r, seed, len);
    memcpy(r, "DOCL", 4u);
    put16(r + 4, (uint16_t)len);
    put32(r + len - 4u, model_crc32(0u, r, len - 4u));
}

/* The calibration log in the sector below the settings. */
static void test_calibration_log(void)
{
    setup();
    const uint32_t at = CHIP_BYTES - 8192u;
    assert(store.calib.address == at && store.settings_address == CHIP_BYTES - 4096u && store.slots == 3u);
    uint8_t r[EXT_FLASH_PAGE], got[EXT_FLASH_PAGE];
    uint8_t found = 99u;
    calib_record(r, 252u, 1u);
    assert(model_calib_framed(r));
    assert(model_store_calib_save(&store, r, 252u) == MODEL_BAD_STEP); /* before the load */
    /* Old blackbox data fills the sector: none good, all used, so the load erases it. */
    memset(got, 0x33, sizeof(got));
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_DAMAGED);
    assert(chip.sector_erases == 1u && model_store_calib_left(&store) == MODEL_CALIB_RECORDS && got[0] == 0x33u);
    assert(chip.mem[at] == 0xffu && chip.mem[at - 1u] == 0x5au && chip.mem[at + 4096u] == 0x5au); /* only that sector */
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NONE && chip.sector_erases == 1u);

    /* Saves append a page each, without erasing; the last one holds after a restart. */
    for (uint8_t i = 1; i <= 3u; ++i) {
        calib_record(r, 252u, i);
        assert(model_store_calib_save(&store, r, 252u) == MODEL_OK);
    }
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 3u && chip.mem[at + 512u + 8u] == 3u);
    assert(chip.mem[at + 512u + 252u] == 0xffu && chip.sector_erases == 1u);
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_left(&store) == 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NEWEST && got[8] == 3u);
    assert(memcmp(got, chip.mem + at + 512u, EXT_FLASH_PAGE) == 0 && model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 3u);

    /* A damaged last record (power lost while programming): the one before holds, and the load says so. */
    chip.mem[at + 512u + 100u] ^= 0x10u;
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_OLDER && got[8] == 2u);
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 3u);

    /* Not framed, or a length that disagrees: refused before anything is written. */
    calib_record(r, 252u, 4u);
    r[9] ^= 1u;
    assert(model_store_calib_save(&store, r, 252u) == MODEL_BAD_HEADER);
    calib_record(r, 252u, 4u);
    assert(model_store_calib_save(&store, r, 200u) == MODEL_BAD_HEADER && model_store_calib_save(&store, r, 8u) == MODEL_BAD_HEADER);
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 3u);
    calib_record(r, 256u, 4u); /* a whole page */
    assert(model_store_calib_save(&store, r, 256u) == MODEL_OK);

    /* More than half used: the next load erases the sector and writes the last good record back. */
    for (uint8_t i = 5; i <= 9u; ++i) {
        calib_record(r, 252u, i);
        assert(model_store_calib_save(&store, r, 252u) == MODEL_OK);
    }
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 9u);
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NEWEST && got[8] == 9u);
    assert(chip.sector_erases == 2u && model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 1u);
    assert(chip.mem[at + 8u] == 9u && chip.mem[at + 256u] == 0xffu);
    /* Eight used: no erase */
    for (uint8_t i = 10; i <= 16u; ++i) {
        calib_record(r, 252u, i);
        assert(model_store_calib_save(&store, r, 252u) == MODEL_OK);
    }
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && got[8] == 16u && chip.sector_erases == 2u);
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 8u);

    /* Full: the next save erases the sector and starts again at the first page, as often as it takes. */
    while (model_store_calib_left(&store) > 0u) { assert(model_store_calib_save(&store, r, 252u) == MODEL_OK); }
    for (uint8_t round = 0; round < 3u; ++round) {
        const unsigned erases = chip.sector_erases;
        calib_record(r, 252u, (uint8_t)(40u + round));
        assert(model_store_calib_save(&store, r, 252u) == MODEL_OK);
        assert(chip.sector_erases == erases + 1u && model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 1u);
        assert(chip.mem[at + 8u] == 40u + round && chip.mem[at + 256u] == 0xffu);
        while (model_store_calib_left(&store) > 0u) { assert(model_store_calib_save(&store, r, 252u) == MODEL_OK); }
    }
    /* What a boot finds afterwards is the last one saved. */
    calib_record(r, 252u, 77u);
    assert(model_store_calib_save(&store, r, 252u) == MODEL_OK);
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NEWEST && got[8] == 77u);
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 1u);

    /* The settings beside it are their own. */
    uint8_t s[MODEL_SETTINGS_BYTES], sgot[MODEL_SETTINGS_BYTES];
    memset(s, 7, sizeof(s));
    assert(model_store_settings_load(&store, sgot) == MODEL_EMPTY && model_store_settings_save(&store, s) == MODEL_OK);
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && got[8] == 77u && found == MODEL_CALIB_NEWEST);
    assert(model_store_settings_load(&store, sgot) == MODEL_OK && sgot[0] == 7u);

    /* A program the chip gets wrong, one that fails on the bus, an erase going on, a read that fails, no chip. */
    calib_record(r, 252u, 0x20u);
    chip.stuck_bit_at = (long)(at + 256u * store.calib.next + 8u);
    assert(model_store_calib_save(&store, r, 252u) == MODEL_CRC_MISMATCH);
    chip.stuck_bit_at = -1;
    chip.fail_on = chip.transfers + 2u;
    assert(model_store_calib_save(&store, r, 252u) == MODEL_SPI_ERROR);
    chip.fail_on = 0u;
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 3u); /* failed pages stay used */
    static uint8_t payload[MODEL_SLOT_BYTES];
    uint8_t header[MODEL_HEADER_BYTES];
    make_file(WALKER_COMMAND_PHASE, 11u, header, payload);
    assert(model_store_begin(&store, 0u, header) == MODEL_OK);
    assert(model_store_calib_save(&store, r, 252u) == MODEL_BUSY);
    assert(model_store_calib_load(&store, got, &found) == MODEL_BUSY);
    erase();
    chip.fail_on = chip.transfers + 1u;
    assert(model_store_calib_load(&store, got, &found) == MODEL_SPI_ERROR && model_store_calib_left(&store) == 0u);
    chip.fail_on = 0u;
    chip.jedec[0] = 0xff;
    model_store_init(&store, &io, buffer, sizeof(buffer), 0u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_NO_CHIP && model_store_calib_save(&store, r, 252u) == MODEL_NO_CHIP);
}

static void actions_record(uint8_t *r, size_t len, uint8_t seed)
{
    calib_record(r, len, seed);
    memcpy(r, "DOAC", 4u);
    put32(r + len - 4u, model_crc32(0u, r, len - 4u));
}

/* The actions' log: the same kind of log as the calibration's, in the sector below it, with
 * records of its own magic up to two pages long; neither log reads or touches the other's. */
static void test_actions_log(void)
{
    setup();
    const uint32_t at = CHIP_BYTES - 12288u, calib_at = CHIP_BYTES - 8192u;
    assert(store.actions.address == at && store.calib.address == calib_at && store.slots == 3u);
    assert(MODEL_ACTIONS_RECORDS == 8u);
    static uint8_t r[MODEL_ACTIONS_RECORD_MAX], got[MODEL_ACTIONS_RECORD_MAX];
    uint8_t found = 99u;
    calib_record(r, 86u, 1u);
    assert(!model_actions_framed(r)); /* a calibration record is not one */
    actions_record(r, 411u, 1u);      /* the table's size, past one page */
    assert(model_actions_framed(r) && !model_calib_framed(r));
    assert(model_store_actions_save(&store, r, 411u) == MODEL_BAD_STEP); /* before the load */
    /* the old blackbox data: damaged, and wiped by the load as the calibration's log is */
    assert(model_store_actions_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_DAMAGED);
    assert(model_store_actions_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NONE);
    assert(model_store_actions_left(&store) == MODEL_ACTIONS_RECORDS);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_DAMAGED);
    static uint8_t calib[MODEL_ACTIONS_RECORD_MAX];
    calib_record(calib, 252u, 7u);
    assert(model_store_calib_save(&store, calib, 252u) == MODEL_OK);
    assert(model_store_calib_save(&store, r, 411u) == MODEL_BAD_HEADER); /* each log takes its own records, */
    actions_record(calib, 252u, 7u);
    memcpy(calib, "DOCL", 4u);
    assert(model_store_actions_save(&store, calib, 252u) == MODEL_BAD_HEADER);
    actions_record(r, MODEL_ACTIONS_RECORD_MAX + 1u - 4u, 2u); /* and no longer than its pages */
    put16(r + 4, MODEL_ACTIONS_RECORD_MAX + 1u);
    assert(model_store_actions_save(&store, r, MODEL_ACTIONS_RECORD_MAX + 1u) == MODEL_BAD_HEADER);
    /* a record over two pages, each page programmed on its own, read back whole */
    actions_record(r, 411u, 3u);
    const unsigned programs = chip.programs;
    assert(model_store_actions_save(&store, r, 411u) == MODEL_OK && chip.programs == programs + 2u);
    assert(memcmp(chip.mem + at, r, 411u) == 0 && model_store_actions_left(&store) == MODEL_ACTIONS_RECORDS - 1u);
    assert(model_store_actions_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NEWEST);
    assert(memcmp(got, r, 411u) == 0);
    /* no limit on the saves: past the last record the sector is erased first */
    for (uint8_t i = 0u; i < 2u * MODEL_ACTIONS_RECORDS + 2u; ++i) {
        actions_record(r, 411u, i);
        assert(model_store_actions_save(&store, r, 411u) == MODEL_OK);
    }
    assert(model_store_actions_left(&store) == MODEL_ACTIONS_RECORDS - 3u);
    assert(memcmp(chip.mem + at + 2u * MODEL_ACTIONS_RECORD_MAX, r, 411u) == 0);
    assert(model_store_actions_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NEWEST && got[8] == r[8]);
    /* more than half the records used: a boot compacts the log, the newest first */
    for (unsigned i = 0u; i < 2u; ++i) { assert(model_store_actions_save(&store, r, 411u) == MODEL_OK); }
    assert(model_store_actions_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NEWEST);
    assert(model_store_actions_left(&store) == MODEL_ACTIONS_RECORDS - 1u && memcmp(chip.mem + at, r, 411u) == 0);
    /* a record half written (the second page still erased): damaged, the one before is used */
    actions_record(got, 411u, 0x44u);
    memcpy(chip.mem + at + MODEL_ACTIONS_RECORD_MAX, got, EXT_FLASH_PAGE);
    assert(model_store_actions_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_OLDER);
    assert(memcmp(got, r, 411u) == 0 && model_store_actions_left(&store) == MODEL_ACTIONS_RECORDS - 2u);
    assert(model_store_calib_load(&store, got, &found) == MODEL_OK && found == MODEL_CALIB_NEWEST && got[8] == 7u);
    assert(model_store_calib_left(&store) == MODEL_CALIB_RECORDS - 1u);
}

int main(void)
{
    test_crc32();
    test_header_checks();
    test_exported_walk_image();
    test_upload_then_load();
    test_bad_upload_leaves_the_slot_empty();
    test_flash_errors();
    test_reads_back_after_a_release();
    test_upload_of_another_slot();
    test_switch_slots();
    test_settings();
    test_clear();
    test_calibration_log();
    test_actions_log();
    puts("model store tests passed");
    return 0;
}
