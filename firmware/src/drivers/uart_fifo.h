#ifndef DUCK_UART_FIFO_H
#define DUCK_UART_FIFO_H
/* 中断驱动的全双工 UART，带一个接收队列和一个发送队列：上位机的两条 UART 通道共用的部分
 * （uart_link.c，UART7 上的 Radxa；bt_link.c，UART1 上的蓝牙芯片）。每条通道自己管引脚、
 * 时钟和队列的内存，把它的 USART 交到这里；队列、中断处理函数和复位规则都只在这一处。
 *
 * UART 出错（帧错误、噪声、溢出、校验）或者接收队列满，会把这条通道排着的字节丢掉一次：
 * 到 take_reset 之前，收到的都丢掉，回复都不收；之后这条通道又能用了。所以上电时的一串
 * 错误只会让通道复位，不会让它停用。 */
#include "at32_hw.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    usart_type *usart;         /* 用哪个 USART */
    uint8_t irq;               /* 它在 NVIC 里的中断 */
    volatile uint8_t *rx, *tx; /* 两个队列，各 size 字节 */
    uint16_t size;             /* 2 的幂，比最长的一帧大 */
    volatile uint16_t rh, rt, th, tt;
    volatile bool reset_pending;
    volatile uint32_t epoch;   /* 每次复位加 1 */
} uart_fifo_t;

/* 清空队列并启动 USART：8N1，无流控，接收中断用这个优先级。调用之前，调用方先屏蔽这个
 * 中断、打开时钟、关掉 USART、设好引脚。 */
void uart_fifo_start(uart_fifo_t *fifo, uint32_t baud, uint8_t priority);
/* 这个 USART 的中断处理函数。队列只在这里面改：主线程自己访问队列时只屏蔽这一个中断，
 * 所以 1 Mbaud 的舵机接收中断和 SysTick 照常工作。 */
void uart_fifo_isr(uart_fifo_t *fifo);
bool uart_fifo_read_byte(uart_fifo_t *fifo, uint8_t *value);
size_t uart_fifo_tx_free(uart_fifo_t *fifo);
/* 要么收下一整帧，要么一个字节都不收；不等发送。 */
bool uart_fifo_emit(uart_fifo_t *fifo, const uint8_t *data, size_t len);
/* 复位以后返回一次 true；从这时起这条通道重新接收输入和回复。 */
bool uart_fifo_take_reset(uart_fifo_t *fifo);

#endif
