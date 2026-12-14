#include "uart_link.h"
#include "board.h"
#include "board_config.h"

/* 接在 GPS 插座 UART7 上的电脑，当作上位机一个口收发字节的通道：引脚在这里设，队列和中断处理函数在 uart_fifo.c，和蓝牙那条通道（bt_link.c）
 * 共用。 */
#if BOARD_HOST_UART
#include "bridge.h"
#include "uart_fifo.h"

#define FIFO_SIZE 4096u
_Static_assert((FIFO_SIZE & (FIFO_SIZE - 1u)) == 0u, "UART FIFO must be a power of two");
_Static_assert(FIFO_SIZE > BRIDGE_MAX_FRAME, "UART FIFO must hold a whole reply");
static volatile uint8_t rx_fifo[FIFO_SIZE], tx_fifo[FIFO_SIZE];
static uart_fifo_t fifo = {
    .usart = BOARD_HOST_UART_DEV, .irq = BOARD_HOST_IRQ, .rx = rx_fifo, .tx = tx_fifo, .size = FIFO_SIZE
};

static bool started;
static void link_isr(void) { uart_fifo_isr(&fifo); }

void uart_link_init(uint32_t baud)
{
    at32_irq_off(BOARD_HOST_IRQ);
    board_aux_claim(link_isr);
    at32_clock_on(BOARD_HOST_GPIO_CLOCK);
    at32_clock_on(BOARD_HOST_UART_CLOCK);
    at32_usart_off(BOARD_HOST_UART_DEV);
    at32_pins_high(BOARD_HOST_GPIO, BOARD_HOST_TX_PIN);
    at32_pins_output(BOARD_HOST_GPIO, GPIO_OUTPUT_PUSH_PULL, GPIO_DRIVE_STRENGTH_STRONGER, BOARD_HOST_TX_PIN);
    at32_pins_mux(BOARD_HOST_GPIO, BOARD_HOST_AF, BOARD_HOST_TX_PIN | BOARD_HOST_RX_PIN);
    at32_pins_mode(BOARD_HOST_GPIO, GPIO_MODE_MUX, GPIO_PULL_NONE, BOARD_HOST_TX_PIN);
    /* 对方拔掉时让 RX 保持空闲的高电平。没有电平转换。 */
    at32_pins_mode(BOARD_HOST_GPIO, GPIO_MODE_MUX, GPIO_PULL_UP, BOARD_HOST_RX_PIN);
    uart_fifo_start(&fifo, baud, 0x40u); /* 舵机接收的优先级是 0，它优先。 */
    started = true;
}

/* 没启动：插座给了语音板或者不用，这个口不收也不发。 */
bool uart_link_read_byte(uint8_t *value) { return started && uart_fifo_read_byte(&fifo, value); }
size_t uart_link_tx_free(void) { return started ? uart_fifo_tx_free(&fifo) : 0u; }
bool uart_link_emit(void *user, const uint8_t *data, size_t len) { (void)user; return started && uart_fifo_emit(&fifo, data, len); }
bool uart_link_take_reset(void) { return started && uart_fifo_take_reset(&fifo); }
uint32_t uart_link_epoch(void) { return fifo.epoch; }
#else
/* 没有这个插座的板子：这个口从来收不到东西，回复一概不收。 */
void uart_link_init(uint32_t baud) { (void)baud; }
bool uart_link_read_byte(uint8_t *value) { (void)value; return false; }
size_t uart_link_tx_free(void) { return 0u; }
bool uart_link_emit(void *user, const uint8_t *data, size_t len) { (void)user; (void)data; (void)len; return false; }
bool uart_link_take_reset(void) { return false; }
uint32_t uart_link_epoch(void) { return 0u; }
#endif
