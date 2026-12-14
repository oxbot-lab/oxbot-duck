#ifndef DUCK_AT32_HW_H
#define DUCK_AT32_HW_H
/* 驱动和 main.c 要从 AT32F435 拿的东西：它的寄存器，用厂家 Artery 自己的定义（at32f435_437.h
 * 和它带进来的头文件，BSD 3-Clause）；向量表；还有每个驱动都要重复做的时钟、引脚、UART、
 * 中断设置，写成几个小函数。固件里别的地方都不写寄存器的名字。
 *
 * 寄存器沿用写驱动时用的短名字，也就是 STM32F4 的名字，这些外设的排法和它一样：每个名字
 * 就是厂家定义里同一个寄存器的字段（注释里是 AT32 手册上的名字）。位按位置写，
 * tests/test_at32_hw.c 拿厂家的位域核对。 */
#include "at32f435_437.h"
#include <stdbool.h>
#include <stdint.h>

#define MMIO16(address) (*(volatile uint16_t *)(address))
#define MMIO32(address) (*(volatile uint32_t *)(address))

/* USART: STS, DT, BAUDR, CTRL1..3 */
#define USART_SR(usart) ((usart)->sts)
#define USART_DR(usart) ((usart)->dt)
#define USART_BRR(usart) ((usart)->baudr)
#define USART_CR1(usart) ((usart)->ctrl1)
#define USART_CR2(usart) ((usart)->ctrl2)
#define USART_CR3(usart) ((usart)->ctrl3)
#define USART_SR_PE USART_PERR_FLAG
#define USART_SR_FE USART_FERR_FLAG
#define USART_SR_NE USART_NERR_FLAG
#define USART_SR_ORE USART_ROERR_FLAG
#define USART_SR_RXNE USART_RDBF_FLAG
#define USART_SR_TC USART_TDC_FLAG
#define USART_SR_TXE USART_TDBE_FLAG
#define USART_CR1_RE (1u << 2)     /* REN */
#define USART_CR1_TE (1u << 3)     /* TEN */
#define USART_CR1_RXNEIE (1u << 5) /* RDBFIEN */
#define USART_CR1_TXEIE (1u << 7)  /* TDBEIEN */
#define USART_CR1_PS (1u << 9)     /* PSEL */
#define USART_CR1_PCE (1u << 10)   /* PEN */
#define USART_CR1_M (1u << 12)     /* DBN，9 个数据位 */
#define USART_CR1_UE (1u << 13)    /* UEN */
#define USART_CR2_STOP (3u << 12)  /* STOPBN；0 是一个停止位 */
#define USART_CR3_EIE (1u << 0)    /* ERRIEN */
#define USART_CR3_HDSEL (1u << 3)  /* SLBEN，单线半双工 */
#define USART_CR3_RTSE (1u << 8)   /* RTSEN */
#define USART_CR3_CTSE (1u << 9)   /* CTSEN */

/* SPI: CTRL1, CTRL2, STS, DT */
#define SPI_CR1(spi) ((spi)->ctrl1)
#define SPI_CR2(spi) ((spi)->ctrl2)
#define SPI_SR(spi) ((spi)->sts)
#define SPI_DR(spi) ((spi)->dt)
#define SPI_CR1_MSTR (1u << 2)                    /* MSTEN */
#define SPI_CR1_BAUDRATE_FPCLK_DIV_4 (1u << 3)    /* MDIV */
#define SPI_CR1_BAUDRATE_FPCLK_DIV_128 (6u << 3)
#define SPI_CR1_SPE (1u << 6)                     /* SPIEN */
#define SPI_CR1_SSI (1u << 8)                     /* SWCSIL */
#define SPI_CR1_SSM (1u << 9)                     /* SWCSEN */
#define SPI_CR2_RXDMAEN (1u << 0)                 /* DMAREN */
#define SPI_CR2_TXDMAEN (1u << 1)                 /* DMATEN */
#define SPI_SR_RXNE SPI_I2S_RDBF_FLAG
#define SPI_SR_TXE SPI_I2S_TDBE_FLAG
#define SPI_SR_CRCERR SPI_CCERR_FLAG
#define SPI_SR_MODF SPI_MMERR_FLAG
#define SPI_SR_OVR SPI_I2S_ROERR_FLAG
#define SPI_SR_BSY SPI_I2S_BF_FLAG

/* GPIO: CFGR, OMODE, PULL, IDT, ODT, MUXL, MUXH */
#define GPIO_MODER(port) ((port)->cfgr)
#define GPIO_OTYPER(port) ((port)->omode)
#define GPIO_PUPDR(port) ((port)->pull)
#define GPIO_IDR(port) ((port)->idt)
#define GPIO_ODR(port) ((port)->odt)
#define GPIO_AFRL(port) ((port)->muxl)
#define GPIO_AFRH(port) ((port)->muxh)

/* 内核的周期计数器，at32_cycle_counter_on 返回 true 以后就在走。 */
#define DWT_CYCCNT (DWT->CYCCNT)

/* 向量表（at32_startup.c）：AT32F435 的中断，从 0 到 DMA2 通道 7。 */
#define AT32_IRQ_COUNT ((unsigned)DMA2_Channel7_IRQn + 1u)
typedef void (*at32_vector_t)(void);
typedef struct {
    uint32_t *initial_stack;
    at32_vector_t reset, nmi, hard_fault, mem_manage, bus_fault, usage_fault, reserved_7[4], sv_call,
        debug_monitor, reserved_13, pend_sv, sys_tick, irq[AT32_IRQ_COUNT];
} at32_vector_table_t;
extern const at32_vector_table_t vector_table;

/* 打开一个外设的时钟；把它的复位置上再放开。 */
void at32_clock_on(crm_periph_clock_type clock);
void at32_reset_pulse(crm_periph_reset_type reset);

/* 同一个端口上的引脚，按掩码给（GPIO_PINS_n）。模式和上下拉；输出类型和驱动强度；复用功能。
 * 每个函数都是读出寄存器、改掉点到的引脚再写回去，先写模式后写上下拉，先写 MUXL 后写 MUXH。 */
void at32_pins_mode(gpio_type *port, gpio_mode_type mode, gpio_pull_type pull, uint16_t pins);
void at32_pins_output(gpio_type *port, gpio_output_type type, gpio_drive_type drive, uint16_t pins);
void at32_pins_mux(gpio_type *port, gpio_mux_sel_type mux, uint16_t pins);
void at32_pins_high(gpio_type *port, uint16_t pins);
void at32_pins_low(gpio_type *port, uint16_t pins);
void at32_pins_toggle(gpio_type *port, uint16_t pins);
uint16_t at32_pins_read(gpio_type *port, uint16_t pins);

/* 把一个 USART 设成波特率 baud、8 个数据位、一个停止位、无校验、无流控：BAUDR 按总线时钟算
 * （两条 APB 上都是 CPU 时钟，at32_clock.c），再设 CTRL1..3 里的四个字段。 */
void at32_usart_8n1(usart_type *usart, uint32_t baud);
/* 接收和发送开哪个：USART_CR1_RE、USART_CR1_TE、两个都开，或者都不开。 */
void at32_usart_mode(usart_type *usart, uint32_t enables);
void at32_usart_on(usart_type *usart);
void at32_usart_off(usart_type *usart);
void at32_usart_rx_interrupt_on(usart_type *usart);

/* NVIC 里的一个中断。优先级就是原样写进寄存器的那个字节：这颗芯片只用它的高四位，数值小的
 * 优先。 */
void at32_irq_on(uint8_t irq);
void at32_irq_off(uint8_t irq);
void at32_irq_priority(uint8_t irq, uint8_t priority);

/* 让内核的周期计数器从 0 开始走；内核没有这个计数器就返回 false。 */
bool at32_cycle_counter_on(void);
/* 通过内核做一次系统复位；不返回。 */
void at32_system_reset(void);

#endif
