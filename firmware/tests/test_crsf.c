/* CRSF parser tests with hand-built frames; no UART or receiver is accessed. */
#include "crsf.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint32_t u32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }
static uint16_t u16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }

/* Returns the frame length: sync, length, type, payload, CRC over type+payload. */
static size_t frame(uint8_t *out, uint8_t sync, uint8_t type, const uint8_t *payload, size_t len)
{
    out[0] = sync; out[1] = (uint8_t)(len + 2u); out[2] = type;
    memcpy(out + 3u, payload, len);
    out[3u + len] = crsf_crc8(out + 2u, len + 1u);
    return len + 4u;
}

static size_t rc_frame(uint8_t *out, const uint16_t channels[CRSF_CHANNELS])
{
    uint8_t payload[22] = {0};
    for (unsigned i = 0; i < CRSF_CHANNELS; ++i) {
        for (unsigned bit = 0; bit < 11u; ++bit) {
            if (channels[i] & (1u << bit)) {
                const unsigned at = 11u * i + bit;
                payload[at / 8u] |= (uint8_t)(1u << (at % 8u));
            }
        }
    }
    return frame(out, 0xC8u, 0x16u, payload, sizeof(payload));
}

static void feed(crsf_t *crsf, const uint8_t *bytes, size_t len, uint32_t now)
{
    for (size_t i = 0; i < len; ++i) { crsf_feed(crsf, bytes[i], now); }
}

static void pattern(uint16_t channels[CRSF_CHANNELS], unsigned seed)
{
    for (unsigned i = 0; i < CRSF_CHANNELS; ++i) { channels[i] = (uint16_t)((172u + 101u * i + seed) & 0x7FFu); }
}

static void test_empty_snapshot_and_small_buffer(void)
{
    crsf_t crsf;
    uint8_t out[CRSF_SNAPSHOT_SIZE];
    crsf_init(&crsf);
    memset(out, 0xAA, sizeof(out));
    assert(crsf_snapshot(&crsf, 5u, 0u, out, sizeof(out) - 1u) == CRSF_SNAPSHOT_SIZE);
    assert(out[0] == 0xAAu); /* Too small: nothing written. */
    assert(crsf_snapshot(&crsf, 5u, 3u, out, sizeof(out)) == CRSF_SNAPSHOT_SIZE);
    /* Version 2: 64 bytes, the fields packed with no reserved bytes between them. */
    assert(CRSF_SNAPSHOT_SIZE == 64u && out[0] == 1u && out[1] == 0u);
    assert(u32(out + 2u) == UINT32_MAX && u32(out + 6u) == UINT32_MAX);
    assert(u32(out + 10u) == 0u && u32(out + 14u) == 0u && u32(out + 18u) == 3u);
}

static void test_channels_byte_by_byte(void)
{
    crsf_t crsf;
    uint16_t channels[CRSF_CHANNELS];
    uint8_t bytes[CRSF_MAX_FRAME], out[CRSF_SNAPSHOT_SIZE];
    crsf_init(&crsf);
    pattern(channels, 0u);
    channels[0] = 172u; channels[4] = 1811u; channels[15] = 0x7FFu;
    const size_t len = rc_frame(bytes, channels);
    feed(&crsf, bytes, len - 1u, 100u);
    assert(!crsf.has_channels); /* Incomplete until the CRC byte arrives. */
    crsf_feed(&crsf, bytes[len - 1u], 120u);
    assert(crsf.has_channels && crsf.rc_frames == 1u && crsf.len == 0u);
    assert(memcmp(crsf.channels, channels, sizeof(channels)) == 0);
    crsf_snapshot(&crsf, 135u, 0u, out, sizeof(out));
    assert(out[1] == 1u && u32(out + 2u) == 15u && u32(out + 10u) == 1u);
    for (unsigned i = 0; i < CRSF_CHANNELS; ++i) { assert(u16(out + 32u + 2u * i) == channels[i]); }
}

static void test_link_statistics(void)
{
    crsf_t crsf;
    const uint8_t link[CRSF_LINK_STATS_SIZE] = {45u, 50u, 100u, 9u, 0u, 7u, 3u, 60u, 98u, 8u};
    uint8_t bytes[CRSF_MAX_FRAME], out[CRSF_SNAPSHOT_SIZE];
    crsf_init(&crsf);
    feed(&crsf, bytes, frame(bytes, 0xC8u, 0x14u, link, sizeof(link)), 40u);
    assert(crsf.has_link && !crsf.has_channels && crsf.rc_frames == 0u);
    crsf_snapshot(&crsf, 41u, 0u, out, sizeof(out));
    assert(out[1] == 2u && u32(out + 2u) == UINT32_MAX && u32(out + 6u) == 1u);
    assert(memcmp(out + 22u, link, sizeof(link)) == 0);
}

static void test_crc_error_and_garbage_resynchronise(void)
{
    crsf_t crsf;
    uint16_t channels[CRSF_CHANNELS];
    uint8_t good[CRSF_MAX_FRAME], bad[CRSF_MAX_FRAME];
    const uint8_t garbage[] = {0x00u, 0x13u, 0xFFu, 0xC8u, 0x01u, 0xEEu, 0x7Fu};
    crsf_init(&crsf);
    pattern(channels, 3u);
    const size_t len = rc_frame(good, channels);
    memcpy(bad, good, len);
    bad[10] ^= 0x40u;
    feed(&crsf, garbage, sizeof(garbage), 1u); /* Includes a sync with an impossible length. */
    feed(&crsf, bad, len, 2u);
    assert(crsf.crc_errors == 1u && !crsf.has_channels);
    feed(&crsf, good, len, 3u);
    assert(crsf.has_channels && crsf.rc_frames == 1u);
    assert(memcmp(crsf.channels, channels, sizeof(channels)) == 0);
}

static void test_false_sync_does_not_swallow_the_real_frame(void)
{
    crsf_t crsf;
    uint16_t channels[CRSF_CHANNELS];
    uint8_t bytes[2u + CRSF_MAX_FRAME];
    crsf_init(&crsf);
    pattern(channels, 9u);
    /* A stray sync byte whose "length" spans into the real frame: its CRC
     * fails, and rescanning from the next byte must still find the frame. */
    bytes[0] = 0xEAu; bytes[1] = 0x0Au;
    const size_t len = rc_frame(bytes + 2u, channels);
    feed(&crsf, bytes, len + 2u, 7u);
    assert(crsf.has_channels && crsf.rc_frames == 1u && crsf.crc_errors == 1u);
    assert(memcmp(crsf.channels, channels, sizeof(channels)) == 0);
}

static void test_other_types_and_short_payloads_ignored(void)
{
    crsf_t crsf;
    const uint8_t payload[21] = {0};
    uint8_t bytes[CRSF_MAX_FRAME];
    crsf_init(&crsf);
    feed(&crsf, bytes, frame(bytes, 0xC8u, 0x16u, payload, sizeof(payload)), 1u); /* 21 < 22 bytes. */
    feed(&crsf, bytes, frame(bytes, 0xC8u, 0x14u, payload, 9u), 1u);
    feed(&crsf, bytes, frame(bytes, 0xC8u, 0x29u, payload, sizeof(payload)), 1u);
    assert(!crsf.has_channels && !crsf.has_link && crsf.crc_errors == 0u && crsf.len == 0u);
}

static void test_age_across_clock_wrap(void)
{
    crsf_t crsf;
    uint16_t channels[CRSF_CHANNELS];
    uint8_t bytes[CRSF_MAX_FRAME], out[CRSF_SNAPSHOT_SIZE];
    crsf_init(&crsf);
    pattern(channels, 1u);
    feed(&crsf, bytes, rc_frame(bytes, channels), UINT32_MAX - 4u);
    crsf_snapshot(&crsf, 5u, 0u, out, sizeof(out));
    assert(u32(out + 2u) == 10u);
}

/* The ELRS bind command a flight controller sends (CRSF COMMAND 0x32 to the
 * receiver 0xEC from the controller 0xC8, receiver sub-command 0x10, bind 0x01).
 * Expected bytes worked out independently in Python: the command CRC uses
 * polynomial 0xBA over type..sub-command, the frame CRC 0xD5 over type..command
 * CRC. A short buffer is left untouched and the needed size returned. */
static void test_bind_frame(void)
{
    static const uint8_t expected[CRSF_BIND_FRAME_SIZE] = {0xC8u, 0x07u, 0x32u, 0xECu, 0xC8u,
                                                           0x10u, 0x01u, 0x9Eu, 0xE8u};
    uint8_t out[CRSF_BIND_FRAME_SIZE + 1u];
    memset(out, 0xAA, sizeof(out));
    assert(crsf_bind_frame(out, CRSF_BIND_FRAME_SIZE - 1u) == CRSF_BIND_FRAME_SIZE && out[0] == 0xAAu);
    assert(crsf_bind_frame(out, sizeof(out)) == CRSF_BIND_FRAME_SIZE);
    assert(memcmp(out, expected, sizeof(expected)) == 0 && out[CRSF_BIND_FRAME_SIZE] == 0xAAu);
    /* Its frame CRC is the one every CRSF device checks: our own parser accepts
     * the frame (and ignores the type) without counting a CRC error. */
    crsf_t crsf;
    crsf_init(&crsf);
    feed(&crsf, out, CRSF_BIND_FRAME_SIZE, 1u);
    assert(crsf.crc_errors == 0u && crsf.len == 0u && !crsf.has_channels && !crsf.has_link);
}

int main(void)
{
    test_empty_snapshot_and_small_buffer();
    test_channels_byte_by_byte();
    test_link_statistics();
    test_crc_error_and_garbage_resynchronise();
    test_false_sync_does_not_swallow_the_real_frame();
    test_other_types_and_short_payloads_ignored();
    test_age_across_clock_wrap();
    test_bind_frame();
    puts("crsf: channels, link statistics, CRC/length resync, false sync, wrap, snapshot and bind frame passed");
    return 0;
}
