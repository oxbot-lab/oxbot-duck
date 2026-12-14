#include "at32_hw.h"
#include "board_config.h"

void at32_clock_on(crm_periph_clock_type clock)
{
    CRM_REG(clock) |= CRM_REG_BIT(clock);
}

void at32_reset_pulse(crm_periph_reset_type reset)
{
    CRM_REG(reset) |= CRM_REG_BIT(reset);
    CRM_REG(reset) &= ~CRM_REG_BIT(reset);
}

/* 每个引脚占两位的寄存器：给点到的引脚填上 value。 */
static uint32_t two_bits_each(uint32_t reg, uint16_t pins, uint32_t value)
{
    for (unsigned i = 0u; i < 16u; ++i) {
        if ((pins & (1u << i)) == 0u) { continue; }
        reg = (reg & ~(3u << (2u * i))) | (value << (2u * i));
    }
    return reg;
}

void at32_pins_mode(gpio_type *port, gpio_mode_type mode, gpio_pull_type pull, uint16_t pins)
{
    const uint32_t cfgr = two_bits_each(port->cfgr, pins, (uint32_t)mode);
    const uint32_t pulls = two_bits_each(port->pull, pins, (uint32_t)pull);
    port->cfgr = cfgr;
    port->pull = pulls;
}

void at32_pins_output(gpio_type *port, gpio_output_type type, gpio_drive_type drive, uint16_t pins)
{
    if (type == GPIO_OUTPUT_OPEN_DRAIN) {
        port->omode |= pins;
    } else {
        port->omode &= ~(uint32_t)pins;
    }
    port->odrvr = two_bits_each(port->odrvr, pins, (uint32_t)drive);
}

void at32_pins_mux(gpio_type *port, gpio_mux_sel_type mux, uint16_t pins)
{
    uint32_t low = port->muxl, high = port->muxh;
    for (unsigned i = 0u; i < 8u; ++i) {
        if ((pins & (1u << i)) != 0u) { low = (low & ~(0xfu << (4u * i))) | ((uint32_t)mux << (4u * i)); }
        if ((pins & (0x100u << i)) != 0u) { high = (high & ~(0xfu << (4u * i))) | ((uint32_t)mux << (4u * i)); }
    }
    port->muxl = low;
    port->muxh = high;
}

/* SCR 的低半边置位、高半边清零，各自一次写完。 */
void at32_pins_high(gpio_type *port, uint16_t pins) { port->scr = pins; }
void at32_pins_low(gpio_type *port, uint16_t pins) { port->scr = (uint32_t)pins << 16; }
void at32_pins_toggle(gpio_type *port, uint16_t pins)
{
    const uint32_t out = port->odt;
    port->scr = ((out & pins) << 16) | (~out & pins);
}
uint16_t at32_pins_read(gpio_type *port, uint16_t pins) { return (uint16_t)(port->idt & pins); }

void at32_usart_8n1(usart_type *usart, uint32_t baud)
{
    usart->baudr = (BOARD_CPU_HZ + baud / 2u) / baud; /* 四舍五入；每位采样 16 次 */
    usart->ctrl1 &= ~USART_CR1_M;
    usart->ctrl2 = usart->ctrl2 & ~USART_CR2_STOP;
    usart->ctrl1 = usart->ctrl1 & ~(USART_CR1_PCE | USART_CR1_PS);
    usart->ctrl3 = usart->ctrl3 & ~(USART_CR3_RTSE | USART_CR3_CTSE);
}

void at32_usart_mode(usart_type *usart, uint32_t enables)
{
    usart->ctrl1 = (usart->ctrl1 & ~(USART_CR1_RE | USART_CR1_TE)) | enables;
}
void at32_usart_on(usart_type *usart) { usart->ctrl1 |= USART_CR1_UE; }
void at32_usart_off(usart_type *usart) { usart->ctrl1 &= ~USART_CR1_UE; }
void at32_usart_rx_interrupt_on(usart_type *usart) { usart->ctrl1 |= USART_CR1_RXNEIE; }

void at32_irq_on(uint8_t irq) { NVIC->ISER[irq / 32u] = 1u << (irq % 32u); }
void at32_irq_off(uint8_t irq) { NVIC->ICER[irq / 32u] = 1u << (irq % 32u); }
void at32_irq_priority(uint8_t irq, uint8_t priority) { NVIC->IP[irq] = priority; }

bool at32_cycle_counter_on(void)
{
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
    if ((DWT->CTRL & DWT_CTRL_NOCYCCNT_Msk) != 0u) { return false; }
    DWT->CYCCNT = 0u;
    DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
    return true;
}

void at32_system_reset(void)
{
    SCB->AIRCR = (0x5fau << SCB_AIRCR_VECTKEY_Pos) | SCB_AIRCR_SYSRESETREQ_Msk;
    for (;;) { }
}
