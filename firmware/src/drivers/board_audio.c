#include "board.h"
#include "board_config.h"

/* 接在 GPS 插座 UART7 上的语音板，AUX_PORT 设置说它接着的时候才用（只有这时
 * main.c 才把 SOUND 交给这个驱动）。命令从一个中断驱动的队列发出去，所以 SOUND 从不用等
 * 9600 波特率（一个字节约 1 ms）；语音板发回来的东西留着，给下一条 SOUND 的回复。
 * 第一条命令之前，PB3 和 PB4 一直是复位后的状态（JTAG）。 */
#if BOARD_AUDIO
#include "at32_hw.h"

/* AT32F435 的 USART CTRL2 bit 15，TRPSWAP：TX 走 RX 引脚，RX 走 TX 引脚。 */
#define CTRL2_TRPSWAP (1u << 15)
#define RX_ERRORS (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)
#define TX_SIZE 64u
#define RX_SIZE 32u
static volatile uint8_t tx_queue[TX_SIZE], rx_kept[RX_SIZE];
static volatile uint8_t th, tt, rx_head, rx_count;
static bool ready, swapped;

static void audio_isr(void)
{
    const uint32_t sr = USART_SR(BOARD_AUDIO_UART);
    if (sr & (USART_SR_RXNE | RX_ERRORS)) {
        const uint8_t byte = (uint8_t)USART_DR(BOARD_AUDIO_UART); /* 先读 SR 再读 DR 来清错误。 */
        if (!(sr & RX_ERRORS)) {
            rx_kept[rx_head] = byte;
            rx_head = (uint8_t)((rx_head + 1u) % RX_SIZE);
            if (rx_count < RX_SIZE) { ++rx_count; }
        }
    }
    if ((sr & USART_SR_TXE) && (USART_CR1(BOARD_AUDIO_UART) & USART_CR1_TXEIE)) {
        if (tt != th) {
            USART_DR(BOARD_AUDIO_UART) = tx_queue[tt];
            tt = (uint8_t)((tt + 1u) % TX_SIZE);
        }
        if (tt == th) { USART_CR1(BOARD_AUDIO_UART) &= ~USART_CR1_TXEIE; }
    }
}

static void start(bool swap)
{
    board_aux_claim(audio_isr);
    at32_clock_on(BOARD_AUDIO_GPIO_CLOCK);
    at32_clock_on(BOARD_AUDIO_UART_CLOCK);
    at32_usart_off(BOARD_AUDIO_UART);
    th = tt = rx_head = rx_count = 0u;
    USART_CR1(BOARD_AUDIO_UART) = 0u;
    USART_CR2(BOARD_AUDIO_UART) = swap ? CTRL2_TRPSWAP : 0u;
    USART_CR3(BOARD_AUDIO_UART) = 0u;
    at32_usart_8n1(BOARD_AUDIO_UART, BOARD_AUDIO_BAUD);
    at32_usart_mode(BOARD_AUDIO_UART, USART_CR1_TE | USART_CR1_RE);
    (void)USART_SR(BOARD_AUDIO_UART); (void)USART_DR(BOARD_AUDIO_UART);
    /* 两个引脚都可能当 TX，所以都设成推挽；上拉让接收的那个在没人驱动时保持空闲的高电平。 */
    const uint16_t pins = BOARD_AUDIO_T7_PIN | BOARD_AUDIO_R7_PIN;
    at32_pins_output(BOARD_AUDIO_GPIO, GPIO_OUTPUT_PUSH_PULL, BOARD_TX_SPEED, pins);
    at32_pins_mux(BOARD_AUDIO_GPIO, BOARD_AUDIO_AF, pins);
    at32_pins_mode(BOARD_AUDIO_GPIO, GPIO_MODE_MUX, GPIO_PULL_UP, pins);
    at32_usart_rx_interrupt_on(BOARD_AUDIO_UART);
    at32_irq_priority(BOARD_AUDIO_IRQ, 0xc0u); /* 比舵机、上位机、接收机、蓝牙的 UART 都低 */
    at32_usart_on(BOARD_AUDIO_UART);
    at32_irq_on(BOARD_AUDIO_IRQ);
    swapped = swap;
    ready = true;
}

bool board_audio_send(const uint8_t *bytes, size_t len, bool swap)
{
    if (!ready) {
        start(swap);
    } else if (swap != swapped) {
        /* 一个字节发到一半就对调引脚，会把命令截断。 */
        if (th != tt || !(USART_SR(BOARD_AUDIO_UART) & USART_SR_TC)) { return false; }
        at32_irq_off(BOARD_AUDIO_IRQ);
        at32_usart_off(BOARD_AUDIO_UART);
        USART_CR2(BOARD_AUDIO_UART) = swap ? CTRL2_TRPSWAP : 0u;
        rx_head = rx_count = 0u; /* 之前收到的是另一根线上的 */
        at32_usart_on(BOARD_AUDIO_UART);
        swapped = swap;
        at32_irq_on(BOARD_AUDIO_IRQ);
    }
    at32_irq_off(BOARD_AUDIO_IRQ);
    const size_t space = (size_t)((tt + TX_SIZE - th - 1u) % TX_SIZE);
    const bool accepted = len <= space;
    if (accepted) {
        for (size_t i = 0u; i < len; ++i) {
            tx_queue[th] = bytes[i];
            th = (uint8_t)((th + 1u) % TX_SIZE);
        }
        if (len != 0u) { USART_CR1(BOARD_AUDIO_UART) |= USART_CR1_TXEIE; }
    }
    at32_irq_on(BOARD_AUDIO_IRQ);
    return accepted;
}

size_t board_audio_take(uint8_t *out, size_t capacity)
{
    if (!ready) { return 0u; }
    at32_irq_off(BOARD_AUDIO_IRQ);
    const size_t n = rx_count < capacity ? rx_count : capacity;
    size_t at = (rx_head + RX_SIZE - n) % RX_SIZE;
    for (size_t i = 0u; i < n; ++i) {
        out[i] = rx_kept[at];
        at = (at + 1u) % RX_SIZE;
    }
    rx_count = 0u;
    at32_irq_on(BOARD_AUDIO_IRQ);
    return n;
}
#else
bool board_audio_send(const uint8_t *bytes, size_t len, bool swap)
{
    (void)bytes; (void)len; (void)swap;
    return false;
}

size_t board_audio_take(uint8_t *out, size_t capacity)
{
    (void)out; (void)capacity;
    return 0u;
}
#endif
