#ifndef DUCK_USB_LINK_H
#define DUCK_USB_LINK_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
void usb_link_init(void);
void usb_link_poll(void);
bool usb_link_read_byte(uint8_t *value);
size_t usb_link_tx_free(void);
bool usb_link_emit(void *user, const uint8_t *data, size_t len);
bool usb_link_take_reset(void);
bool usb_link_open(void);
/* Soft disconnect: the host sees the device leave (before a reset into DFU). */
void usb_link_disconnect(void);
uint32_t usb_link_epoch(void);
#endif
