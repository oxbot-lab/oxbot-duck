#ifndef DUCK_CRSF_H
#define DUCK_CRSF_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CRSF_CHANNELS 16u
#define CRSF_LINK_STATS_SIZE 10u
#define CRSF_MAX_FRAME 64u
#define CRSF_SNAPSHOT_SIZE 64u
#define CRSF_SNAPSHOT_VERSION 1u /* the snapshot's first byte: RC's version (BRIDGE_RC_VERSION) */
#define CRSF_BIND_FRAME_SIZE 9u

/* Receive-only CRSF (ELRS) parser. Keeps the newest RC channels and link
 * statistics; it never transmits and holds no failsafe policy (the host does).
 * Fed byte by byte from the main loop, never from an interrupt. The only frame
 * the firmware sends the receiver is the bind command below (RX_BIND). */
typedef struct {
    uint8_t buffer[CRSF_MAX_FRAME];
    size_t len;
    bool has_channels, has_link;
    uint32_t channels_ms, link_ms;
    uint16_t channels[CRSF_CHANNELS]; /* Raw 11-bit values, centre 992. */
    uint8_t link[CRSF_LINK_STATS_SIZE]; /* Raw 0x14 payload. */
    uint32_t rc_frames, crc_errors;
} crsf_t;

void crsf_init(crsf_t *crsf);
void crsf_feed(crsf_t *crsf, uint8_t byte, uint32_t now_ms);
/* Little-endian wire snapshot. Ages are UINT32_MAX until the first frame of
 * that kind; unsigned millisecond subtraction is safe across timer wrap.
 * uart_errors are counted by the board's receive interrupt. */
size_t crsf_snapshot(const crsf_t *crsf, uint32_t now_ms, uint32_t uart_errors,
                     uint8_t *out, size_t capacity);
uint8_t crsf_crc8(const uint8_t *bytes, size_t len);
/* The ELRS bind command a flight controller sends its receiver, the same nine
 * bytes as Betaflight's bind_rx: COMMAND (0x32) to the receiver (0xEC) from
 * the controller (0xC8), receiver sub-command 0x10, bind 0x01, then the command
 * CRC (polynomial 0xBA) and the frame CRC. Writes nothing and returns
 * CRSF_BIND_FRAME_SIZE when capacity is too small. */
size_t crsf_bind_frame(uint8_t *out, size_t capacity);
#endif
