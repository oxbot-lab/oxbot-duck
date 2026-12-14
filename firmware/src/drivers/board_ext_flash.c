#include "board.h"
#include "board_config.h"
#include "ext_flash.h"
#include "at32_hw.h"

/* 片外 Flash 的 SPI、引脚、CS 和 DMAMUX 请求来自 target.h（FLOW AIO45 上是 SPI2，它自己的
 * 总线，不是 IMU 的那条）。模式 0，高位在前，8 位；APB1 跑的是 CPU 时钟。 */
#define FLASH_SPI BOARD_FLASH_SPI
#define FLASH_SPI_ERRORS (SPI_SR_MODF | SPI_SR_OVR | SPI_SR_CRCERR)
#define FLASH_CS_GPIO BOARD_FLASH_CS_GPIO
#define FLASH_CS_PIN BOARD_FLASH_CS_PIN
#define CYCLES_PER_US (BOARD_CPU_HZ / 1000000u)
/* 数据不少于这么多字节就用 DMA 传；命令和读状态由 CPU 传。 */
#define DMA_MIN_BYTES 64u

/* DMA1 和它的 DMAMUX，按地址写。偏移来自厂家 Artery 的 SDK v2.2.5（dma_type、
 * dma_channel_type，at32f435_437.h）。通道 1 从片外 Flash 的 SPI 收，通道 2 往它发。 */
#define CRM_AHBEN1 MMIO32(0x40023800u + 0x30u)
#define CRM_AHBEN1_DMA1 (1u << 22)
#define DMA1_ADDR 0x40026400u
#define DMA_STS MMIO32(DMA1_ADDR + 0x00u)
#define DMA_CLR MMIO32(DMA1_ADDR + 0x04u)
#define DMA_CTRL(n) MMIO32(DMA1_ADDR + 0x08u + 0x14u * ((n) - 1u))
#define DMA_DTCNT(n) MMIO32(DMA1_ADDR + 0x0cu + 0x14u * ((n) - 1u))
#define DMA_PADDR(n) MMIO32(DMA1_ADDR + 0x10u + 0x14u * ((n) - 1u))
#define DMA_MADDR(n) MMIO32(DMA1_ADDR + 0x14u + 0x14u * ((n) - 1u))
#define DMA_MUXSEL MMIO32(DMA1_ADDR + 0x100u)       /* bit 0：请求走 DMAMUX */
#define DMA_MUXCTRL(n) MMIO32(DMA1_ADDR + 0x104u + 4u * ((n) - 1u))
#define DMA_CTRL_CHEN (1u << 0)
#define DMA_CTRL_DTD (1u << 4) /* 从内存到外设 */
#define DMA_CTRL_MINCM (1u << 7)
#define DMA_CTRL_CHPL_HIGH (2u << 12)
#define DMA_CTRL_CHPL_VERY_HIGH (3u << 12)
#define DMA_FLAGS(n) (0xfu << (4u * ((n) - 1u)))
#define DMA_FDTF(n) (2u << (4u * ((n) - 1u)))   /* 传输完成 */
#define DMA_DTERRF(n) (8u << (4u * ((n) - 1u))) /* 传输出错 */
#define RX_CHANNEL 1u
#define TX_CHANNEL 2u
#define DMA_MAX_COUNT 65535u

#define DIVIDER 4u /* SPI_CR1_BAUDRATE_FPCLK_DIV_4: 36 MHz */

static void spi_reset(void)
{
    at32_reset_pulse(BOARD_FLASH_SPI_RESET);
    SPI_CR2(FLASH_SPI) = 0u;
    SPI_CR1(FLASH_SPI) = SPI_CR1_MSTR | SPI_CR1_SSM | SPI_CR1_SSI | SPI_CR1_BAUDRATE_FPCLK_DIV_4 | SPI_CR1_SPE;
}
static void wait_us(uint32_t us)
{
    const uint32_t start = DWT_CYCCNT;
    while ((uint32_t)(DWT_CYCCNT - start) < us * CYCLES_PER_US) { }
}

/* 在路上的最多两个字节，所以每个字节都在第三个收完之前读走。 */
static bool shift(const uint8_t *tx, uint8_t *rx, size_t len, uint32_t start, uint32_t limit)
{
    size_t sent = 0u, received = 0u;
    while (received < len) {
        const uint32_t status = SPI_SR(FLASH_SPI);
        if ((status & FLASH_SPI_ERRORS) != 0u) { return false; }
        bool moved = false;
        if ((status & SPI_SR_RXNE) != 0u) {
            const uint8_t byte = *(volatile uint8_t *)&SPI_DR(FLASH_SPI);
            if (rx != NULL) { rx[received] = byte; }
            ++received;
            moved = true;
        }
        if (sent < len && sent - received < 2u && (status & SPI_SR_TXE) != 0u) {
            *(volatile uint8_t *)&SPI_DR(FLASH_SPI) = tx != NULL ? tx[sent] : 0xffu;
            ++sent;
            moved = true;
        }
        /* 用原始周期数相减，DWT 大约 25 秒回绕一次也不要紧。 */
        if (!moved && (uint32_t)(DWT_CYCCNT - start) >= limit) { return false; }
    }
    return true;
}

static void dma_start(const uint8_t *tx, uint8_t *rx, uint32_t n)
{
    static uint8_t ones = 0xffu, sink;
    DMA_CTRL(RX_CHANNEL) = 0u;
    DMA_CTRL(TX_CHANNEL) = 0u;
    DMA_CLR = DMA_FLAGS(RX_CHANNEL) | DMA_FLAGS(TX_CHANNEL);
    DMA_PADDR(RX_CHANNEL) = (uint32_t)&SPI_DR(FLASH_SPI);
    DMA_MADDR(RX_CHANNEL) = (uint32_t)(rx != NULL ? rx : &sink);
    DMA_DTCNT(RX_CHANNEL) = n;
    DMA_PADDR(TX_CHANNEL) = (uint32_t)&SPI_DR(FLASH_SPI);
    DMA_MADDR(TX_CHANNEL) = (uint32_t)(tx != NULL ? tx : &ones);
    DMA_DTCNT(TX_CHANNEL) = n;
    /* 先开接收，优先级也更高，这样不会有字节溢出。 */
    DMA_CTRL(RX_CHANNEL) = DMA_CTRL_CHPL_VERY_HIGH | (rx != NULL ? DMA_CTRL_MINCM : 0u) | DMA_CTRL_CHEN;
    DMA_CTRL(TX_CHANNEL) = DMA_CTRL_CHPL_HIGH | DMA_CTRL_DTD | (tx != NULL ? DMA_CTRL_MINCM : 0u) | DMA_CTRL_CHEN;
    SPI_CR2(FLASH_SPI) = SPI_CR2_RXDMAEN | SPI_CR2_TXDMAEN;
}
static void dma_stop(void)
{
    SPI_CR2(FLASH_SPI) = 0u;
    DMA_CTRL(RX_CHANNEL) = 0u;
    DMA_CTRL(TX_CHANNEL) = 0u;
}
/* 这一段还在传是 0，所有字节都收进来了是 1，DMA 或 SPI 出错是 -1。 */
static int dma_state(void)
{
    if ((DMA_STS & (DMA_DTERRF(RX_CHANNEL) | DMA_DTERRF(TX_CHANNEL))) != 0u ||
        (SPI_SR(FLASH_SPI) & FLASH_SPI_ERRORS) != 0u) {
        return -1;
    }
    return (DMA_STS & DMA_FDTF(RX_CHANNEL)) != 0u ? 1 : 0;
}
static uint32_t dma_piece(size_t left) { return left > DMA_MAX_COUNT ? DMA_MAX_COUNT : (uint32_t)left; }

/* 约定和 shift 一样，用 DMA 传，分成每段最多 65535 字节。一直等到传完才返回：计时测试要的
 * 是总线上花的时间。 */
static bool dma_shift(const uint8_t *tx, uint8_t *rx, size_t len, uint32_t start, uint32_t limit)
{
    for (size_t offset = 0u; offset < len;) {
        const uint32_t n = dma_piece(len - offset);
        dma_start(tx != NULL ? tx + offset : NULL, rx != NULL ? rx + offset : NULL, n);
        int state;
        while ((state = dma_state()) == 0) {
            if ((uint32_t)(DWT_CYCCNT - start) >= limit) { state = -1; break; }
        }
        dma_stop();
        if (state < 0) { return false; }
        offset += n;
    }
    return true;
}

static bool bus_idle(uint32_t start, uint32_t limit)
{
    while ((SPI_SR(FLASH_SPI) & SPI_SR_BSY) != 0u) {
        if ((uint32_t)(DWT_CYCCNT - start) >= limit) { return false; }
    }
    return true;
}
static void select_chip(void)
{
    at32_pins_low(FLASH_CS_GPIO, FLASH_CS_PIN);
    wait_us(1u); /* 第一个时钟之前让 CS 稳下来：PC13（FLOW AIO45 的 CS）在 STM32F4 这类芯片上
                  * 是低速引脚。 */
}
/* 一定放开 CS，每条出错的路径也一样。 */
static void release_chip(bool okay)
{
    at32_pins_high(FLASH_CS_GPIO, FLASH_CS_PIN);
    if (!okay) { spi_reset(); }
    wait_us(1u);
}

/* 后台的那次读：它分的各段，和它一直拉低着的 CS。 */
static struct {
    uint8_t *rx;
    size_t len, offset;
    uint32_t piece, started;
    bool active;
} background;

static bool transfer(void *user, const uint8_t *cmd, size_t cmd_len, const uint8_t *tx, uint8_t *rx, size_t len)
{
    (void)user;
    if (background.active) { return false; }
    /* 时钟打完所需时间的两倍，再给 CPU 循环自己的开销留一个下限：读 230 KB 最多约 0.1 秒，
     * 在看门狗的时间以内。 */
    const uint32_t per_byte = 16u * DIVIDER > 64u ? 16u * DIVIDER : 64u;
    const uint32_t limit = 1000u * CYCLES_PER_US + (uint32_t)(cmd_len + len) * per_byte;
    select_chip();
    const uint32_t start = DWT_CYCCNT;
    const bool okay = shift(cmd, NULL, cmd_len, start, limit) &&
                      (len >= DMA_MIN_BYTES ? dma_shift(tx, rx, len, start, limit) : shift(tx, rx, len, start, limit)) &&
                      bus_idle(start, limit);
    release_chip(okay);
    return okay;
}

static bool read_start(void *user, const uint8_t *cmd, size_t cmd_len, uint8_t *rx, size_t len)
{
    (void)user;
    if (background.active || len == 0u) { return false; }
    select_chip();
    const uint32_t start = DWT_CYCCNT;
    if (!shift(cmd, NULL, cmd_len, start, 1000u * CYCLES_PER_US)) {
        release_chip(false);
        return false;
    }
    background.rx = rx;
    background.len = len;
    background.offset = 0u;
    background.piece = dma_piece(len);
    background.started = start;
    background.active = true;
    dma_start(NULL, rx, background.piece);
    return true;
}
static int read_poll(void *user)
{
    (void)user;
    if (!background.active) { return -1; }
    /* 时钟打完所需时间的四倍：读了这么久就是出问题了。 */
    const uint32_t limit = 1000u * CYCLES_PER_US + (uint32_t)background.len * 32u * DIVIDER;
    int state = dma_state();
    if (state == 0) {
        if ((uint32_t)(DWT_CYCCNT - background.started) < limit) { return 0; }
        state = -1;
    }
    dma_stop();
    if (state > 0) {
        background.offset += background.piece;
        if (background.offset < background.len) {
            background.piece = dma_piece(background.len - background.offset);
            dma_start(NULL, background.rx + background.offset, background.piece);
            return 0;
        }
        state = bus_idle(background.started, limit) ? 1 : -1;
    }
    background.active = false;
    release_chip(state > 0);
    return state;
}
static void read_stop(void *user)
{
    (void)user;
    if (!background.active) { return; }
    dma_stop();
    background.active = false;
    release_chip(false); /* 这次复位也把留在接收端的一个字节丢掉。 */
}

static uint32_t clock_ms(void *user) { (void)user; return board_millis(); }
static uint32_t clock_cycles(void *user) { (void)user; return DWT_CYCCNT; }

void board_ext_flash_init(ext_flash_io_t *io)
{
    at32_clock_on(BOARD_FLASH_SPI_GPIO_CLOCK);
    at32_clock_on(BOARD_FLASH_CS_GPIO_CLOCK);
    at32_clock_on(BOARD_FLASH_SPI_CLOCK);
    at32_pins_high(FLASH_CS_GPIO, FLASH_CS_PIN);
    at32_pins_output(FLASH_CS_GPIO, GPIO_OUTPUT_PUSH_PULL, GPIO_DRIVE_STRENGTH_STRONGER, FLASH_CS_PIN);
    at32_pins_mode(FLASH_CS_GPIO, GPIO_MODE_OUTPUT, GPIO_PULL_NONE, FLASH_CS_PIN);
    at32_pins_output(BOARD_FLASH_SPI_GPIO, GPIO_OUTPUT_PUSH_PULL, GPIO_DRIVE_STRENGTH_STRONGER, BOARD_FLASH_SCK_PIN | BOARD_FLASH_MOSI_PIN);
    at32_pins_mux(BOARD_FLASH_SPI_GPIO, BOARD_FLASH_SPI_AF, BOARD_FLASH_SCK_PIN | BOARD_FLASH_MISO_PIN | BOARD_FLASH_MOSI_PIN);
    at32_pins_mode(BOARD_FLASH_SPI_GPIO, GPIO_MODE_MUX, GPIO_PULL_NONE,
                    BOARD_FLASH_SCK_PIN | BOARD_FLASH_MISO_PIN | BOARD_FLASH_MOSI_PIN);
    spi_reset();
    CRM_AHBEN1 |= CRM_AHBEN1_DMA1;
    DMA_MUXSEL = 1u;
    DMA_MUXCTRL(RX_CHANNEL) = BOARD_FLASH_DMAMUX_RX;
    DMA_MUXCTRL(TX_CHANNEL) = BOARD_FLASH_DMAMUX_TX;
    *io = (ext_flash_io_t){.user = NULL, .transfer = transfer, .millis = clock_ms, .cycles = clock_cycles,
                           .read_start = read_start, .read_poll = read_poll, .read_stop = read_stop};
}
