#ifndef DUCK_BT_LINK_H
#define DUCK_BT_LINK_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* The Bluetooth chip's UART1 (BOARD_BT), a full-duplex host link like uart_link.h. Without
 * BOARD_BT it never receives, and refuses every reply. */
void bt_link_init(void);
bool bt_link_read_byte(uint8_t *value);
size_t bt_link_tx_free(void);
/* Accepts an entire frame or nothing, without waiting for TX. */
bool bt_link_emit(void *user, const uint8_t *data, size_t len);
/* A UART error or a full receive FIFO drops this link's queued bytes once; the
 * link works again after take_reset, so a burst of errors at power-up only
 * resets it, never disables it. Until then input is discarded and replies are
 * refused. */
bool bt_link_take_reset(void);
uint32_t bt_link_epoch(void);
#endif
