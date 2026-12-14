#include "board.h"
#include "board_config.h"
#include "crsf.h"
#if BOARD_RC
#include "at32_hw.h"

_Static_assert(CRSF_SNAPSHOT_SIZE == BRIDGE_RC_SIZE, "RC wire size mismatch");
_Static_assert(CRSF_SNAPSHOT_VERSION == BRIDGE_RC_VERSION, "RC: the reply's version byte is INFO's");

/* 420000 波特率是 42 字节/ms；这个队列能存 24 ms，比一次舵机收发能卡住主循环的时间长。 */
#define FIFO_SIZE 1024u
#define FIFO_MASK (FIFO_SIZE - 1u)
_Static_assert((FIFO_SIZE & FIFO_MASK) == 0u, "RC FIFO must be a power of two");
static volatile uint8_t fifo[FIFO_SIZE];
static volatile uint16_t head, tail;
static volatile uint32_t uart_errors; /* 帧错误、噪声、溢出，或者队列满。 */
static crsf_t receiver;

void BOARD_RC_ISR(void)
{
    const uint32_t sr = USART_SR(BOARD_RC_UART);
    if (sr & (USART_SR_RXNE | USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) {
        const uint8_t byte = (uint8_t)USART_DR(BOARD_RC_UART); /* 先读 SR 再读 DR 来清错误。 */
        const uint16_t next = (uint16_t)((head + 1u) & FIFO_MASK);
        if ((sr & (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) || next == tail) {
            ++uart_errors; /* 解析器到下一个有效帧会重新对齐。 */
        } else {
            fifo[head] = byte;
            head = next;
        }
    }
}
#endif

void board_rc_init(void)
{
#if BOARD_RC
    crsf_init(&receiver);
    at32_clock_on(BOARD_RC_GPIO_CLOCK);
    at32_clock_on(BOARD_RC_UART_CLOCK);
    at32_usart_off(BOARD_RC_UART);
    head = tail = 0u;
    uart_errors = 0u;
    at32_pins_mux(BOARD_RC_GPIO, BOARD_RC_AF, BOARD_RC_RX_PIN);
    /* 接收机没上电，或者跳线选了外接焊盘时，保持空闲的高电平。 */
    at32_pins_mode(BOARD_RC_GPIO, GPIO_MODE_MUX, GPIO_PULL_UP, BOARD_RC_RX_PIN);
    USART_CR1(BOARD_RC_UART) = 0u;
    USART_CR2(BOARD_RC_UART) = 0u;
    USART_CR3(BOARD_RC_UART) = 0u;
    at32_usart_8n1(BOARD_RC_UART, BOARD_RC_BAUD);
    at32_usart_mode(BOARD_RC_UART, USART_CR1_RE);
    (void)USART_SR(BOARD_RC_UART); (void)USART_DR(BOARD_RC_UART);
    at32_usart_rx_interrupt_on(BOARD_RC_UART);
    at32_irq_priority(BOARD_RC_IRQ, 0x80u); /* 比舵机接收（0）低。 */
    at32_usart_on(BOARD_RC_UART);
    at32_irq_on(BOARD_RC_IRQ);
#endif
}

void board_rc_poll(void)
{
#if BOARD_RC
    uint8_t chunk[64];
    size_t count;
    do {
        count = 0u;
        at32_irq_off(BOARD_RC_IRQ);
        while (count < sizeof(chunk) && tail != head) {
            chunk[count++] = fifo[tail];
            tail = (uint16_t)((tail + 1u) & FIFO_MASK);
        }
        at32_irq_on(BOARD_RC_IRQ);
        const uint32_t now = board_millis();
        for (size_t i = 0u; i < count; ++i) { crsf_feed(&receiver, chunk[i], now); }
    } while (count == sizeof(chunk));
#endif
}

size_t board_rc(void *user, uint8_t *out, size_t capacity)
{
    (void)user;
#if BOARD_RC
    return crsf_snapshot(&receiver, board_millis(), uart_errors, out, capacity);
#else
    (void)out; (void)capacity;
    return 0u;
#endif
}

#if BOARD_RC
/* 等 USART 的一个状态位；420000 波特率下一个字节 24 us，3 ms 远远超过它，所以等到超时
 * 就说明 UART 卡住了。 */
static bool wait_flag(uint32_t flag)
{
    const uint32_t start = board_millis();
    while (!(USART_SR(BOARD_RC_UART) & flag)) {
        if (board_millis() - start > 3u) { return false; }
    }
    return true;
}
#endif

bool board_rc_send(const uint8_t *bytes, size_t len)
{
#if BOARD_RC
    static bool tx_ready;
    if (!tx_ready) {
        /* 到这时 PA0 才离开复位后的状态：从不对频的机器鸭不往接收机驱动任何东西，和有
         * RX_BIND 之前一样。 */
        at32_clock_on(BOARD_RC_TX_GPIO_CLOCK);
        at32_pins_output(BOARD_RC_TX_GPIO, GPIO_OUTPUT_PUSH_PULL, BOARD_TX_SPEED, BOARD_RC_TX_PIN);
        at32_pins_mux(BOARD_RC_TX_GPIO, BOARD_RC_AF, BOARD_RC_TX_PIN);
        at32_pins_mode(BOARD_RC_TX_GPIO, GPIO_MODE_MUX, GPIO_PULL_UP, BOARD_RC_TX_PIN);
        /* 接收这一边和它的中断都不动。 */
        USART_CR1(BOARD_RC_UART) |= USART_CR1_TE;
        tx_ready = true;
    }
    for (size_t i = 0u; i < len; ++i) {
        if (!wait_flag(USART_SR_TXE)) { return false; }
        USART_DR(BOARD_RC_UART) = bytes[i];
    }
    return wait_flag(USART_SR_TC);
#else
    (void)bytes; (void)len;
    return false;
#endif
}

bool board_rc_channels(uint16_t raw[CRSF_CHANNELS], uint32_t *age_ms)
{
#if BOARD_RC
    if (!receiver.has_channels) { return false; }
    for (unsigned i = 0; i < CRSF_CHANNELS; ++i) { raw[i] = receiver.channels[i]; }
    *age_ms = board_millis() - receiver.channels_ms;
    return true;
#else
    (void)raw; (void)age_ms;
    return false;
#endif
}
