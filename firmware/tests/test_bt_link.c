/* The Bluetooth UART1 link (src/drivers/bt_link.c) at its public API with substituted
 * MMIO registers, as test_uart_link.c, then through the real bridge core:
 * the chip's MSP requests, power-up framing errors and a full FIFO. Pin timing and the chip itself are checked on the duck. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../src/drivers/at32_hw.h"

/* The peripherals the driver names, as plain memory. */
static usart_type fake_usart;
static gpio_type fake_gpio;
#undef USART1
#define USART1 (&fake_usart)
#undef GPIOA
#define GPIOA (&fake_gpio)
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
#include "../src/drivers/bt_link.c"
#include "bridge.h"

void at32_irq_on(uint8_t irq) { assert(irq == BOARD_BT_IRQ); irq_enabled = true; }
void at32_irq_off(uint8_t irq) { assert(irq == BOARD_BT_IRQ); irq_enabled = false; }
void at32_irq_priority(uint8_t irq, uint8_t value) { assert(irq == BOARD_BT_IRQ); priority = value; }
void at32_clock_on(crm_periph_clock_type clock)
{ assert(clock == BOARD_BT_GPIO_CLOCK || clock == BOARD_BT_UART_CLOCK); }
void at32_pins_mux(gpio_type *port, gpio_mux_sel_type af, uint16_t pins) { assert(port == BOARD_BT_GPIO); af_number = (uint8_t)af; af_pins = pins; }
void at32_pins_mode(gpio_type *port, gpio_mode_type setting, gpio_pull_type pull, uint16_t pins)
{
    assert(port == BOARD_BT_GPIO && setting == GPIO_MODE_MUX && pull == GPIO_PULL_UP);
    assert(pins == (BOARD_BT_TX_PIN | BOARD_BT_RX_PIN));
}
void at32_usart_off(usart_type *port) { assert(port == BOARD_BT_UART); fake_cr1 &= ~USART_CR1_UE; }
void at32_usart_on(usart_type *port) { assert(port == BOARD_BT_UART); fake_cr1 |= USART_CR1_UE; }
void at32_usart_8n1(usart_type *port, uint32_t value)
{ assert(port == BOARD_BT_UART); baud = value; bits = 8u; stop_bits = parity = flow = 0u; }
void at32_usart_mode(usart_type *port, uint32_t value) { assert(port == BOARD_BT_UART); mode = value; }
void at32_usart_rx_interrupt_on(usart_type *port) { assert(port == BOARD_BT_UART); fake_cr1 |= USART_CR1_RXNEIE; }

static const uint8_t msp[] = {0x24u, 0x58u, 0x3cu, 0x00u, 0x02u, 0x00u, 0x00u, 0x00u, 0x8au};

static void receive(uint8_t byte, uint32_t errors)
{
    assert(irq_enabled);
    fake_sr = USART_SR_RXNE | errors;
    fake_dr = byte;
    BOARD_BT_ISR();
    fake_sr = 0u;
}

static void receive_all(const uint8_t *bytes, size_t len)
{
    for (size_t i = 0u; i < len; ++i) { receive(bytes[i], 0u); }
}

static size_t transmit(uint8_t *out, size_t capacity)
{
    size_t count = 0u;
    while ((fake_cr1 & USART_CR1_TXEIE) && count < capacity) {
        assert(irq_enabled);
        fake_sr = USART_SR_TXE;
        fake_dr = 0x100u;
        BOARD_BT_ISR();
        assert(fake_dr <= 255u);
        out[count++] = (uint8_t)fake_dr;
    }
    fake_sr = 0u;
    return count;
}

static void test_configuration_and_wrap(void)
{
    bt_link_init();
    /* What the BT_PROBE build measured on the duck: USART1, PA9/PA10 on mux 7, 115200 8N1. */
    assert(baud == 115200u && bits == 8u && stop_bits == 0u);
    assert(parity == 0u && flow == 0u);
    assert(mode == (USART_CR1_TE | USART_CR1_RE) && (fake_cr3 & USART_CR3_HDSEL) == 0u);
    assert(BOARD_BT_UART == USART1 && BOARD_BT_GPIO == GPIOA);
    assert(af_pins == (GPIO_PINS_9 | GPIO_PINS_10) && af_number == GPIO_MUX_7);
    assert(priority > 0u && irq_enabled);
    assert(!bt_link_take_reset() && bt_link_epoch() == 0u);
    for (unsigned i = 0u; i < 10000u; ++i) {
        uint8_t value;
        assert(!bt_link_read_byte(&value));
        receive((uint8_t)i, 0u);
        assert(bt_link_read_byte(&value) && value == (uint8_t)i);
    }
    assert(bt_link_epoch() == 0u);
}

static void test_complete_frames_and_backpressure(void)
{
    bt_link_init();
    uint8_t frame_bytes[BRIDGE_MAX_FRAME], output[4096];
    for (size_t i = 0u; i < sizeof(frame_bytes); ++i) { frame_bytes[i] = (uint8_t)(i * 3u); }
    assert(bt_link_tx_free() >= sizeof(frame_bytes));
    assert(bt_link_emit(NULL, frame_bytes, sizeof(frame_bytes)));
    assert(!bt_link_emit(NULL, frame_bytes, sizeof(frame_bytes))); /* whole frames only */
    assert(transmit(output, 100u) == 100u);
    assert(bt_link_emit(NULL, frame_bytes, sizeof(frame_bytes))); /* wraps */
    const size_t total = 100u + transmit(output + 100u, sizeof(output) - 100u);
    assert(total == 2u * sizeof(frame_bytes));
    for (size_t i = 0u; i < total; ++i) { assert(output[i] == frame_bytes[i % sizeof(frame_bytes)]); }
    assert((fake_cr1 & USART_CR1_TXEIE) == 0u && !bt_link_take_reset());
}

/* The power-up glitch (about 32 framing errors on the duck, 2026-11-11) and a
 * full FIFO each reset the link; it works again once the reset is taken. */
static void test_errors_reset_but_never_disable(void)
{
    const uint32_t errors[] = {USART_SR_FE, USART_SR_NE, USART_SR_ORE, USART_SR_PE};
    bt_link_init();
    uint8_t value, output[16];
    for (unsigned i = 0u; i < 40u; ++i) { receive(0u, errors[i % 4u]); }
    receive(0x42u, 0u); /* dropped while the reset is pending */
    assert(bt_link_epoch() == 40u && !bt_link_read_byte(&value));
    assert(bt_link_tx_free() == 0u && !bt_link_emit(NULL, (const uint8_t *)"X", 1u));
    assert(bt_link_take_reset() && !bt_link_take_reset());
    receive(0x43u, 0u);
    assert(bt_link_read_byte(&value) && value == 0x43u);
    assert(bt_link_emit(NULL, (const uint8_t *)"ok", 2u) && transmit(output, sizeof(output)) == 2u);
    assert(memcmp(output, "ok", 2u) == 0);

    /* A reply in flight belongs to the dropped session. */
    assert(bt_link_emit(NULL, (const uint8_t *)"stale", 5u));
    receive(0u, USART_SR_FE);
    assert(transmit(output, sizeof(output)) == 0u && bt_link_take_reset());

    bt_link_init();
    for (unsigned i = 0u; i < 5000u && bt_link_epoch() == 0u; ++i) { receive(1u, 0u); }
    assert(bt_link_epoch() == 1u && bt_link_take_reset());
    receive(0x55u, 0u);
    assert(bt_link_read_byte(&value) && value == 0x55u);
}

/* src/protocol/host.c's endpoint: a bridge fed from the link, replying into it. */
static bridge_t bridge;
static unsigned stops;
static bool torque_off(void *user) { (void)user; ++stops; return true; }

static void pump(uint32_t now)
{
    uint8_t byte;
    if (bt_link_take_reset()) { bridge_transport_reset(&bridge, now); }
    while (bt_link_tx_free() >= BRIDGE_MAX_FRAME && bt_link_read_byte(&byte)) { bridge_feed(&bridge, &byte, 1u, now); }
}

static size_t request(uint8_t *out, uint8_t opcode, uint16_t seq, const uint8_t *payload, size_t len)
{
    out[0] = BRIDGE_MAGIC0; out[1] = BRIDGE_MAGIC1; out[2] = BRIDGE_PROTOCOL_VERSION; out[3] = opcode;
    out[4] = (uint8_t)seq; out[5] = (uint8_t)(seq >> 8);
    out[6] = (uint8_t)len; out[7] = (uint8_t)(len >> 8);
    if (len != 0u) { memcpy(out + 8, payload, len); }
    const uint16_t crc = bridge_crc16(out, len + 8u);
    out[len + 8u] = (uint8_t)crc; out[len + 9u] = (uint8_t)(crc >> 8);
    return len + 10u;
}

static void test_bridge_endpoint(void)
{
    bt_link_init();
    const bridge_config_t config = {0};
    const bridge_callbacks_t callbacks = {.torque_off = torque_off, .emit = bt_link_emit};
    bridge_init(&bridge, &config, &callbacks);
    uint8_t frame[32], output[128];

    /* Framing errors at power-up, then the chip's MSP polls: no reply to any. */
    for (unsigned i = 0u; i < 32u; ++i) { receive(0u, USART_SR_FE); }
    pump(0u);
    for (unsigned i = 0u; i < 20u; ++i) {
        receive_all(msp, sizeof(msp));
        pump(300u * i);
    }
    assert(transmit(output, sizeof(output)) == 0u && bridge.frames_received == 0u);

    /* A phone's INFO between two polls gets its reply. */
    receive_all(msp, sizeof(msp));
    const size_t len = request(frame, BRIDGE_OP_INFO, 0x0102u, NULL, 0u);
    receive_all(frame, len);
    receive_all(msp, sizeof(msp));
    pump(6000u);
    assert(transmit(output, sizeof(output)) == 11u + BRIDGE_INFO_HEAD_SIZE + BRIDGE_COMMAND_COUNT);
    assert(output[0] == BRIDGE_MAGIC0 && output[1] == BRIDGE_MAGIC1 && output[3] == (BRIDGE_OP_INFO | 0x80u));
    assert(output[4] == 0x02u && output[5] == 0x01u && output[8] == BRIDGE_OK);

    /* KEEPALIVE is answered like on any endpoint: no lease to renew here. DISARM stops. */
    const size_t keep_len = request(frame, BRIDGE_OP_KEEPALIVE, 7u, NULL, 0u);
    receive_all(frame, keep_len);
    pump(6001u);
    assert(transmit(output, sizeof(output)) == 12u && output[8] == BRIDGE_NOT_NOW && output[9] == BRIDGE_WHY_NOT_ARMED && !bridge.armed);
    const size_t stop_len = request(frame, BRIDGE_OP_DISARM, 8u, NULL, 0u);
    receive_all(frame, stop_len);
    pump(6002u);
    assert(transmit(output, sizeof(output)) == 11u && output[8] == BRIDGE_OK && stops == 1u); /* no data */
}

int main(void)
{
    test_configuration_and_wrap();
    test_complete_frames_and_backpressure();
    test_errors_reset_but_never_disable();
    test_bridge_endpoint();
    printf("bt_link (%s): UART1 setup, IRQ queues, whole frames, error resets that recover, MSP polls ignored passed\n",
           BOARD_NAME);
    return 0;
}
