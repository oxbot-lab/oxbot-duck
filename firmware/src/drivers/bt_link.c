#include "bt_link.h"
#include "board_config.h"

/* 接蓝牙芯片的 UART1，当作上位机一个口收发字节的通道（docs/protocol.md）：引脚在这里设，
 * 队列和复位规则跟 uart_link.c 的是同一套（uart_fifo.c）。没有手机连着的时候蓝牙芯片自己
 * 发的 MSP 请求，只是一些 bridge 解析器会跳过的字节。 */
#if BOARD_BT
#include "bridge.h"
#include "uart_fifo.h"

#define FIFO_SIZE 1024u
_Static_assert((FIFO_SIZE & (FIFO_SIZE - 1u)) == 0u, "Bluetooth FIFO must be a power of two");
_Static_assert(FIFO_SIZE > BRIDGE_MAX_FRAME, "Bluetooth FIFO must hold a whole reply");
static volatile uint8_t rx_fifo[FIFO_SIZE], tx_fifo[FIFO_SIZE];
static uart_fifo_t fifo = {
    .usart = BOARD_BT_UART, .irq = BOARD_BT_IRQ, .rx = rx_fifo, .tx = tx_fifo, .size = FIFO_SIZE
};

void BOARD_BT_ISR(void) { uart_fifo_isr(&fifo); }

void bt_link_init(void)
{
    at32_irq_off(BOARD_BT_IRQ);
    at32_clock_on(BOARD_BT_GPIO_CLOCK);
    at32_clock_on(BOARD_BT_UART_CLOCK);
    at32_usart_off(BOARD_BT_UART);
    /* 引脚照 BT_PROBE 那版固件在机器鸭上用的来设（2026-11-11）。 */
    at32_pins_mux(BOARD_BT_GPIO, BOARD_BT_AF, BOARD_BT_TX_PIN | BOARD_BT_RX_PIN);
    at32_pins_mode(BOARD_BT_GPIO, GPIO_MODE_MUX, GPIO_PULL_UP, BOARD_BT_TX_PIN | BOARD_BT_RX_PIN);
    uart_fifo_start(&fifo, BOARD_BT_BAUD, 0x80u); /* 比舵机接收（0）低，和接收机的一样。 */
}

bool bt_link_read_byte(uint8_t *value) { return uart_fifo_read_byte(&fifo, value); }
size_t bt_link_tx_free(void) { return uart_fifo_tx_free(&fifo); }
bool bt_link_emit(void *user, const uint8_t *data, size_t len) { (void)user; return uart_fifo_emit(&fifo, data, len); }
bool bt_link_take_reset(void) { return uart_fifo_take_reset(&fifo); }
uint32_t bt_link_epoch(void) { return fifo.epoch; }
#else
void bt_link_init(void) { }
bool bt_link_read_byte(uint8_t *value) { (void)value; return false; }
size_t bt_link_tx_free(void) { return 0u; }
bool bt_link_emit(void *user, const uint8_t *data, size_t len) { (void)user; (void)data; (void)len; return false; }
bool bt_link_take_reset(void) { return false; }
uint32_t bt_link_epoch(void) { return 0u; }
#endif
