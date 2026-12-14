#include "uart_fifo.h"


static size_t free_space(const uart_fifo_t *f, uint16_t head, uint16_t tail)
{
    return (size_t)(tail + f->size - head - 1u) & (f->size - 1u);
}

/* 只在这条通道的中断里调用。 */
static void reset_session(uart_fifo_t *f)
{
    f->rh = f->rt = f->th = f->tt = 0u;
    USART_CR1(f->usart) &= ~USART_CR1_TXEIE;
    f->reset_pending = true;
    ++f->epoch;
}

void uart_fifo_isr(uart_fifo_t *f)
{
    const uint16_t mask = (uint16_t)(f->size - 1u);
    const uint32_t sr = USART_SR(f->usart);
    if (sr & (USART_SR_RXNE | USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) {
        const uint8_t byte = (uint8_t)USART_DR(f->usart); /* 先读 SR 再读 DR 来清错误。 */
        if (sr & (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) {
            reset_session(f);
        } else if ((sr & USART_SR_RXNE) && !f->reset_pending) {
            const uint16_t next = (uint16_t)((f->rh + 1u) & mask);
            if (next == f->rt) { reset_session(f); }
            else { f->rx[f->rh] = byte; f->rh = next; }
        }
    }
    if ((sr & USART_SR_TXE) && (USART_CR1(f->usart) & USART_CR1_TXEIE)) {
        if (f->tt != f->th && !f->reset_pending) {
            USART_DR(f->usart) = f->tx[f->tt];
            f->tt = (uint16_t)((f->tt + 1u) & mask);
        }
        if (f->tt == f->th || f->reset_pending) { USART_CR1(f->usart) &= ~USART_CR1_TXEIE; }
    }
}

void uart_fifo_start(uart_fifo_t *f, uint32_t baud, uint8_t priority)
{
    f->rh = f->rt = f->th = f->tt = 0u;
    f->reset_pending = false;
    f->epoch = 0u;
    USART_CR1(f->usart) = 0u;
    USART_CR2(f->usart) = 0u;
    USART_CR3(f->usart) = USART_CR3_EIE; /* 不开 HDSEL：TX 和 RX 是各自独立的两根线。 */
    at32_usart_8n1(f->usart, baud);
    at32_usart_mode(f->usart, USART_CR1_TE | USART_CR1_RE);
    (void)USART_SR(f->usart); (void)USART_DR(f->usart);
    at32_usart_rx_interrupt_on(f->usart);
    at32_irq_priority(f->irq, priority);
    at32_usart_on(f->usart);
    at32_irq_on(f->irq);
}

bool uart_fifo_read_byte(uart_fifo_t *f, uint8_t *value)
{
    at32_irq_off(f->irq);
    const bool available = !f->reset_pending && f->rh != f->rt;
    if (available) {
        *value = f->rx[f->rt];
        f->rt = (uint16_t)((f->rt + 1u) & (f->size - 1u));
    }
    at32_irq_on(f->irq);
    return available;
}

size_t uart_fifo_tx_free(uart_fifo_t *f)
{
    at32_irq_off(f->irq);
    const size_t available = f->reset_pending ? 0u : free_space(f, f->th, f->tt);
    at32_irq_on(f->irq);
    return available;
}

bool uart_fifo_emit(uart_fifo_t *f, const uint8_t *data, size_t len)
{
    at32_irq_off(f->irq);
    const bool accepted = !f->reset_pending && len <= free_space(f, f->th, f->tt);
    if (accepted) {
        uint16_t next = f->th;
        for (size_t i = 0u; i < len; ++i) {
            f->tx[next] = data[i];
            next = (uint16_t)((next + 1u) & (f->size - 1u));
        }
        f->th = next; /* 整帧都拷完以后才对外可见。 */
        if (len != 0u) { USART_CR1(f->usart) |= USART_CR1_TXEIE; }
    }
    at32_irq_on(f->irq);
    return accepted;
}

bool uart_fifo_take_reset(uart_fifo_t *f)
{
    at32_irq_off(f->irq);
    const bool pending = f->reset_pending;
    f->reset_pending = false;
    at32_irq_on(f->irq);
    return pending;
}
