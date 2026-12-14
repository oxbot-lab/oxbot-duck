/* Exercise the production ISR/transport at its public API using substituted
 * MMIO registers. No queue internals are inspected. Actual AT32 pin timing is
 * still a hardware validation responsibility. Copied from the servo bridge
 * (320279e) with the duck's fixed FLOW AIO45 configuration. */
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
static uint32_t baud, bits, stop_bits, parity, mode, flow;
static uint8_t priority;
static uint16_t af_pins;
static uint8_t af_number;

#include "../src/drivers/uart_fifo.c"
#include "../src/drivers/uart_link.c"
#include "../src/drivers/board_aux.c" /* the connector's interrupt, as the firmware routes it */

void at32_irq_on(uint8_t irq) { assert(irq == BOARD_HOST_IRQ); irq_enabled = true; }
void at32_irq_off(uint8_t irq) { assert(irq == BOARD_HOST_IRQ); irq_enabled = false; }
void at32_irq_priority(uint8_t irq, uint8_t value)
{ assert(irq == BOARD_HOST_IRQ); priority = value; }
void at32_clock_on(crm_periph_clock_type clock)
{ assert(clock == BOARD_HOST_GPIO_CLOCK || clock == BOARD_HOST_UART_CLOCK); }
void at32_pins_high(gpio_type *port, uint16_t pins)
{ assert(port == BOARD_HOST_GPIO && pins == BOARD_HOST_TX_PIN); }
void at32_pins_output(gpio_type *port, gpio_output_type type, gpio_drive_type speed, uint16_t pins)
{ assert(port == BOARD_HOST_GPIO && type == GPIO_OUTPUT_PUSH_PULL && pins == BOARD_HOST_TX_PIN); (void)speed; }
void at32_pins_mux(gpio_type *port, gpio_mux_sel_type af, uint16_t pins)
{ assert(port == BOARD_HOST_GPIO); af_number = (uint8_t)af; af_pins = pins; }
void at32_pins_mode(gpio_type *port, gpio_mode_type setting, gpio_pull_type pull, uint16_t pins)
{
    assert(port == BOARD_HOST_GPIO && setting == GPIO_MODE_MUX);
    assert((pins == BOARD_HOST_TX_PIN && pull == GPIO_PULL_NONE) ||
           (pins == BOARD_HOST_RX_PIN && pull == GPIO_PULL_UP));
}
void at32_usart_off(usart_type *port) { assert(port == BOARD_HOST_UART_DEV); fake_cr1 &= ~USART_CR1_UE; }
void at32_usart_on(usart_type *port) { assert(port == BOARD_HOST_UART_DEV); fake_cr1 |= USART_CR1_UE; }
void at32_usart_8n1(usart_type *port, uint32_t value)
{ assert(port == BOARD_HOST_UART_DEV); baud = value; bits = 8u; stop_bits = parity = flow = 0u; }
void at32_usart_mode(usart_type *port, uint32_t value) { assert(port == BOARD_HOST_UART_DEV); mode = value; }
void at32_usart_rx_interrupt_on(usart_type *port)
{ assert(port == BOARD_HOST_UART_DEV); fake_cr1 |= USART_CR1_RXNEIE; }

static void receive(uint8_t byte, uint32_t errors)
{
    assert(irq_enabled);
    fake_sr = USART_SR_RXNE | errors;
    fake_dr = byte;
    BOARD_AUX_ISR();
    fake_sr = 0u;
}

static size_t transmit(uint8_t *out, size_t capacity)
{
    size_t count = 0u;
    while ((fake_cr1 & USART_CR1_TXEIE) && count < capacity) {
        assert(irq_enabled);
        fake_sr = USART_SR_TXE;
        fake_dr = 0x100u;
        BOARD_AUX_ISR();
        assert(fake_dr <= 255u);
        out[count++] = (uint8_t)fake_dr;
    }
    fake_sr = 0u;
    return count;
}

/* Until the AUX_PORT setting starts it the link is silent and the connector's
 * interrupt goes nowhere: the audio board's driver, or nobody, has UART7. */
static void test_silent_until_started(void)
{
    uint8_t value;
    const uint8_t response[] = {BRIDGE_MAGIC0, BRIDGE_MAGIC1, 1u};
    fake_sr = USART_SR_RXNE;
    fake_dr = 0x5au;
    BOARD_AUX_ISR();
    assert(fake_dr == 0x5au && fake_cr1 == 0u && !irq_enabled);
    fake_sr = 0u;
    assert(!uart_link_read_byte(&value) && uart_link_tx_free() == 0u);
    assert(!uart_link_emit(NULL, response, sizeof(response)) && !uart_link_take_reset());
    assert(uart_link_epoch() == 0u && fake_cr1 == 0u && af_pins == 0u);
}

/* Every baud rate the setting offers reaches the UART as it is. */
static void test_baud_rates(void)
{
    static const uint32_t rates[] = {115200u, 230400u, 460800u, 921600u, 1000000u, 1500000u};
    for (size_t i = 0u; i < sizeof(rates) / sizeof(rates[0]); ++i) {
        uart_link_init(rates[i]);
        assert(baud == rates[i] && irq_enabled);
        uint8_t value;
        receive((uint8_t)(i + 1u), 0u);
        assert(uart_link_read_byte(&value) && value == (uint8_t)(i + 1u));
    }
}

static void test_configuration_and_wrap(void)
{
    uart_link_init(1500000u);
    /* The Radxa link the bridge firmware used: ttyS4 at 1.5 Mbaud on the GPS connector. */
    assert(baud == 1500000u && bits == 8u && stop_bits == 0u);
    assert(parity == 0u && flow == 0u);
    assert(mode == (USART_CR1_TE | USART_CR1_RE) && (fake_cr3 & USART_CR3_HDSEL) == 0u);
    assert(BOARD_HOST_UART_DEV == UART7 && BOARD_HOST_GPIO == GPIOB);
    assert(af_pins == (GPIO_PINS_4 | GPIO_PINS_3) && af_number == GPIO_MUX_8);
    assert(priority > 0u && irq_enabled);
    assert(!uart_link_take_reset());
    for (unsigned i = 0u; i < 10000u; ++i) {
        uint8_t value;
        assert(!uart_link_read_byte(&value));
        receive((uint8_t)i, 0u);
        assert(uart_link_read_byte(&value) && value == (uint8_t)i);
        assert(!uart_link_read_byte(&value));
    }
    assert(uart_link_epoch() == 0u);
}

static void test_complete_frames_and_backpressure(void)
{
    uart_link_init(1500000u);
    uint8_t frame_bytes[BRIDGE_MAX_FRAME], output[8192];
    for (size_t i = 0u; i < sizeof(frame_bytes); ++i) { frame_bytes[i] = (uint8_t)i; }
    size_t accepted = 0u;
    while (uart_link_tx_free() >= sizeof(frame_bytes)) {
        assert(uart_link_emit(NULL, frame_bytes, sizeof(frame_bytes)));
        accepted += sizeof(frame_bytes);
    }
    size_t remaining = uart_link_tx_free();
    assert(!uart_link_emit(NULL, frame_bytes, sizeof(frame_bytes)));
    assert(uart_link_tx_free() == remaining && !uart_link_take_reset());
    /* A partially drained ring allows more complete frames, including wrap. */
    assert(transmit(output, 1000u) == 1000u);
    assert(uart_link_emit(NULL, frame_bytes, sizeof(frame_bytes)));
    accepted += sizeof(frame_bytes);
    size_t total = 1000u + transmit(output + 1000u, sizeof(output) - 1000u);
    assert(total == accepted);
    for (size_t i = 0u; i < total; ++i) { assert(output[i] == frame_bytes[i % sizeof(frame_bytes)]); }
    assert((fake_cr1 & USART_CR1_TXEIE) == 0u && uart_link_epoch() == 0u);
}

static void test_errors_drop_session(void)
{
    const uint32_t errors[] = {USART_SR_ORE, USART_SR_FE, USART_SR_NE, USART_SR_PE};
    for (size_t i = 0u; i < sizeof(errors) / sizeof(errors[0]); ++i) {
        uart_link_init(1500000u);
        const uint8_t response[] = {BRIDGE_MAGIC0, BRIDGE_MAGIC1, 1u};
        uint8_t value;
        receive(BRIDGE_MAGIC0, 0u);
        assert(uart_link_emit(NULL, response, sizeof(response)));
        receive(BRIDGE_MAGIC1, errors[i]);
        receive(1u, 0u); /* A stale tail must not be admitted before reset is handled. */
        assert(uart_link_epoch() == 1u);
        assert(!uart_link_read_byte(&value));
        assert(!uart_link_emit(NULL, response, sizeof(response)));
        assert(uart_link_tx_free() == 0u);
        assert((fake_cr1 & USART_CR1_TXEIE) == 0u);
        assert(uart_link_take_reset() && !uart_link_take_reset());
        assert(!uart_link_read_byte(&value));
        receive(0x42u, 0u);
        assert(uart_link_read_byte(&value) && value == 0x42u);
        assert(uart_link_emit(NULL, response, sizeof(response)));
        uint8_t output[16];
        assert(transmit(output, sizeof(output)) == sizeof(response));
        assert(memcmp(output, response, sizeof(response)) == 0);
    }
    uart_link_init(1500000u);
    /* With no consumer, a finite ring must invalidate the session on overflow. */
    for (unsigned i = 0u; i < 10000u && uart_link_epoch() == 0u; ++i) { receive(1u, 0u); }
    assert(uart_link_epoch() == 1u && uart_link_take_reset());
    uint8_t value;
    assert(!uart_link_read_byte(&value));
    receive(0x55u, 0u);
    assert(uart_link_read_byte(&value) && value == 0x55u);
}

int main(void)
{
    test_silent_until_started();
    test_baud_rates();
    test_configuration_and_wrap();
    test_complete_frames_and_backpressure();
    test_errors_drop_session();
    printf("uart_link (%s): full-duplex setup, IRQ queues, wrap, whole-frame backpressure and fault resets passed\n", BOARD_NAME);
    return 0;
}
