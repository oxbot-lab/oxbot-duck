#include "board.h"
#include "board_power.h"
#include "board_config.h"
#include "bus_direction.h"
#include "usb_link.h"
#include "at32_hw.h"

_Static_assert(BUS_DIR_TE == USART_CR1_TE, "USART transmitter bit mismatch");
_Static_assert(BUS_DIR_RE == USART_CR1_RE, "USART receiver bit mismatch");

static volatile uint32_t milliseconds;
#define RX_SIZE 1024u
static volatile uint8_t uart_rx[RX_SIZE];
static volatile uint16_t rx_head, rx_tail;
static volatile uint32_t rx_errors;
static volatile uint32_t rx_irq_bytes;
static struct {
    uint32_t edges, low_samples, samples, window_cycles, max_gap;
    uint32_t start, last_sample;
    uint8_t last_level;
    bool active;
} rx_activity;
/* 最近一次硬件收发的结果留着，隔了几条 USB 诊断请求也还在。 */
static uint8_t last_stage;

/* 只记最近一次发送。采样只读 IDR，从不改引脚模式、输出电平、波特率和中断屏蔽。
 * BUS_TRACE 只是把这份记录拷出去。 */
static struct {
    uint8_t flags, initial_level, level, prefix_len;
    uint16_t tx_len, edge_count;
    uint32_t start, last_sample, duration, max_gap;
    uint8_t prefix[BRIDGE_BUS_TRACE_MAX_PREFIX];
    uint32_t edges[BRIDGE_BUS_TRACE_MAX_EDGES];
} tx_trace;

static void trace_put_u32(uint8_t *out, uint32_t value)
{
    for (unsigned i = 0; i < 4u; ++i) { out[i] = (uint8_t)(value >> (i * 8u)); }
}

size_t board_trace(void *user, uint8_t *out, size_t capacity)
{
    (void)user;
    bool valid = (tx_trace.flags & 1u) != 0u;
    uint8_t prefix_len = valid ? tx_trace.prefix_len : 0u;
    uint16_t edge_count = valid ? tx_trace.edge_count : 0u;
    size_t size = BRIDGE_BUS_TRACE_HEADER_SIZE + prefix_len + (size_t)edge_count * 4u;
    if (capacity < size) { return size; }
    for (size_t i = 0; i < BRIDGE_BUS_TRACE_HEADER_SIZE; ++i) { out[i] = 0u; }
    out[0] = BRIDGE_BUS_TRACE_VERSION;
    out[1] = valid ? tx_trace.flags : 0u;
    out[2] = valid ? tx_trace.initial_level : 255u;
    out[3] = prefix_len;
    uint16_t tx_len = valid ? tx_trace.tx_len : 0u;
    out[4] = (uint8_t)tx_len; out[5] = (uint8_t)(tx_len >> 8);
    out[6] = (uint8_t)edge_count; out[7] = (uint8_t)(edge_count >> 8);
    trace_put_u32(out + 8, BOARD_CPU_HZ);
    trace_put_u32(out + 12, BOARD_BUS_BAUD);
    trace_put_u32(out + 16, valid ? tx_trace.duration : 0u);
    trace_put_u32(out + 20, valid ? tx_trace.max_gap : 0u);
    for (size_t i = 0; i < prefix_len; ++i) { out[BRIDGE_BUS_TRACE_HEADER_SIZE + i] = tx_trace.prefix[i]; }
    for (size_t i = 0; i < edge_count; ++i) {
        trace_put_u32(out + BRIDGE_BUS_TRACE_HEADER_SIZE + prefix_len + 4u * i, tx_trace.edges[i]);
    }
    return size;
}

static void trace_begin(const uint8_t *tx, size_t len)
{
    tx_trace.flags = 1u | (len > BRIDGE_BUS_TRACE_MAX_PREFIX ? 4u : 0u);
    tx_trace.tx_len = (uint16_t)len;
    tx_trace.prefix_len = (uint8_t)(len < BRIDGE_BUS_TRACE_MAX_PREFIX ? len : BRIDGE_BUS_TRACE_MAX_PREFIX);
    tx_trace.edge_count = 0u; tx_trace.duration = 0u; tx_trace.max_gap = 0u;
    for (size_t i = 0; i < tx_trace.prefix_len; ++i) { tx_trace.prefix[i] = tx[i]; }
    tx_trace.initial_level = (GPIO_IDR(BOARD_GPIO) & BOARD_TX_PIN) != 0u;
    tx_trace.level = tx_trace.initial_level;
    tx_trace.start = tx_trace.last_sample = DWT_CYCCNT;
}

static inline __attribute__((always_inline)) void trace_sample(void)
{
    uint32_t now = DWT_CYCCNT;
    uint8_t level = (GPIO_IDR(BOARD_GPIO) & BOARD_TX_PIN) != 0u;
    uint32_t gap = (uint32_t)(now - tx_trace.last_sample);
    tx_trace.last_sample = now;
    if (gap > tx_trace.max_gap) { tx_trace.max_gap = gap; }
    if (level != tx_trace.level) {
        if (tx_trace.edge_count < BRIDGE_BUS_TRACE_MAX_EDGES) {
            tx_trace.edges[tx_trace.edge_count++] = (uint32_t)(now - tx_trace.start);
        } else { tx_trace.flags |= 2u; }
        tx_trace.level = level;
    }
}

static void trace_finish(uint32_t end, bool complete)
{
    uint32_t gap = (uint32_t)(end - tx_trace.last_sample);
    if (gap > tx_trace.max_gap) { tx_trace.max_gap = gap; }
    tx_trace.duration = (uint32_t)(end - tx_trace.start);
    if (complete) { tx_trace.flags |= 8u; }
}

/* CRM_CTRLSTS（AT32F435 的 CRM 基址 0x40023800 + 0x74）：复位标志在 bit 26..31，RSTFC（bit 24）
 * 清掉它们。 */
#define CRM_CTRLSTS_REG MMIO32(0x40023800u + 0x74u)
static uint8_t reset_flags;

uint8_t board_reset_flags(void) { return reset_flags; }

/* 只是一个标识，不是用来认证的密钥。 */
void board_serial(uint8_t out[BRIDGE_INFO_SERIAL_SIZE])
{
    const volatile uint32_t *uid = (const volatile uint32_t *)BOARD_UID_ADDRESS;
    for (unsigned i = 0; i < 3u; ++i) {
        const uint32_t value = uid[i];
        for (unsigned j = 0; j < 4u; ++j) { out[i * 4u + j] = (uint8_t)(value >> (24u - 8u * j)); }
    }
}

size_t board_diagnostics(void *user, uint8_t *out, size_t capacity)
{
    (void)user;
    if (capacity < BRIDGE_BUS_DIAGNOSTICS_SIZE) { return BRIDGE_BUS_DIAGNOSTICS_SIZE; }
    for (size_t i = 0; i < BRIDGE_BUS_DIAGNOSTICS_SIZE; ++i) { out[i] = 0; }
    out[0] = BRIDGE_BUS_DIAGNOSTICS_VERSION;
    out[1] = last_stage;
    /* 只读的快照：不读 DR（读了会清掉接收和错误状态），不改 GPIO 的方向和上下拉，不发送，
     * 也不打开外设时钟。 */
    uint32_t idr = GPIO_IDR(BOARD_GPIO);
    out[2] = (idr & BOARD_TX_PIN) != 0u;
    const uint32_t values[] = {
        USART_SR(BOARD_UART), USART_CR1(BOARD_UART), USART_CR3(BOARD_UART),
        rx_errors, idr, GPIO_PUPDR(BOARD_GPIO), GPIO_MODER(BOARD_GPIO),
        GPIO_OTYPER(BOARD_GPIO), BOARD_GPIO_AFR(BOARD_GPIO), GPIO_ODR(BOARD_GPIO),
        USART_BRR(BOARD_UART), rx_activity.edges, rx_activity.low_samples,
        rx_activity.samples, rx_activity.window_cycles, rx_activity.max_gap,
        rx_irq_bytes
    };
    for (size_t i = 0; i < sizeof(values) / sizeof(values[0]); ++i) {
        for (size_t j = 0; j < 4u; ++j) { out[3u + i * 4u + j] = (uint8_t)(values[i] >> (j * 8u)); }
    }
    /* 最近一次舵机通信出错时的电池（board_power.c）：多半是舵机没电，还是电池掉压了。 */
    board_power_fault_t fault;
    board_power_fault(&fault);
    _Static_assert(3u + sizeof(values) + 8u == BRIDGE_BUS_DIAGNOSTICS_SIZE, "diagnostic size mismatch");
    uint8_t *f = out + 3u + sizeof(values);
    for (size_t j = 0; j < 4u; ++j) { f[j] = (uint8_t)(fault.at_ms >> (j * 8u)); }
    f[4] = (uint8_t)fault.mv; f[5] = (uint8_t)(fault.mv >> 8);
    f[6] = (uint8_t)fault.low_mv; f[7] = (uint8_t)(fault.low_mv >> 8);
    return BRIDGE_BUS_DIAGNOSTICS_SIZE;
}

void sys_tick_handler(void)
{
    ++milliseconds;
    board_power_tick(milliseconds);
#ifdef BOARD_STATUS_LED_PIN
    /* 心跳：时钟树、SysTick 和中断都在跑。 */
    if (milliseconds % 500u == 0u) { at32_pins_toggle(BOARD_STATUS_LED_GPIO, BOARD_STATUS_LED_PIN); }
#endif
}
uint32_t board_millis(void) { return milliseconds; }
static uint32_t cycles(void) { return DWT_CYCCNT; }
static bool expired(uint32_t start, uint32_t microseconds)
{
    /* 先用原始周期数相减，再换算：这样 DWT 每 25.6 秒回绕一次也不会算错。 */
    return (uint32_t)(cycles() - start) >= microseconds * (BOARD_CPU_HZ / 1000000u);
}

static void rx_activity_begin(void)
{
    rx_activity.start = rx_activity.last_sample = cycles();
    rx_activity.last_level = (GPIO_IDR(BOARD_GPIO) & BOARD_TX_PIN) != 0u;
    rx_activity.samples = 1u;
    rx_activity.low_samples = rx_activity.last_level ? 0u : 1u;
    rx_activity.active = true;
}

/* 观察等回复的最前面一段，最多 2 ms。GPIO 只读；UART 的接收中断和整次收发的时限照常。
 * 这段有上限的时间里先不轮询 USB，免得它把一整个很短的回复挡掉。 */
static bool rx_activity_sample(void)
{
    if (!rx_activity.active) { return false; }
    uint32_t now = cycles();
    uint32_t duration = (uint32_t)(now - rx_activity.start);
    if (duration >= 2000u * (BOARD_CPU_HZ / 1000000u)) {
        rx_activity.active = false;
        return false;
    }
    uint8_t level = (GPIO_IDR(BOARD_GPIO) & BOARD_TX_PIN) != 0u;
    uint32_t gap = (uint32_t)(now - rx_activity.last_sample);
    if (gap > rx_activity.max_gap) { rx_activity.max_gap = gap; }
    rx_activity.last_sample = now;
    rx_activity.window_cycles = duration;
    ++rx_activity.samples;
    rx_activity.low_samples += level == 0u;
    if (level != rx_activity.last_level) { ++rx_activity.edges; }
    rx_activity.last_level = level;
    return true;
}

void BOARD_UART_ISR(void)
{
    uint32_t sr = USART_SR(BOARD_UART);
    if (sr & (USART_SR_RXNE | USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) {
        uint8_t b = (uint8_t)USART_DR(BOARD_UART); /* 先读 SR 再读 DR，错误标志就清掉了。 */
        rx_errors |= sr & (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE);
        if (sr & USART_SR_RXNE) {
            ++rx_irq_bytes;
            uint16_t next = (uint16_t)((rx_head + 1u) % RX_SIZE);
            if (next == rx_tail) { rx_errors |= 0x80000000u; }
            else { uart_rx[rx_head] = b; rx_head = next; }
        }
    }
}

static void receive_mode(void)
{
    /* 赶在舵机能回复之前，放开主动驱动着的高电平。每次发送失败以后也必须做这一步收尾。 */
    bus_direction_set_rx(&GPIO_OTYPER(BOARD_GPIO), &USART_CR1(BOARD_UART), BOARD_TX_PIN);
}

void board_init(void)
{
    /* 赶在还没有东西能再次复位之前读；读完清掉，这样下次开机只看到它自己的原因。 */
    reset_flags = (uint8_t)(CRM_CTRLSTS_REG >> 24) & 0xfcu;
    CRM_CTRLSTS_REG |= 1u << 24;
#ifdef BOARD_STATUS_LED_PIN
    /* 设时钟之前就驱动：LED 一直不变，说明启动停住了。 */
    at32_clock_on(BOARD_STATUS_LED_GPIO_CLOCK);
    at32_pins_low(BOARD_STATUS_LED_GPIO, BOARD_STATUS_LED_PIN);
    at32_pins_mode(BOARD_STATUS_LED_GPIO, GPIO_MODE_OUTPUT, GPIO_PULL_NONE, BOARD_STATUS_LED_PIN);
#endif
    BOARD_CLOCK_SETUP();
    if (!at32_cycle_counter_on()) { for (;;) { /* 没有 UART 开着。 */ } }
    SysTick->CTRL |= SysTick_CTRL_CLKSOURCE_Msk; /* CPU 时钟 */
    SysTick->LOAD = BOARD_CPU_HZ / 1000u - 1u;
    SysTick->CTRL |= SysTick_CTRL_TICKINT_Msk;
    SysTick->CTRL |= SysTick_CTRL_ENABLE_Msk;
    /* PWM、电调、蜂鸣器、PINIO、传感器、蓝牙的引脚都不配置；别的输出只有上面那个可选的
     * 状态 LED。 */
    at32_clock_on(BOARD_GPIO_CLOCK);
    at32_clock_on(BOARD_UART_CLOCK);
    at32_pins_high(BOARD_GPIO, BOARD_TX_PIN);
    at32_pins_output(BOARD_GPIO, BOARD_IDLE_OUTPUT_TYPE, BOARD_TX_SPEED, BOARD_TX_PIN);
    at32_pins_mux(BOARD_GPIO, BOARD_TX_AF, BOARD_TX_PIN);
    at32_pins_mode(BOARD_GPIO, GPIO_MODE_MUX, BOARD_TX_PULL, BOARD_TX_PIN);
    at32_usart_off(BOARD_UART);
    at32_usart_8n1(BOARD_UART, BOARD_BUS_BAUD);
    USART_CR3(BOARD_UART) = USART_CR3_HDSEL | USART_CR3_EIE;
    at32_usart_mode(BOARD_UART, USART_CR1_RE);
    at32_usart_rx_interrupt_on(BOARD_UART);
    at32_irq_priority(BOARD_UART_IRQ, 0);
    at32_irq_on(BOARD_UART_IRQ);
    at32_usart_on(BOARD_UART);
}

static bool send_packet(const uint8_t *tx, size_t len, uint32_t start, uint32_t timeout_us)
{
    tx_trace.flags = 0u; /* 新的一次发送失败以后，不让人读到以前的记录。 */
    rx_activity.edges = rx_activity.low_samples = rx_activity.samples = 0u;
    rx_activity.window_cycles = rx_activity.max_gap = 0u;
    rx_activity.active = false;
    last_stage = 0u;
    /* 发送之前先停止接收，丢掉残留的接收字节和回声。忙等都有时限。 */
    USART_CR1(BOARD_UART) &= ~(USART_CR1_TE | USART_CR1_RE);
    at32_irq_off(BOARD_UART_IRQ);
    rx_head = rx_tail = 0; rx_errors = 0; rx_irq_bytes = 0;
    (void)USART_SR(BOARD_UART); (void)USART_DR(BOARD_UART);
    at32_irq_on(BOARD_UART_IRQ);
    if (!at32_pins_read(BOARD_GPIO, BOARD_TX_PIN)) { last_stage = 1u; receive_mode(); return false; }
#if BOARD_ACTIVE_TX
    /* 不能因为引脚某一刻恰好是高的，就把一个迟到的回复当成总线空闲。要连续两个 8N1 字符的
     * 时间都是高，总线上唯一的主机才打开主动驱动。 */
    const uint32_t idle_start = cycles();
    const uint32_t idle_cycles = (BOARD_CPU_HZ / BOARD_BUS_BAUD) * 20u;
    while ((uint32_t)(cycles() - idle_start) < idle_cycles) {
        if (!at32_pins_read(BOARD_GPIO, BOARD_TX_PIN)) {
            last_stage = 1u; receive_mode(); return false;
        }
        if (expired(start, timeout_us)) {
            last_stage = 3u; receive_mode(); return false;
        }
    }
#endif
    trace_begin(tx, len);
    /* 接收已经关了，总线刚才是空闲的高电平。在放开的状态下打开 USART 的发送，然后只在发
     * 这一包的时候主动驱动数据。 */
    bus_direction_set_tx(&GPIO_OTYPER(BOARD_GPIO), &USART_CR1(BOARD_UART),
                         BOARD_TX_PIN, BOARD_ACTIVE_TX != 0);
    for (size_t i = 0; i < len; ++i) {
        for (;;) {
            trace_sample();
            if (USART_SR(BOARD_UART) & USART_SR_TXE) { break; }
            if (expired(start, timeout_us)) {
                uint32_t end = cycles(); receive_mode(); trace_finish(end, false);
                last_stage = 2u; return false;
            }
        }
        if (expired(start, timeout_us)) {
            uint32_t end = cycles(); receive_mode(); trace_finish(end, false);
            last_stage = 3u; return false;
        }
        USART_DR(BOARD_UART) = tx[i];
    }
    /* 等 TC，不是 TXE：最后一个停止位发完了才能换方向。 */
    for (;;) {
        trace_sample();
        if (USART_SR(BOARD_UART) & USART_SR_TC) { break; }
        if (expired(start, timeout_us)) {
            uint32_t end = cycles(); receive_mode(); trace_finish(end, false);
            last_stage = 4u; return false;
        }
    }
    uint32_t end = cycles();
    receive_mode();
    trace_finish(end, true); /* 一定先打开接收，之后才给记录收尾。 */
    last_stage = 10u;
    return true;
}

static bool all_replies_arrived(const uint8_t *tx, size_t tx_len,
                                const uint8_t *rx, size_t len)
{
    size_t expected = (tx[4] == 0x82u && tx_len >= 9u) ? tx_len - 8u : 1u;
    size_t offset = 0, count = 0;
    while (offset + 4u <= len) {
        if (rx[offset] != 0xffu || rx[offset + 1u] != 0xffu || rx[offset + 3u] < 2u) { return false; }
        size_t frame = (size_t)rx[offset + 3u] + 4u;
        if (frame > len - offset) { return false; }
        offset += frame; ++count;
    }
    return offset == len && count >= expected;
}

bridge_reason_t board_exchange(void *user, const uint8_t *tx, size_t tx_len,
                               uint8_t *rx, size_t capacity, size_t *rx_len,
                               uint16_t timeout_ms, bool expect_reply)
{
    const board_link_t usb = {usb_link_epoch, usb_link_poll, BRIDGE_DIAG_USB_SESSION_CHANGED,
                              usb_link_epoch()};
    const board_link_t *link = user != NULL ? user : &usb;
    *rx_len = 0;
    const uint32_t epoch = link->request_epoch;
    if (link->epoch() != epoch) { last_stage = (uint8_t)link->changed_stage; return BRIDGE_WHY_LINK_RESET; }
    uint32_t start = cycles(), timeout_us = (uint32_t)timeout_ms * 1000u;
    if (!send_packet(tx, tx_len, start, timeout_us)) { return BRIDGE_WHY_SERVO_BUS; }
    if (link->epoch() != epoch) { last_stage = (uint8_t)link->changed_stage; return BRIDGE_WHY_LINK_RESET; }
    if (!expect_reply) { return BRIDGE_DONE; }
    rx_activity_begin();
    while (!expired(start, timeout_us)) {
        bool observing = rx_activity_sample();
        if (rx_errors) { last_stage = 5u; return BRIDGE_WHY_SERVO_BUS; }
        while (rx_tail != rx_head) {
            uint8_t b = uart_rx[rx_tail]; rx_tail = (uint16_t)((rx_tail + 1u) % RX_SIZE);
            if (*rx_len == capacity) { last_stage = 9u; return BRIDGE_WHY_SERVO_REPLY; }
            rx[(*rx_len)++] = b;
        }
        /* 取空队列的这段时间里，接收中断可能又看到了错误。 */
        if (rx_errors || (USART_SR(BOARD_UART) & (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE))) {
            last_stage = 5u;
            return BRIDGE_WHY_SERVO_BUS;
        }
        /* CRC、ID、重复、数据长度由不碰硬件的那部分逻辑检查。 */
        if (link->epoch() != epoch) { last_stage = (uint8_t)link->changed_stage; return BRIDGE_WHY_LINK_RESET; }
        if (*rx_len && all_replies_arrived(tx, tx_len, rx, *rx_len)) { return BRIDGE_DONE; }
        if (!observing && link->poll != NULL) {
            link->poll(); /* 照看上位机这条通道期间，舵机的接收中断照常工作。 */
        }
        if (link->epoch() != epoch) { last_stage = (uint8_t)link->changed_stage; return BRIDGE_WHY_LINK_RESET; }
    }
    last_stage = *rx_len ? 8u : 7u;
    return *rx_len ? BRIDGE_WHY_SERVO_REPLY : BRIDGE_WHY_SERVO_SILENT;
}

bool board_torque_off(void *user)
{
    (void)user;
    static const uint8_t stop[] = {0xff,0xff,0xfe,4,3,40,0,0xd2};
    bool sent = false;
    for (unsigned i = 0; i < 3u; ++i) {
        bool ok = send_packet(stop, sizeof(stop), cycles(), 3000u);
        sent = sent || ok;
    }
    return sent; /* 广播没有应答；绝不声称舵机真的停了。 */
}
