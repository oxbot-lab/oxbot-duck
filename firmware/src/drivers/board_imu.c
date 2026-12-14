#include "board.h"
#include "board_config.h"
#include "imu.h"
#if BOARD_IMU
#include "at32_hw.h"
#endif

_Static_assert(IMU_SNAPSHOT_SIZE == BRIDGE_IMU_SIZE, "IMU wire size mismatch");
_Static_assert(IMU_SNAPSHOT_VERSION == BRIDGE_IMU_VERSION, "IMU: the reply's version byte is INFO's");
static imu_t sensor;
#if BOARD_IMU
static uint32_t boot_ms;
#define IMU_SPI_CR1 (SPI_CR1_MSTR | SPI_CR1_SSM | SPI_CR1_SSI | SPI_CR1_BAUDRATE_FPCLK_DIV_128 | SPI_CR1_SPE)
#define IMU_SPI_ERRORS (SPI_SR_MODF | SPI_SR_OVR | SPI_SR_CRCERR)

static void spi_reset(void)
{
    at32_reset_pulse(BOARD_IMU_SPI_RESET);
    SPI_CR2(BOARD_IMU_SPI) = 0u;
    /* IMU 的 SPI（target.h；FLOW AIO45 上是 APB2 上的 SPI1）/128：
     * 144 MHz -> 1.125 MHz；模式 0，高位在前，8 位。 */
    SPI_CR1(BOARD_IMU_SPI) = IMU_SPI_CR1;
}
static bool wait_flag(uint32_t mask, bool set, uint32_t start)
{
    for (;;) {
        uint32_t status = SPI_SR(BOARD_IMU_SPI);
        /* 用原始周期数相减，DWT 大约 25 秒回绕一次也不要紧。 */
        if ((status & IMU_SPI_ERRORS) ||
            (uint32_t)(DWT_CYCCNT - start) >= 2000u * (BOARD_CPU_HZ / 1000000u)) { return false; }
        if (((status & mask) != 0u) == set) { return true; }
    }
}
static bool spi_transfer(void *user, const uint8_t *tx, uint8_t *rx, size_t len)
{
    (void)user;
    if (len == 0u || len > 15u) { return false; }
    uint32_t start = DWT_CYCCNT;
    at32_pins_low(BOARD_IMU_CS_GPIO, BOARD_IMU_CS_PIN);
    bool okay = true;
    for (size_t i = 0; i < len; ++i) {
        if (!wait_flag(SPI_SR_TXE, true, start)) { okay = false; break; }
        *(volatile uint8_t *)&SPI_DR(BOARD_IMU_SPI) = tx[i];
        if (!wait_flag(SPI_SR_RXNE, true, start)) { okay = false; break; }
        rx[i] = *(volatile uint8_t *)&SPI_DR(BOARD_IMU_SPI);
    }
    if (okay) { okay = wait_flag(SPI_SR_BSY, false, start); }
    at32_pins_high(BOARD_IMU_CS_GPIO, BOARD_IMU_CS_PIN); /* 一定放开 CS，每条出错的路径也一样。 */
    if (!okay) { spi_reset(); }
    /* 两次传输之间 CS 至少高 1 us（传感器要求 500 ns）。 */
    start = DWT_CYCCNT;
    while ((uint32_t)(DWT_CYCCNT - start) < BOARD_CPU_HZ / 1000000u) { }
    return okay;
}
static uint32_t clock_ms(void *user) { (void)user; return board_millis(); }
#endif

void board_imu_init(void)
{
#if BOARD_IMU
    /* SPI、它的引脚和 CS 来自 target.h，那里还列着故意留在复位状态的引脚。 */
    at32_clock_on(BOARD_IMU_SPI_GPIO_CLOCK);
    at32_clock_on(BOARD_IMU_CS_GPIO_CLOCK);
    at32_clock_on(BOARD_IMU_SPI_CLOCK);
    at32_pins_high(BOARD_IMU_CS_GPIO, BOARD_IMU_CS_PIN);
    at32_pins_output(BOARD_IMU_CS_GPIO, GPIO_OUTPUT_PUSH_PULL, GPIO_DRIVE_STRENGTH_STRONGER, BOARD_IMU_CS_PIN);
    at32_pins_mode(BOARD_IMU_CS_GPIO, GPIO_MODE_OUTPUT, GPIO_PULL_NONE, BOARD_IMU_CS_PIN);
    at32_pins_output(BOARD_IMU_SPI_GPIO, GPIO_OUTPUT_PUSH_PULL, GPIO_DRIVE_STRENGTH_STRONGER, BOARD_IMU_SCK_PIN | BOARD_IMU_MOSI_PIN);
    at32_pins_mux(BOARD_IMU_SPI_GPIO, BOARD_IMU_SPI_AF, BOARD_IMU_SCK_PIN | BOARD_IMU_MISO_PIN | BOARD_IMU_MOSI_PIN);
    at32_pins_mode(BOARD_IMU_SPI_GPIO, GPIO_MODE_MUX, GPIO_PULL_NONE, BOARD_IMU_SCK_PIN | BOARD_IMU_MISO_PIN | BOARD_IMU_MOSI_PIN);
    spi_reset();
    const imu_io_t io = {.user = NULL, .transfer = spi_transfer, .millis = clock_ms};
    imu_init(&sensor, &io);
    boot_ms = board_millis();
#else
    imu_init(&sensor, NULL);
#endif
}
void board_imu_poll(void)
{
#if BOARD_IMU
    /* 给板子电源稳定留的余量，比传感器 1 ms 的 POR 宽裕得多。
     * 异步：这段时间里 USB、UART 和租约的计时照常进行。 */
    if ((uint32_t)(board_millis() - boot_ms) < 25u) { return; }
    imu_poll(&sensor);
#endif
}
size_t board_imu(void *user, uint8_t *out, size_t capacity)
{
    (void)user;
    return imu_snapshot(&sensor, out, capacity);
}

bool board_imu_latest(int16_t accel[3], int16_t gyro[3], uint32_t *sequence)
{
    *sequence = sensor.sequence;
    return board_imu_sample(accel, gyro);
}

bool board_imu_sample(int16_t accel[3], int16_t gyro[3])
{
    /* 就是上位机客户端的 "usable"：就绪、手里有一个样本、没过期。 */
    if (sensor.state != IMU_READY || !sensor.valid ||
        (uint32_t)(board_millis() - sensor.timestamp_ms) > IMU_STALE_MS) { return false; }
    for (unsigned i = 0; i < 3u; ++i) { accel[i] = sensor.accel[i]; gyro[i] = sensor.gyro[i]; }
    return true;
}
