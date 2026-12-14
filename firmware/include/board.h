#ifndef DUCK_BOARD_H
#define DUCK_BOARD_H
#include "bridge.h"
#include "ext_flash.h"
/* Identifies the upstream session owning this exchange. A UART transaction must
 * not be cancelled by an unrelated USB reset. NULL user retains legacy USB. */
typedef struct {
    uint32_t (*epoch)(void);
    void (*poll)(void);
    bridge_diagnostic_stage_t changed_stage;
    /* Captured before accepting the request's latest input byte, never recaptured
     * at dispatch after a possible asynchronous transport reset. */
    uint32_t request_epoch;
} board_link_t;
/* Reads this boot's reset flags (BRIDGE_RESET_*) and clears them; first thing in board_init. */
void board_init(void);
/* This boot's reset flags, for INFO byte 3. */
uint8_t board_reset_flags(void);
/* The chip's unique ID (BOARD_UID_ADDRESS), twelve bytes, each of its three words high byte first:
 * as hex they are the USB serial number, which usb_link_init makes from this. INFO carries it. */
void board_serial(uint8_t out[BRIDGE_INFO_SERIAL_SIZE]);
void board_imu_init(void);
void board_imu_poll(void);
size_t board_imu(void *user, uint8_t *out, size_t capacity);
/* Newest sample if ready, valid and at most IMU_STALE_MS old. */
bool board_imu_sample(int16_t accel[3], int16_t gyro[3]);
/* The same, with the sample's sequence number (one more per new sample). */
bool board_imu_latest(int16_t accel[3], int16_t gyro[3], uint32_t *sequence);
void board_rc_init(void);
void board_rc_poll(void);
size_t board_rc(void *user, uint8_t *out, size_t capacity);
/* Sends bytes to the onboard receiver (UART4 TX), blocking until the last stop
 * bit has left; false on a stuck UART or when the board has no receiver. The
 * TX pin leaves its reset state on the first call. Only RX_BIND uses it. */
bool board_rc_send(const uint8_t *bytes, size_t len);
/* Newest raw 11-bit channels and their age; false before the first frame. */
bool board_rc_channels(uint16_t raw[16], uint32_t *age_ms);
/* The GPS connector's UART7 has one driver at a time: the one that claims it gets its interrupt
 * (uart_link.c for a computer, board_audio.c for the audio board; main.c starts the one the
 * AUX_PORT setting names). Claim before enabling the interrupt. */
void board_aux_claim(void (*isr)(void));
/* The audio board on UART7 (BOARD_AUDIO). Queues bytes without waiting; false
 * when they do not fit, or when swap differs from the last call while bytes
 * are still leaving. swap puts TX on R7 and RX on T7. Without BOARD_AUDIO
 * always false. */
bool board_audio_send(const uint8_t *bytes, size_t len, bool swap);
/* What the audio board sent since the last call: the newest bytes, at most
 * capacity of them (32 are kept). */
size_t board_audio_take(uint8_t *out, size_t capacity);
/* The external flash on SPI2 (ext_flash.h), walk-all firmware only: SPI at
 * 36 MHz (144 MHz / 4; 72 MHz shifts the data on this board). */
void board_ext_flash_init(ext_flash_io_t *io);
uint32_t board_millis(void);
bridge_reason_t board_exchange(void *user, const uint8_t *tx, size_t tx_len,
                               uint8_t *rx, size_t rx_capacity, size_t *rx_len,
                               uint16_t timeout_ms, bool expect_reply);
bool board_torque_off(void *user);
size_t board_diagnostics(void *user, uint8_t *out, size_t capacity);
size_t board_trace(void *user, uint8_t *out, size_t capacity);
#endif
