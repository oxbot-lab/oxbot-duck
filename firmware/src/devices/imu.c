/* 自己写的 ICM-42688-P 驱动，依据 TDK DS-000347 v1.6。
 * 固定用内部时钟，100 Hz，+/-8 g，+/-1000 dps；不用 FIFO 和中断。
 * 只给传感器原始的轴：不含安装方向的旋转，也不含姿态估计。 */
#include "imu.h"
#include <string.h>

static uint32_t millis(const imu_t *imu)
{ return imu->io.millis != NULL ? imu->io.millis(imu->io.user) : 0u; }
static bool transaction(imu_t *imu, const uint8_t *tx, uint8_t *rx, size_t length)
{
    if (!imu->io.transfer(imu->io.user, tx, rx, length)) {
        ++imu->spi_errors;
        imu->state = IMU_IO_ERROR;
        return false;
    }
    return true;
}
static bool write_register(imu_t *imu, uint8_t address, uint8_t value)
{
    const uint8_t tx[2] = {address, value};
    uint8_t rx[2];
    return transaction(imu, tx, rx, sizeof(tx));
}
static bool read_register(imu_t *imu, uint8_t address, uint8_t *value)
{
    const uint8_t tx[2] = {(uint8_t)(address | 0x80u), 0u};
    uint8_t rx[2];
    if (!transaction(imu, tx, rx, sizeof(tx))) { return false; }
    *value = rx[1];
    return true;
}
static void put16(uint8_t *out, uint16_t value)
{ out[0] = (uint8_t)value; out[1] = (uint8_t)(value >> 8); }
static void put32(uint8_t *out, uint32_t value)
{ for (unsigned i = 0; i < 4u; ++i) { out[i] = (uint8_t)(value >> (i * 8u)); } }

void imu_init(imu_t *imu, const imu_io_t *io)
{
    memset(imu, 0, sizeof(*imu));
    if (io != NULL && io->transfer != NULL && io->millis != NULL) {
        imu->io = *io;
        imu->state = IMU_INITIALIZING;
    }
}
static bool verify_register(imu_t *imu, uint8_t reg, uint8_t expected)
{
    uint8_t actual;
    if (!read_register(imu, reg, &actual)) { return false; }
    if (actual != expected) { imu->state = IMU_CONFIG_ERROR; return false; }
    return true;
}
static bool configure(imu_t *imu)
{
    /* 传感器复位以后加速度计和陀螺仪都是 OFF。电源以外的配置全部核对过才打开它们；
     * 不驱动外部时钟引脚。 */
    static const uint8_t settings[][2] = {
        {0x16u, 0u}, {0x5fu, 0u}, /* FIFO 旁路，数据源都关掉 */
        {0x4cu, 0x33u},           /* 传感器数据用大端，关掉 I2C */
        {0x4du, 0x91u},           /* 默认的内部 PLL/RC，RTC_MODE=0 */
        {0x4fu, 0x28u}, {0x50u, 0x28u}, /* 100 Hz, +/-1000 dps, +/-8 g */
        {0x63u, 0u}, {0x65u, 0u} /* 读状态时清 DRDY，什么都不接到 INT1 */
    };
    for (size_t i = 0; i < sizeof(settings) / sizeof(settings[0]); ++i) {
        if (!write_register(imu, settings[i][0], settings[i][1]) ||
            !verify_register(imu, settings[i][0], settings[i][1])) { return false; }
    }
    return write_register(imu, 0x4eu, 0x0fu); /* 加速度计和陀螺仪都用低噪声模式 */
}
static int16_t signed_be(const uint8_t *bytes)
{
    uint16_t raw = (uint16_t)((uint16_t)bytes[0] << 8 | bytes[1]);
    /* 避开由实现定义的 uint16_t -> int16_t 转换。 */
    return (int16_t)(raw >= 0x8000u ? (int32_t)raw - 65536 : (int32_t)raw);
}
static void sample(imu_t *imu, uint32_t now)
{
    if ((uint32_t)(now - imu->last_poll_ms) < 2u) { return; }
    imu->last_poll_ms = now;
    uint8_t status;
    if (!read_register(imu, 0x2du, &status)) { return; }
    /* SPI 没有应答：MISO 断开或者被上拉时可能读回全 FF，外设也不报错。
     * INT_STATUS 的 bit 7 是保留位，固定是 0。 */
    if (status & 0x80u) { ++imu->spi_errors; imu->state = IMU_IO_ERROR; return; }
    if (!(status & 8u)) {
        if (!imu->valid || (uint32_t)(now - imu->timestamp_ms) > IMU_STALE_MS) {
            if (imu->state != IMU_IO_ERROR) { imu->state = IMU_NO_DATA; }
        }
        return;
    }
    uint8_t tx[15] = {0x9du}, rx[15];
    if (!transaction(imu, tx, rx, sizeof(tx))) { return; }
    int16_t values[7];
    for (unsigned i = 0; i < 7u; ++i) {
        values[i] = signed_be(rx + 1u + i * 2u);
        /* 加速度计和陀螺仪保留这个值不用；温度复位以后是这个值，换算出来是 -222 C，
         * 在支持的工作范围之外。 */
        if (values[i] == INT16_MIN) { imu->state = IMU_NO_DATA; return; }
    }
    imu->temperature = values[0];
    for (unsigned i = 0; i < 3u; ++i) {
        imu->accel[i] = values[1u + i]; imu->gyro[i] = values[4u + i];
    }
    imu->timestamp_ms = millis(imu);
    ++imu->sequence;
    imu->valid = true;
    imu->state = IMU_READY;
}
void imu_poll(imu_t *imu)
{
    if (imu->phase == 3u) { sample(imu, millis(imu)); return; }
    if (imu->state != IMU_INITIALIZING) { return; }
    uint32_t now = millis(imu);
    if (imu->phase == 0u) {
        if (!write_register(imu, 0x76u, 0u) || !read_register(imu, 0x75u, &imu->whoami)) { return; }
        if (imu->whoami != 0x47u) { imu->state = IMU_NOT_FOUND; return; }
        if (!write_register(imu, 0x11u, 1u)) { return; }
        imu->deadline_started_ms = millis(imu);
        imu->phase = 1u;
    } else if (imu->phase == 1u) {
        /* 毫秒计数差 2，保证软复位以后实际至少过了 1 ms。 */
        if ((uint32_t)(now - imu->deadline_started_ms) < 2u) { return; }
        uint8_t status;
        if (!read_register(imu, 0x2du, &status)) { return; }
        if (!(status & 0x10u)) { imu->state = IMU_CONFIG_ERROR; return; }
        if (!verify_register(imu, 0x75u, 0x47u) ||
            !verify_register(imu, 0x4eu, 0u) || !configure(imu)) { return; }
        imu->deadline_started_ms = millis(imu);
        imu->phase = 2u;
    } else if (imu->phase == 2u) {
        /* 比陀螺仪 30 ms 的启动时间和 200 us 内不能写寄存器的限制都长。 */
        if ((uint32_t)(now - imu->deadline_started_ms) < 50u) { return; }
        if (!verify_register(imu, 0x4eu, 0x0fu)) { return; }
        imu->state = IMU_NO_DATA;
        imu->phase = 3u;
        imu->last_poll_ms = now;
    }
}
size_t imu_snapshot(const imu_t *imu, uint8_t *out, size_t capacity)
{
    if (capacity < IMU_SNAPSHOT_SIZE) { return IMU_SNAPSHOT_SIZE; }
    memset(out, 0, IMU_SNAPSHOT_SIZE);
    uint32_t age = imu->valid ? (uint32_t)(millis(imu) - imu->timestamp_ms) : UINT32_MAX;
    out[0] = IMU_SNAPSHOT_VERSION; out[1] = (uint8_t)imu->state; out[2] = imu->whoami;
    out[3] = imu->valid ? (uint8_t)(1u | (age > IMU_STALE_MS ? 2u : 0u)) : 0u;
    put32(out + 4u, imu->sequence); put32(out + 8u, imu->timestamp_ms); put32(out + 12u, age);
    for (unsigned i = 0; i < 3u; ++i) {
        put16(out + 16u + 2u * i, (uint16_t)imu->accel[i]);
        put16(out + 22u + 2u * i, (uint16_t)imu->gyro[i]);
    }
    put16(out + 28u, (uint16_t)imu->temperature);
    put16(out + 30u, 8u); put16(out + 32u, 1000u); put16(out + 34u, 100u);
    put32(out + 36u, imu->spi_errors);
    return IMU_SNAPSHOT_SIZE;
}
