#ifndef DUCK_IMU_H
#define DUCK_IMU_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define IMU_SNAPSHOT_SIZE 40u
#define IMU_SNAPSHOT_VERSION 1u /* the snapshot's first byte */
#define IMU_STALE_MS 50u

typedef enum {
    IMU_DISABLED = 0, IMU_INITIALIZING = 1, IMU_READY = 2,
    IMU_NOT_FOUND = 3, IMU_IO_ERROR = 4, IMU_CONFIG_ERROR = 5, IMU_NO_DATA = 6
} imu_state_t;

typedef struct {
    void *user;
    /* One complete full-duplex SPI transaction, including CS assertion/release.
     * Must have a bounded timeout and release CS even on error. len <= 15.
     * No sensor transaction is performed by imu_snapshot(). */
    bool (*transfer)(void *user, const uint8_t *tx, uint8_t *rx, size_t len);
    uint32_t (*millis)(void *user);
} imu_io_t;

typedef struct {
    imu_io_t io;
    imu_state_t state;
    uint8_t whoami, phase;
    bool valid;
    uint32_t deadline_started_ms, last_poll_ms;
    uint32_t sequence, timestamp_ms, spi_errors;
    int16_t accel[3], gyro[3], temperature;
} imu_t;

/* NULL io leaves the sensor disabled without touching hardware. */
void imu_init(imu_t *imu, const imu_io_t *io);
/* Main-loop polling only; delay phases never busy-wait. */
void imu_poll(imu_t *imu);
/* Cached values in little-endian wire format, never packed native structs.
 * timestamp_ms is MCU acquisition time, not the sensor's hardware clock.
 * Unsigned millisecond subtraction is safe across the MCU timer's wrap. */
size_t imu_snapshot(const imu_t *imu, uint8_t *out, size_t capacity);
#endif
