/* Driver boundary tests use a deterministic SPI register device and clock.
 * No GPIO, interrupts, serial devices, or real motor hardware is accessed. */
#include "imu.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

typedef struct {
    uint8_t registers[128];
    uint32_t now;
    unsigned transactions, writes, sample_reads;
    bool fail;
    unsigned fail_transaction;
    uint8_t ignore_write;
    uint32_t reset_ms, enabled_ms;
    bool resetting, enabled;
} sensor_t;
static uint32_t now_ms(void *user) { return ((sensor_t *)user)->now; }
static bool transfer(void *user, const uint8_t *tx, uint8_t *rx, size_t len)
{
    sensor_t *s = user;
    ++s->transactions;
    if (s->fail || s->transactions == s->fail_transaction) { return false; }
    assert(len >= 2u && len <= 15u);
    if (s->resetting) { assert((uint32_t)(s->now - s->reset_ms) >= 1u); s->resetting = false; }
    if (s->enabled && !(tx[0] & 0x80u)) { assert((uint32_t)(s->now - s->enabled_ms) >= 1u); }
    memset(rx, 0, len);
    uint8_t reg = tx[0] & 0x7fu;
    if (tx[0] & 0x80u) {
        memcpy(rx + 1u, s->registers + reg, len - 1u);
        if (reg == 0x1du) { ++s->sample_reads; }
        if (reg == 0x2du) { s->registers[reg] = 0u; }
    } else {
        ++s->writes;
        assert(len == 2u);
        if (reg != s->ignore_write) { s->registers[reg] = tx[1]; }
        if (reg == 0x11u && tx[1] == 1u) {
            uint8_t identity = s->registers[0x75u];
            memset(s->registers, 0, sizeof(s->registers));
            s->registers[0x75u] = identity;
            s->registers[0x2du] = 0x10u;
            s->reset_ms = s->now; s->resetting = true;
        }
        if (reg == 0x4eu && tx[1] == 0x0fu) { s->enabled_ms = s->now; s->enabled = true; }
    }
    return true;
}
static void init(sensor_t *s, imu_t *imu, uint8_t identity)
{
    memset(s, 0, sizeof(*s));
    s->registers[0x75u] = identity;
    imu_io_t io = {.user = s, .transfer = transfer, .millis = now_ms};
    imu_init(imu, &io);
}
static void snapshot(imu_t *imu, uint8_t *out)
{ assert(imu_snapshot(imu, out, 40u) == 40u); }
static uint32_t u32(const uint8_t *p)
{ return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static void test_disabled_and_not_found(void)
{
    imu_t imu;
    uint8_t out[40];
    imu_init(&imu, NULL);
    imu_poll(&imu);
    snapshot(&imu, out);
    assert(out[0] == 1u && out[1] == 0u && out[2] == 0u && out[3] == 0u);
    assert(u32(out + 4u) == 0u && u32(out + 8u) == 0u && u32(out + 12u) == UINT32_MAX);
    assert(out[30] == 8u && out[32] == 0xe8u && out[33] == 3u && out[34] == 100u);
    memset(out, 0xa5, sizeof(out));
    assert(imu_snapshot(&imu, out, 39u) == 40u && out[0] == 0xa5u);
    sensor_t sensor;
    init(&sensor, &imu, 0xffu);
    imu_poll(&imu);
    snapshot(&imu, out);
    assert(out[1] == 3u && out[2] == 0xffu && out[3] == 0u);
    assert(sensor.writes == 1u); /* Selecting bank 0 is the only write before identity. */
    unsigned transactions = sensor.transactions;
    for (unsigned i = 0; i < 100; ++i) { ++sensor.now; imu_poll(&imu); }
    snapshot(&imu, out);
    assert(sensor.transactions == transactions && sensor.sample_reads == 0u);
}
static void start(sensor_t *sensor, imu_t *imu)
{
    imu_poll(imu);
    sensor->now += 2u;
    imu_poll(imu);
    sensor->now += 50u;
    imu_poll(imu);
}
static void test_configuration_and_startup_delay(void)
{
    sensor_t sensor;
    imu_t imu;
    uint8_t out[40];
    init(&sensor, &imu, 0x47u);
    imu_poll(&imu);
    snapshot(&imu, out);
    assert(out[1] == 1u && sensor.resetting);
    unsigned transactions = sensor.transactions;
    imu_poll(&imu);
    assert(sensor.transactions == transactions);
    sensor.now = 2u; imu_poll(&imu);
    assert(sensor.registers[0x4cu] == 0x33u); /* big endian and I2C disabled */
    assert(sensor.registers[0x4du] == 0x91u); /* internal clock */
    assert(sensor.registers[0x4fu] == 0x28u && sensor.registers[0x50u] == 0x28u);
    assert(sensor.registers[0x4eu] == 0x0fu && sensor.enabled);
    assert(sensor.registers[0x16u] == 0u && sensor.registers[0x5fu] == 0u);
    transactions = sensor.transactions;
    sensor.now = 51u; imu_poll(&imu);
    assert(sensor.transactions == transactions && sensor.sample_reads == 0u);
    sensor.now = 52u; imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 6u && out[2] == 0x47u && out[3] == 0u);
    assert(u32(out + 12u) == UINT32_MAX);
    init(&sensor, &imu, 0x47u);
    sensor.ignore_write = 0x50u;
    start(&sensor, &imu); snapshot(&imu, out);
    assert(out[1] == 5u && out[3] == 0u && !sensor.enabled);
    assert(sensor.sample_reads == 0u && u32(out + 36u) == 0u);
}
static void ready_sample(sensor_t *sensor)
{
    /* Literal sensor big-endian values: temp -132, acc [4096,-4096,2048],
     * gyro [-1,16384,-16384]. */
    const uint8_t data[14] = {0xffu,0x7cu, 0x10u,0u, 0xf0u,0u, 8u,0u,
                             0xffu,0xffu, 0x40u,0u, 0xc0u,0u};
    memcpy(sensor->registers + 0x1du, data, sizeof(data));
    sensor->registers[0x2du] = 8u;
}
static void test_sample_drdy_age_and_clock_wrap(void)
{
    sensor_t sensor;
    imu_t imu;
    uint8_t out[40];
    init(&sensor, &imu, 0x47u);
    sensor.now = UINT32_MAX - 100u;
    start(&sensor, &imu);
    sensor.now += 5u; ready_sample(&sensor); imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 2u && out[3] == 1u && u32(out + 4u) == 1u);
    assert(u32(out + 8u) == UINT32_MAX - 43u && u32(out + 12u) == 0u);
    const uint8_t expected[14] = {0u,0x10u, 0u,0xf0u, 0u,8u,
                                0xffu,0xffu, 0u,0x40u, 0u,0xc0u, 0x7cu,0xffu};
    assert(memcmp(out + 16u, expected, sizeof(expected)) == 0);
    assert(sensor.sample_reads == 1u);
    unsigned before = sensor.transactions;
    snapshot(&imu, out); snapshot(&imu, out);
    assert(sensor.transactions == before); /* Queries cannot trigger SPI. */
    sensor.now += 50u; imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 2u && out[3] == 1u && u32(out + 12u) == 50u);
    assert(u32(out + 4u) == 1u && sensor.sample_reads == 1u); /* No DRDY: no invented sample. */
    sensor.now += 1u; snapshot(&imu, out);
    assert(out[3] == 3u && u32(out + 12u) == 51u);
    sensor.now += 4u; imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 6u && out[3] == 3u && u32(out + 4u) == 1u);
    ready_sample(&sensor); sensor.now += 5u; imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 2u && out[3] == 1u && u32(out + 4u) == 2u);
    /* Sensor invalid sentinel must not replace the last good sample. */
    ready_sample(&sensor); sensor.registers[0x1fu] = 0x80u;
    sensor.now += 5u; imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 6u && u32(out + 4u) == 2u);
    assert(memcmp(out + 16u, expected, sizeof(expected)) == 0);
}
static void test_io_failures_preserve_cache_and_allow_recovery(void)
{
    sensor_t sensor;
    imu_t imu;
    uint8_t out[40], before[40];
    init(&sensor, &imu, 0x47u);
    start(&sensor, &imu);
    unsigned startup_count = sensor.transactions;
    /* A bounded SPI adapter reports a timeout as false at any startup step. */
    for (unsigned step = 1u; step <= startup_count; ++step) {
        init(&sensor, &imu, 0x47u);
        sensor.fail_transaction = step;
        start(&sensor, &imu); snapshot(&imu, out);
        assert(out[1] == 4u && out[3] == 0u && u32(out + 36u) == 1u);
        unsigned count = sensor.transactions;
        sensor.now += 1000u; imu_poll(&imu);
        assert(sensor.transactions == count); /* No endless startup retries. */
    }
    init(&sensor, &imu, 0x47u); start(&sensor, &imu);
    ready_sample(&sensor); sensor.now += 5u; imu_poll(&imu); snapshot(&imu, before);
    /* A timeout on the data burst cannot commit any partially read bytes. */
    ready_sample(&sensor); sensor.now += 5u;
    sensor.fail_transaction = sensor.transactions + 2u;
    imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 4u && out[3] == 1u && u32(out + 36u) == 1u);
    assert(u32(out + 4u) == 1u && u32(out + 8u) == u32(before + 8u));
    assert(memcmp(out + 16u, before + 16u, 14u) == 0);
    sensor.fail = true; sensor.now += 100u; imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 4u && out[3] == 3u && u32(out + 36u) == 2u);
    sensor.fail = false; sensor.now += 5u; ready_sample(&sensor); imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 2u && out[3] == 1u && u32(out + 4u) == 2u && u32(out + 36u) == 2u);
}
static void test_disconnected_miso_is_not_fresh_data(void)
{
    sensor_t sensor;
    imu_t imu;
    uint8_t out[40];
    init(&sensor, &imu, 0x47u); start(&sensor, &imu);
    ready_sample(&sensor); sensor.now += 5u; imu_poll(&imu);
    memset(sensor.registers + 0x1du, 0xff, 14u);
    sensor.registers[0x2du] = 0xffu;
    sensor.now += 5u; imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 4u && u32(out + 4u) == 1u && u32(out + 36u) == 1u);
    assert(sensor.sample_reads == 1u);
    sensor.now += 5u; ready_sample(&sensor); imu_poll(&imu); snapshot(&imu, out);
    assert(out[1] == 2u && u32(out + 4u) == 2u);
}
int main(void)
{
    test_disabled_and_not_found();
    test_configuration_and_startup_delay();
    test_sample_drdy_age_and_clock_wrap();
    test_io_failures_preserve_cache_and_allow_recovery();
    test_disconnected_miso_is_not_fresh_data();
    puts("imu: identification, configuration, DRDY, signed data, wrap, stale and SPI failures passed");
    return 0;
}
