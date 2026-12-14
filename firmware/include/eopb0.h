#ifndef DUCK_EOPB0_H
#define DUCK_EOPB0_H
/* The EOPB0 option byte: how the AT32F435's 640 KiB of SRAM is split between
 * SRAM proper and the zero-wait flash mirror (tier 0: 512 KiB SRAM, 128 KiB
 * zero-wait ... tier 6: 128 KiB SRAM, 512 KiB zero-wait). It takes effect at
 * reset. Programming it erases the whole user system data (the vendor SDK
 * keeps the access protection), so it is only done while every other field
 * still has its erased value. */
#include <stdbool.h>
#include <stdint.h>

typedef enum {
    EOPB0_OK = 0,            /* already the wanted tier */
    EOPB0_NOT_DEFAULT = 1,   /* other user system data set: refused, left as is */
    EOPB0_FAILED = 2,        /* programmed before the last reset, still not the wanted tier */
    EOPB0_PROGRAM_ERROR = 3  /* the flash controller reported an error */
} eopb0_result_t;

unsigned eopb0_tier(void);
uint32_t eopb0_sram_bytes(unsigned tier);
/* Makes the wanted tier current. Returns only if no reset is needed or the
 * change was refused; after programming it resets the MCU. attempted is a
 * flag that survives the reset: set before programming, so a second boot
 * that still sees the old tier reports EOPB0_FAILED instead of retrying. */
eopb0_result_t eopb0_ensure(unsigned tier, volatile uint32_t *attempted);

#endif
