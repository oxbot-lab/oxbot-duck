#ifndef DUCK_BOARD_CONFIG_H
#define DUCK_BOARD_CONFIG_H

/* Settings shared by every board. The board itself, what it carries and which
 * pin each part is on, is targets/<TARGET>/target.h: the build's TARGET option
 * puts that folder on the include path. The switches keep the names the board
 * files were written against (copied from the servo bridge). */

/* Actively drive the 3.3 V TX level only while this single master sends a
 * packet; every exit releases TX before enabling RX. */
#define BOARD_ACTIVE_TX 1
/* The host UART (a computer on the GPS connector), 3.3 V 8N1 at the baud rate the AUX_PORT
 * setting gives (include/aux_port.h). A host endpoint like USB and the Bluetooth chip's UART
 * (BOARD_BT): the same requests on all three. */
#define BOARD_BUS_BAUD 1000000u

#include "target.h"

#if !defined(BOARD_IMU) || !defined(BOARD_RC) || !defined(BOARD_HOST_UART) || !defined(BOARD_BT) || !defined(BOARD_AUDIO)
#error "target.h must say what the board carries: BOARD_IMU, BOARD_RC, BOARD_HOST_UART, BOARD_BT, BOARD_AUDIO"
#endif
#if BOARD_HOST_UART && BOARD_UART_NUMBER == BOARD_HOST_UART_NUMBER
#error "The Radxa link cannot also be the half-duplex servo bus"
#endif

/* Alternate-function register that holds the bus pin (AFRL: pins 0-7). */
#define BOARD_GPIO_AFR(port) ((BOARD_TX_PIN) >= GPIO_PINS_8 ? GPIO_AFRH(port) : GPIO_AFRL(port))

/* TX is always open drain on startup, while idle, and while receiving.
 * BOARD_ACTIVE_TX=1 actively drives the 3.3 V TX level only during a packet;
 * receive_mode() restores OD BEFORE disabling TE/enabling RE. No other master
 * may transmit on the same wire. No internal pull-up is enabled; never connect
 * this signal to servo 8 V. */
#define BOARD_IDLE_OUTPUT_TYPE GPIO_OUTPUT_OPEN_DRAIN
#define BOARD_TX_PULL GPIO_PULL_NONE

/* Artery's standard AT32 virtual COM port IDs, the same as Betaflight on this
 * board. Hosts tell a duck apart by the product string, not by these. */
#define BOARD_USB_VID 0x2E3Cu
#define BOARD_USB_PID 0x5740u
/* The USB product string. Images before it said "FLOW AIO45 Duck Walker", and c72aa6c "OxDuck". */
#define BOARD_USB_PRODUCT "Oxbot Duck"

#endif
