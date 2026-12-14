#ifndef DUCK_EXT_FLASH_H
#define DUCK_EXT_FLASH_H
/* The external SPI NOR flash: a W25Q64 (8 MiB) on the FLOW AIO45's SPI2,
 * where Betaflight keeps blackbox logs. The board gives raw transactions;
 * model_store.h keeps model files in it. */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define EXT_FLASH_PAGE 256u
#define EXT_FLASH_SECTOR 4096u
#define EXT_FLASH_BLOCK 65536u

typedef struct {
    void *user;
    /* One transaction with CS held low: cmd_len command bytes, then len data
     * bytes sent from tx (0xff when NULL) and stored to rx (dropped when
     * NULL). Bounded; releases CS on every path. */
    bool (*transfer)(void *user, const uint8_t *cmd, size_t cmd_len, const uint8_t *tx, uint8_t *rx, size_t len);
    uint32_t (*millis)(void *user);
    uint32_t (*cycles)(void *user);
    /* Background read: CS low, the command by the CPU, then len bytes into
     * rx by DMA, returning at once. read_poll: 0 while busy, 1 done, -1
     * failed; CS is released once it returns nonzero. read_stop ends a read
     * at once. transfer refuses while one runs. */
    bool (*read_start)(void *user, const uint8_t *cmd, size_t cmd_len, uint8_t *rx, size_t len);
    int (*read_poll)(void *user);
    void (*read_stop)(void *user);
    /* Optional: called over and over while the chip is busy erasing or
     * programming (at most MODEL_SECTOR_ERASE_LIMIT_MS at a time), so the
     * caller can keep its watchdog fed. */
    void (*waiting)(void *user);
} ext_flash_io_t;

#endif
