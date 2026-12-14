#ifndef DUCK_TARGET_H
#define DUCK_TARGET_H

/* Target flow-aio45 (build option TARGET): the FLOW AIO45 as it sits in the duck.
 * This file is the board's wiring table: what the board carries and which pin
 * each part is on. Rules shared by every board stay in include/board_config.h;
 * the duck's own calibration stays in calibration/ (JOINT_CAL, IMU_CAL and
 * STAND_BIAS build options), not here.
 *
 * Oxbot FLOW AIO45: AT32F435G, 8 MHz HEXT (Betaflight OXBOT_FLOW_AIO45).
 * The peripherals, pins, clocks and interrupts below go by the names of the
 * ArteryTek AT32F435_437 firmware library v2.2.5 headers
 * (src/drivers/at32_hw.h); USB uses that library's device stack
 * (usb_link_at32.c).
 * User reported the servo signal on T2 on 2026-10-16. */
#include "at32_clock.h"

/* What the board carries. T2 was confirmed as the servo signal pad on
 * 2026-10-16 and has driven the duck since 2026-10-19. The IMU, the ELRS receiver and the Bluetooth
 * chip are onboard. The GPS connector's UART7 is the audio board's or a
 * computer's (a host endpoint like USB: the Radxa, or any other), by the
 * AUX_PORT setting on the board: both drivers are in the image. */
#define BOARD_IMU 1
#define BOARD_RC 1
#define BOARD_HOST_UART 1
#define BOARD_AUDIO 1
#define BOARD_BT 1

#define BOARD_UART_NUMBER 2
#define BOARD_NAME "FLOW AIO45"
#define BOARD_HSE_HZ 8000000u
#define BOARD_CPU_HZ 144000000u
#define BOARD_CLOCK_SETUP() at32_clock_setup()
#define BOARD_UID_ADDRESS 0x1ffff7e8u
/* AT32 ODRVR value 01, the stronger drive. */
#define BOARD_TX_SPEED GPIO_DRIVE_STRENGTH_STRONGER
/* Betaflight LED0. Toggled from SysTick as a heartbeat. */
#define BOARD_STATUS_LED_GPIO GPIOB
#define BOARD_STATUS_LED_GPIO_CLOCK CRM_GPIOB_PERIPH_CLOCK
#define BOARD_STATUS_LED_PIN GPIO_PINS_5

/* Betaflight OXBOT_FLOW_AIO45: VBAT divider on PA3 (ADC1_IN3), vbat_scale 112. */
#define BOARD_VBAT_GPIO GPIOA
#define BOARD_VBAT_GPIO_CLOCK CRM_GPIOA_PERIPH_CLOCK
#define BOARD_VBAT_PIN GPIO_PINS_3
#define BOARD_VBAT_ADC_CHANNEL ADC_CHANNEL_3
#define BOARD_VBAT_SCALE 112u

/* Servo bus: T2 on the VTX connector, PA8, USART2_TX on mux 8, half duplex. */
#define BOARD_UART USART2
#define BOARD_UART_CLOCK CRM_USART2_PERIPH_CLOCK
#define BOARD_GPIO GPIOA
#define BOARD_GPIO_CLOCK CRM_GPIOA_PERIPH_CLOCK
#define BOARD_TX_PIN GPIO_PINS_8
#define BOARD_TX_AF GPIO_MUX_8
#define BOARD_UART_IRQ USART2_IRQn
#define BOARD_UART_ISR usart2_isr
#define BOARD_PAD_NAME "T2"

/* The GPS connector's UART7, T7=PB4 and R7=PB3 on mux 8. One of two drivers has it, chosen at
 * boot by the AUX_PORT setting, and its interrupt goes to that one (src/drivers/board_aux.c).
 * PB3/PB4 keep their reset-state JTAG function until a driver takes them.
 *
 * A computer's link (the Radxa, or any other): T7 sends, R7 receives. */
#define BOARD_AUX_ISR uart7_isr
#define BOARD_HOST_UART_NUMBER 7
#define BOARD_HOST_UART_DEV UART7
#define BOARD_HOST_UART_CLOCK CRM_UART7_PERIPH_CLOCK
#define BOARD_HOST_GPIO GPIOB
#define BOARD_HOST_GPIO_CLOCK CRM_GPIOB_PERIPH_CLOCK
#define BOARD_HOST_TX_PIN GPIO_PINS_4
#define BOARD_HOST_RX_PIN GPIO_PINS_3
#define BOARD_HOST_AF GPIO_MUX_8
#define BOARD_HOST_IRQ UART7_IRQn

/* Audio board (YX9100-16P serial MP3 board) on the same connector,
 * 9600 8N1. Normally TX on T7 and RX on R7; a crossed cable is handled by the
 * AT32's TX/RX swap (src/drivers/board_audio.c), not by a different pin table. */
#define BOARD_AUDIO_BAUD 9600u
#define BOARD_AUDIO_UART UART7
#define BOARD_AUDIO_UART_CLOCK CRM_UART7_PERIPH_CLOCK
#define BOARD_AUDIO_GPIO GPIOB
#define BOARD_AUDIO_GPIO_CLOCK CRM_GPIOB_PERIPH_CLOCK
#define BOARD_AUDIO_T7_PIN GPIO_PINS_4
#define BOARD_AUDIO_R7_PIN GPIO_PINS_3
#define BOARD_AUDIO_AF GPIO_MUX_8
#define BOARD_AUDIO_IRQ UART7_IRQn

/* Onboard ELRS receiver (Betaflight SERIALRX_UART): UART4 RX on PH2, mux 8,
 * CRSF 420000 8N1. UART4 TX (PA0, mux 8, the receiver's CRSF input) stays in
 * its reset state until the phone asks for RX_BIND; it then carries only the
 * bind command, never telemetry. PA0/PH2 as in the 2026-10-10 AT32 port
 * (microduck-azclone targets/oxbot_flow_aio45/pins.h). */
#define BOARD_RC_UART UART4
#define BOARD_RC_UART_CLOCK CRM_UART4_PERIPH_CLOCK
#define BOARD_RC_GPIO GPIOH
#define BOARD_RC_GPIO_CLOCK CRM_GPIOH_PERIPH_CLOCK
#define BOARD_RC_RX_PIN GPIO_PINS_2
#define BOARD_RC_AF GPIO_MUX_8
#define BOARD_RC_IRQ UART4_IRQn
#define BOARD_RC_ISR uart4_isr
#define BOARD_RC_BAUD 420000u
#define BOARD_RC_TX_GPIO GPIOA
#define BOARD_RC_TX_GPIO_CLOCK CRM_GPIOA_PERIPH_CLOCK
#define BOARD_RC_TX_PIN GPIO_PINS_0

/* Onboard Bluetooth chip (manual: "UART1: FC Bluetooth"): USART1, TX PA9 and
 * RX PA10 on mux 7 (Betaflight serial_uart_at32f43x.c), 115200 8N1. The chip
 * passes bytes to and from the phone unchanged (measured 2026-11-11); with no
 * phone connected it sends an MSP request every ~300 ms. A host endpoint
 * of the bridge protocol (src/drivers/bt_link.c, docs/protocol.md). */
#define BOARD_BT_BAUD 115200u
#define BOARD_BT_UART USART1
#define BOARD_BT_UART_CLOCK CRM_USART1_PERIPH_CLOCK
#define BOARD_BT_GPIO GPIOA
#define BOARD_BT_GPIO_CLOCK CRM_GPIOA_PERIPH_CLOCK
#define BOARD_BT_TX_PIN GPIO_PINS_9
#define BOARD_BT_RX_PIN GPIO_PINS_10
#define BOARD_BT_AF GPIO_MUX_7
#define BOARD_BT_IRQ USART1_IRQn
#define BOARD_BT_ISR usart1_isr

/* Onboard ICM-42688-P (Betaflight's OXBOT_FLOW_AIO45 config.h): SPI1, SCK PA5,
 * MISO PA6, MOSI PA7 on mux 5, CS PC14. SPI1 is on APB2 (board_imu.c sets its
 * divider). PB12 is unused EXTI. PA2 (Betaflight's GYRO_CLKIN) remains a
 * reset-state input: the IMU pin is INT2 after reset, not CLKIN, so no clock
 * is driven into it. */
#define BOARD_IMU_SPI SPI1
#define BOARD_IMU_SPI_CLOCK CRM_SPI1_PERIPH_CLOCK
#define BOARD_IMU_SPI_RESET CRM_SPI1_PERIPH_RESET
#define BOARD_IMU_SPI_GPIO GPIOA
#define BOARD_IMU_SPI_GPIO_CLOCK CRM_GPIOA_PERIPH_CLOCK
#define BOARD_IMU_SCK_PIN GPIO_PINS_5
#define BOARD_IMU_MISO_PIN GPIO_PINS_6
#define BOARD_IMU_MOSI_PIN GPIO_PINS_7
#define BOARD_IMU_SPI_AF GPIO_MUX_5
#define BOARD_IMU_CS_GPIO GPIOC
#define BOARD_IMU_CS_GPIO_CLOCK CRM_GPIOC_PERIPH_CLOCK
#define BOARD_IMU_CS_PIN GPIO_PINS_14

/* External flash, a W25Q64, used by the walk-all firmware (board_ext_flash.c):
 * SPI2, SCK PB13, MISO PB14, MOSI PB15 on mux 5, CS PC13 (Betaflight's
 * FLASH_SPI_INSTANCE and FLASH_CS_PIN). Its own bus, not the IMU's SPI1. SPI2
 * is on APB1 (board_ext_flash.c sets its divider). The DMAMUX request numbers
 * are that SPI's (Artery SDK DMAMUX_DMAREQ_ID_SPI2_RX/TX). */
#define BOARD_FLASH_SPI SPI2
#define BOARD_FLASH_SPI_CLOCK CRM_SPI2_PERIPH_CLOCK
#define BOARD_FLASH_SPI_RESET CRM_SPI2_PERIPH_RESET
#define BOARD_FLASH_SPI_GPIO GPIOB
#define BOARD_FLASH_SPI_GPIO_CLOCK CRM_GPIOB_PERIPH_CLOCK
#define BOARD_FLASH_SCK_PIN GPIO_PINS_13
#define BOARD_FLASH_MISO_PIN GPIO_PINS_14
#define BOARD_FLASH_MOSI_PIN GPIO_PINS_15
#define BOARD_FLASH_SPI_AF GPIO_MUX_5
#define BOARD_FLASH_CS_GPIO GPIOC
#define BOARD_FLASH_CS_GPIO_CLOCK CRM_GPIOC_PERIPH_CLOCK
#define BOARD_FLASH_CS_PIN GPIO_PINS_13
#define BOARD_FLASH_DMAMUX_RX 0x0cu
#define BOARD_FLASH_DMAMUX_TX 0x0du

#endif
