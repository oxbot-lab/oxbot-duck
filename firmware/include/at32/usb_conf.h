/* Artery USB device library configuration for usb_link_at32.c: OTGFS1 on
 * PA11/PA12, device mode only, VBUS ignored (PA9 is Bluetooth UART1 TX).
 * FIFO sizes are the words used by Artery's own AT-START VCP example. */
#ifndef __USB_CONF_H
#define __USB_CONF_H

#include <stddef.h> /* NULL; Artery's example gets it from stdio.h. */
#include "at32f435_437_usb.h"
#include "at32f435_437.h"

#define USE_OTG_DEVICE_MODE
#define OTG_USB_ID 1
#define USB_ID 0

#define USBD_RX_SIZE 128
#define USBD_EP0_TX_SIZE 24
#define USBD_EP1_TX_SIZE 20
#define USBD_EP2_TX_SIZE 20
#define USBD_EP3_TX_SIZE 20
#define USBD_EP4_TX_SIZE 20
#define USBD_EP5_TX_SIZE 20
#define USBD_EP6_TX_SIZE 20
#define USBD_EP7_TX_SIZE 20
#define USBD2_RX_SIZE 128
#define USBD2_EP0_TX_SIZE 24
#define USBD2_EP1_TX_SIZE 20
#define USBD2_EP2_TX_SIZE 20
#define USBD2_EP3_TX_SIZE 20
#define USBD2_EP4_TX_SIZE 20
#define USBD2_EP5_TX_SIZE 20
#define USBD2_EP6_TX_SIZE 20
#define USBD2_EP7_TX_SIZE 20
#ifndef USB_EPT_MAX_NUM
#define USB_EPT_MAX_NUM 8
#endif

#define USB_VBUS_IGNORE

void usb_delay_ms(uint32_t ms);
void usb_delay_us(uint32_t us);

#endif
