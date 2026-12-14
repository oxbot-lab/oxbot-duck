/* The audio board's frames (src/devices/audio.c) and its UART7 driver
 * (src/drivers/board_audio.c) with substituted MMIO registers, as test_uart_link.c.
 * Whether the YX9100 accepts these frames is checked on the duck. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../src/drivers/at32_hw.h"

/* The peripherals the driver names, as plain memory. */
static usart_type fake_usart;
static gpio_type fake_gpio;
#undef UART7
#define UART7 (&fake_usart)
#undef GPIOB
#define GPIOB (&fake_gpio)
#define fake_sr fake_usart.sts
#define fake_dr fake_usart.dt
#define fake_cr1 fake_usart.ctrl1
#define fake_cr2 fake_usart.ctrl2
#define fake_cr3 fake_usart.ctrl3
static bool irq_enabled;
static unsigned clock_calls;
static uint32_t baud, bits, stop_bits, parity, mode, flow;
static uint8_t priority, af_number;
static uint16_t af_pins, pp_pins, pullup_pins;

#include "../src/drivers/board_audio.c"
#include "../src/drivers/board_aux.c" /* the connector's interrupt, as the firmware routes it */
#include "audio.h"

void at32_irq_on(uint8_t irq) { assert(irq == BOARD_AUDIO_IRQ); irq_enabled = true; }
void at32_irq_off(uint8_t irq) { assert(irq == BOARD_AUDIO_IRQ); irq_enabled = false; }
void at32_irq_priority(uint8_t irq, uint8_t value) { assert(irq == BOARD_AUDIO_IRQ); priority = value; }
void at32_clock_on(crm_periph_clock_type clock)
{ assert(clock == BOARD_AUDIO_GPIO_CLOCK || clock == BOARD_AUDIO_UART_CLOCK); ++clock_calls; }
void at32_pins_output(gpio_type *port, gpio_output_type type, gpio_drive_type speed, uint16_t pins)
{ assert(port == BOARD_AUDIO_GPIO && type == GPIO_OUTPUT_PUSH_PULL); (void)speed; pp_pins = pins; }
void at32_pins_mux(gpio_type *port, gpio_mux_sel_type af, uint16_t pins) { assert(port == BOARD_AUDIO_GPIO); af_number = (uint8_t)af; af_pins = pins; }
void at32_pins_mode(gpio_type *port, gpio_mode_type setting, gpio_pull_type pull, uint16_t pins)
{ assert(port == BOARD_AUDIO_GPIO && setting == GPIO_MODE_MUX && pull == GPIO_PULL_UP); pullup_pins = pins; }
void at32_usart_off(usart_type *port) { assert(port == BOARD_AUDIO_UART); fake_cr1 &= ~USART_CR1_UE; }
void at32_usart_on(usart_type *port) { assert(port == BOARD_AUDIO_UART); fake_cr1 |= USART_CR1_UE; }
void at32_usart_8n1(usart_type *port, uint32_t value)
{ assert(port == BOARD_AUDIO_UART); baud = value; bits = 8u; stop_bits = parity = flow = 0u; }
void at32_usart_mode(usart_type *port, uint32_t value) { assert(port == BOARD_AUDIO_UART); mode = value; }
void at32_usart_rx_interrupt_on(usart_type *port) { assert(port == BOARD_AUDIO_UART); fake_cr1 |= USART_CR1_RXNEIE; }

/* Lets the interrupt send until the queue is empty; returns the bytes sent. */
static size_t drain(uint8_t *out, size_t capacity)
{
    size_t n = 0u;
    while (fake_cr1 & USART_CR1_TXEIE) {
        fake_sr = USART_SR_TXE;
        fake_dr = 0x100u; /* not a byte, so every write shows */
        BOARD_AUX_ISR();
        if (fake_dr != 0x100u) {
            assert(n < capacity);
            out[n++] = (uint8_t)fake_dr;
        }
    }
    fake_sr = USART_SR_TXE | USART_SR_TC;
    return n;
}

static void receive(uint8_t byte, uint32_t errors)
{
    fake_sr = USART_SR_RXNE | errors;
    fake_dr = byte;
    BOARD_AUX_ISR();
    fake_sr = USART_SR_TXE | USART_SR_TC;
}

/* The DFPlayer manual's examples: play track 1, volume 30. */
static void test_frames(void)
{
    uint8_t out[AUDIO_FRAME_MAX];
    static const uint8_t play1[] = {0x7eu, 0xffu, 0x06u, 0x03u, 0x00u, 0x00u, 0x01u, 0xfeu, 0xf7u, 0xefu};
    assert(audio_frame(0x03u, 1u, 0u, out) == 10u && memcmp(out, play1, 10u) == 0);
    static const uint8_t volume30[] = {0x7eu, 0xffu, 0x06u, 0x06u, 0x00u, 0x00u, 0x1eu, 0xfeu, 0xd7u, 0xefu};
    assert(audio_frame(0x06u, 30u, 0u, out) == 10u && memcmp(out, volume30, 10u) == 0);
    static const uint8_t short1[] = {0x7eu, 0xffu, 0x06u, 0x03u, 0x00u, 0x00u, 0x01u, 0xefu};
    assert(audio_frame(0x03u, 1u, AUDIO_FLAG_NO_CHECK, out) == 8u && memcmp(out, short1, 8u) == 0);
    static const uint8_t ack258[] = {0x7eu, 0xffu, 0x06u, 0x03u, 0x01u, 0x01u, 0x02u, 0xfeu, 0xf4u, 0xefu};
    assert(audio_frame(0x03u, 258u, AUDIO_FLAG_ACK | AUDIO_FLAG_R7, out) == 10u && memcmp(out, ack258, 10u) == 0);
}

static void test_driver(void)
{
    uint8_t got[64];
    assert(board_audio_take(got, sizeof(got)) == 0u && clock_calls == 0u); /* untouched until the first command */
    fake_sr = USART_SR_RXNE; /* and the connector's interrupt goes nowhere until then */
    fake_dr = 0x5au;
    BOARD_AUX_ISR();
    assert(fake_dr == 0x5au && fake_cr1 == 0u && board_audio_take(got, sizeof(got)) == 0u);

    uint8_t frame[AUDIO_FRAME_MAX];
    const size_t n = audio_frame(0x03u, 1u, 0u, frame);
    fake_sr = USART_SR_TXE | USART_SR_TC;
    assert(board_audio_send(frame, n, false));
    assert(clock_calls == 2u && baud == 9600u && bits == 8u && stop_bits == 0u);
    assert(parity == 0u && mode == (USART_CR1_TE | USART_CR1_RE) && flow == 0u);
    assert(af_number == 8u && af_pins == (GPIO_PINS_3 | GPIO_PINS_4) && pp_pins == af_pins && pullup_pins == af_pins);
    assert((fake_cr2 & CTRL2_TRPSWAP) == 0u && (fake_cr1 & USART_CR1_UE) && irq_enabled && priority == 0xc0u);
    assert(drain(got, sizeof(got)) == n && memcmp(got, frame, n) == 0);

    /* the other pin only once the last byte has left */
    assert(board_audio_send(frame, n, false));
    fake_sr = USART_SR_TXE;
    assert(!board_audio_send(frame, n, true) && (fake_cr2 & CTRL2_TRPSWAP) == 0u);
    assert(drain(got, sizeof(got)) == n);
    receive(0x7eu, 0u);
    assert(board_audio_send(frame, n, true) && (fake_cr2 & CTRL2_TRPSWAP) && (fake_cr1 & USART_CR1_UE));
    assert(board_audio_take(got, sizeof(got)) == 0u); /* that byte came in on the other wire */
    assert(drain(got, sizeof(got)) == n && memcmp(got, frame, n) == 0);

    /* 63 bytes fit */
    for (unsigned i = 0; i < 6u; ++i) { assert(board_audio_send(frame, n, true)); }
    assert(!board_audio_send(frame, 4u, true) && board_audio_send(frame, 3u, true));
    assert(drain(got, sizeof(got)) == 63u);

    /* received bytes: errors dropped, the newest 32 kept, oldest first */
    receive(0xaau, USART_SR_FE);
    for (unsigned i = 0; i < 40u; ++i) { receive((uint8_t)i, 0u); }
    assert(board_audio_take(got, 4u) == 4u && got[0] == 36u && got[3] == 39u);
    assert(board_audio_take(got, sizeof(got)) == 0u);
    for (unsigned i = 0; i < 40u; ++i) { receive((uint8_t)i, 0u); }
    assert(board_audio_take(got, sizeof(got)) == 32u && got[0] == 8u && got[31] == 39u);
}

int main(void)
{
    test_frames();
    test_driver();
    puts("audio: frames, queue, pin swap and replies passed");
    return 0;
}
