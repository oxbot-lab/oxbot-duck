#ifndef DUCK_HOST_H
#define DUCK_HOST_H
/* The three host endpoints (docs/protocol.md): USB, a computer on the GPS connector's UART7
 * and the phone through the Bluetooth chip's UART1. Each is a bridge core (bridge.h), and all three
 * may ask the same. Here are the requests the core hands on, and in one place (needs) what
 * each needs of the servo bus: the bus is the walker's from the stand-up to the stop, else the one
 * endpoint's that holds the torque lease, and any endpoint's DISARM ends both.
 * No hardware access: the board comes in as a host_io_t and one host_port_t per endpoint. */
#include "bridge.h"
#include "calib.h"
#include "status.h"
#include "walker.h"

/* One endpoint's byte link (usb_link.h, uart_link.h, bt_link.h). */
typedef struct {
    /* One more after every reset of the link; a request from before a reset is dropped. */
    uint32_t (*epoch)(void);
    /* Optional: called while a servo reply is awaited (USB is polled, the UARTs have IRQs). */
    void (*poll)(void);
    bridge_diagnostic_stage_t changed_stage; /* BUS_DIAGNOSTICS, when the link was reset during an exchange */
    /* A whole frame or nothing, without waiting. */
    bool (*emit)(void *user, const uint8_t *bytes, size_t len);
    bool (*read_byte)(uint8_t *byte);
    size_t (*tx_free)(void);
    /* True once after the link dropped its queues (reset, suspend, UART error, overflow). */
    bool (*take_reset)(void);
} host_port_t;

typedef struct {
    /* INFO: the chip's unique ID, in the order the USB serial number prints it (board.h's board_serial). */
    uint8_t serial[BRIDGE_INFO_SERIAL_SIZE];
    /* INFO byte 3: this boot's reset flags, BRIDGE_RESET_* (board.h's board_reset_flags). */
    uint8_t reset_flags;
    /* The GPS connector has the audio board: SOUND is answered (sound.h). */
    bool audio_board;
    uint32_t (*millis)(void);
    /* One exchange on the servo bus for the endpoint whose board_link_t link is (board.h's
     * board_exchange), and the broadcast torque off. */
    bridge_reason_t (*exchange)(void *link, const uint8_t *tx, size_t tx_len, uint8_t *rx, size_t rx_capacity,
                                size_t *rx_len, uint16_t timeout_ms, bool expect_reply);
    bool (*torque_off)(void *user);
    /* Read-only snapshots for BUS_DIAGNOSTICS, BUS_TRACE, IMU and RC, NULL where the board has
     * none: at most capacity bytes, the count returned (more than capacity reports an overflow). Each
     * is a copy of what is already there: it sends nothing, changes no pin, flag or lease, and the
     * fixed ones (all but the trace) are exactly their BRIDGE_*_SIZE. */
    size_t (*bus_diagnostics)(void *user, uint8_t *out, size_t capacity);
    size_t (*bus_trace)(void *user, uint8_t *out, size_t capacity);
    size_t (*imu)(void *user, uint8_t *out, size_t capacity);
    size_t (*rc)(void *user, uint8_t *out, size_t capacity);
    /* SERVO_INFO: every servo's registers, SERVO_INFO_SIZE bytes (servo_io.h). */
    size_t (*servo_info)(uint8_t *out);
    /* Optional, NULL when the board has no receiver: bytes to it, for RX_BIND. */
    bool (*rc_send)(const uint8_t *bytes, size_t len);
    /* The board's part of STATUS; *board is zero before. */
    void (*status)(status_board_t *board);
} host_io_t;

/* The endpoints, which differ in nothing but their links. The walker and the calibration are the
 * caller's, used from the first request on. */
void host_init(const host_io_t *io, const host_port_t *usb, const host_port_t *uart7, const host_port_t *phone,
               walker_t *walker, calib_t *calib);
/* Every main-loop turn, before host_read: link resets, half frames and leases that ran out. */
void host_tick(void);
/* One byte from each endpoint; a complete request is answered at once. */
void host_read(void);
/* walker_io_t.bus_free: no endpoint holds a torque lease, and no BOOTLOADER is pending (its OK means
 * the reboot comes, so the walker does not stand up in the 0.1 s before it). */
bool host_bus_free(void *user);
/* calib_io_t.busy: DONE, or why the servo bus is not free for a capture: WALKING, or LEASED by any
 * endpoint. The same rule the requests get (host.c's needs). */
bridge_reason_t host_bus_taken(void *user);
/* walker_io_t.read_app: the newest DRIVE and its age. */
bool host_read_app(void *user, walker_app_t *app, uint32_t *age_ms);
/* BOOTLOADER was accepted at *requested_ms: the caller restarts the board into the ROM loader. */
bool host_dfu_requested(uint32_t *requested_ms);

#endif
