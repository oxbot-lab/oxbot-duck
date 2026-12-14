#include "crsf.h"

#include <string.h>

#define TYPE_LINK_STATS 0x14u
#define TYPE_RC_CHANNELS 0x16u
#define RC_PAYLOAD_SIZE 22u

static void put16(uint8_t *out, uint16_t value)
{
    out[0] = (uint8_t)value; out[1] = (uint8_t)(value >> 8);
}
static void put32(uint8_t *out, uint32_t value)
{
    for (unsigned i = 0; i < 4u; ++i) { out[i] = (uint8_t)(value >> (8u * i)); }
}

static bool sync_byte(uint8_t byte)
{
    return byte == 0xC8u || byte == 0xEAu || byte == 0xECu || byte == 0xEEu;
}

static uint8_t crc8(const uint8_t *bytes, size_t len, uint8_t polynomial)
{
    uint8_t crc = 0u;
    for (size_t i = 0; i < len; ++i) {
        crc ^= bytes[i];
        for (unsigned bit = 0; bit < 8u; ++bit) {
            crc = (crc & 0x80u) ? (uint8_t)((crc << 1) ^ polynomial) : (uint8_t)(crc << 1);
        }
    }
    return crc;
}

/* DVB-S2 多项式 0xD5，对帧的类型和数据算。 */
uint8_t crsf_crc8(const uint8_t *bytes, size_t len) { return crc8(bytes, len, 0xD5u); }

size_t crsf_bind_frame(uint8_t *out, size_t capacity)
{
    if (capacity < CRSF_BIND_FRAME_SIZE) { return CRSF_BIND_FRAME_SIZE; }
    out[0] = 0xC8u;                           /* 同步字节 */
    out[1] = (uint8_t)(CRSF_BIND_FRAME_SIZE - 2u); /* 从类型到帧 CRC */
    out[2] = 0x32u;                           /* COMMAND */
    out[3] = 0xECu;                           /* 发给接收机 */
    out[4] = 0xC8u;                           /* 来自飞控 */
    out[5] = 0x10u;                           /* 接收机的命令 */
    out[6] = 0x01u;                           /* 对频 */
    out[7] = crc8(out + 2u, 5u, 0xBAu);       /* 命令 CRC */
    out[8] = crsf_crc8(out + 2u, 6u);         /* 帧 CRC */
    return CRSF_BIND_FRAME_SIZE;
}

static void handle(crsf_t *crsf, uint8_t type, const uint8_t *payload, size_t len, uint32_t now_ms)
{
    if (type == TYPE_RC_CHANNELS && len >= RC_PAYLOAD_SIZE) {
        uint32_t bits = 0u;
        unsigned held = 0u, byte = 0u;
        for (unsigned i = 0; i < CRSF_CHANNELS; ++i) {
            while (held < 11u) { bits |= (uint32_t)payload[byte++] << held; held += 8u; }
            crsf->channels[i] = (uint16_t)(bits & 0x7FFu);
            bits >>= 11; held -= 11u;
        }
        crsf->has_channels = true;
        crsf->channels_ms = now_ms;
        ++crsf->rc_frames;
    } else if (type == TYPE_LINK_STATS && len >= CRSF_LINK_STATS_SIZE) {
        memcpy(crsf->link, payload, CRSF_LINK_STATS_SIZE);
        crsf->has_link = true;
        crsf->link_ms = now_ms;
    }
}

static void drop(crsf_t *crsf, size_t count)
{
    memmove(crsf->buffer, crsf->buffer + count, crsf->len - count);
    crsf->len -= count;
}

void crsf_init(crsf_t *crsf)
{
    memset(crsf, 0, sizeof(*crsf));
}

void crsf_feed(crsf_t *crsf, uint8_t byte, uint32_t now_ms)
{
    crsf->buffer[crsf->len++] = byte;
    /* 重新同步的办法和逐字节扫缓冲区一样：同步字节、长度或者 CRC 不对，就丢掉一个字节，
     * 从下一个字节重新找。 */
    while (crsf->len > 0u) {
        if (!sync_byte(crsf->buffer[0])) { drop(crsf, 1u); continue; }
        if (crsf->len < 2u) { return; }
        const size_t body = crsf->buffer[1];
        if (body < 2u || body > CRSF_MAX_FRAME - 2u) { drop(crsf, 1u); continue; }
        const size_t total = body + 2u;
        if (crsf->len < total) { return; }
        if (crsf_crc8(crsf->buffer + 2u, body - 1u) != crsf->buffer[total - 1u]) {
            ++crsf->crc_errors;
            drop(crsf, 1u);
            continue;
        }
        handle(crsf, crsf->buffer[2], crsf->buffer + 3u, body - 2u, now_ms);
        drop(crsf, total);
    }
}

size_t crsf_snapshot(const crsf_t *crsf, uint32_t now_ms, uint32_t uart_errors,
                     uint8_t *out, size_t capacity)
{
    if (capacity < CRSF_SNAPSHOT_SIZE) { return CRSF_SNAPSHOT_SIZE; }
    memset(out, 0, CRSF_SNAPSHOT_SIZE);
    out[0] = CRSF_SNAPSHOT_VERSION;
    out[1] = (uint8_t)((crsf->has_channels ? 1u : 0u) | (crsf->has_link ? 2u : 0u));
    put32(out + 2u, crsf->has_channels ? (uint32_t)(now_ms - crsf->channels_ms) : UINT32_MAX);
    put32(out + 6u, crsf->has_link ? (uint32_t)(now_ms - crsf->link_ms) : UINT32_MAX);
    put32(out + 10u, crsf->rc_frames);
    put32(out + 14u, crsf->crc_errors);
    put32(out + 18u, uart_errors);
    memcpy(out + 22u, crsf->link, CRSF_LINK_STATS_SIZE);
    for (unsigned i = 0; i < CRSF_CHANNELS; ++i) { put16(out + 32u + 2u * i, crsf->channels[i]); }
    _Static_assert(22u + CRSF_LINK_STATS_SIZE == 32u && 32u + 2u * CRSF_CHANNELS == CRSF_SNAPSHOT_SIZE, "RC layout");
    return CRSF_SNAPSHOT_SIZE;
}
