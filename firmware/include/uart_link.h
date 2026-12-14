#ifndef DUCK_UART_LINK_H
#define DUCK_UART_LINK_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Full-duplex host UART link on the GPS connector (BOARD_HOST_UART), for a computer there.
 * Started only when the AUX_PORT setting says so: until uart_link_init the link never
 * receives and refuses every reply, and the pins are left alone.
 * GPIO voltage is 3.3 V; the host must cross TX/RX and share GND. */
void uart_link_init(uint32_t baud);
bool uart_link_read_byte(uint8_t *value);
size_t uart_link_tx_free(void);
/* Accepts an entire frame or nothing, without waiting for TX. */
bool uart_link_emit(void *user, const uint8_t *data, size_t len);
/* Hardware errors/overflow invalidate only this link. While reset is pending,
 * received bytes are discarded and new replies are refused. */
bool uart_link_take_reset(void);
uint32_t uart_link_epoch(void);
#endif
