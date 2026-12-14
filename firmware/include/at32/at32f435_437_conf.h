/* Artery AT32F435_437 library configuration for the FLOW AIO45: which of its
 * headers at32f435_437.h pulls in. The firmware takes every register
 * definition from them (src/drivers/at32_hw.h); of Artery's sources only the
 * USB device stack is linked (usb_link_at32.c). */
#ifndef __AT32F435_437_CONF_H
#define __AT32F435_437_CONF_H

#define HEXT_VALUE ((uint32_t)8000000)
#define HEXT_STARTUP_TIMEOUT ((uint16_t)0x3000)
#define HICK_VALUE ((uint32_t)8000000)
#define LEXT_VALUE ((uint32_t)32768)

#define CRM_MODULE_ENABLED
#define GPIO_MODULE_ENABLED
#define SPI_MODULE_ENABLED
#define USART_MODULE_ENABLED
#define USB_MODULE_ENABLED

#include "at32f435_437_crm.h"
#include "at32f435_437_gpio.h"
#include "at32f435_437_spi.h"
#include "at32f435_437_usart.h"
#include "at32f435_437_usb.h"

#endif
