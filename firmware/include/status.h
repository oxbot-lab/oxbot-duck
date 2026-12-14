#ifndef DUCK_STATUS_H
#define DUCK_STATUS_H
/* The two replies that show the walker, little-endian, layouts in docs/protocol.md:
 * STATUS, BRIDGE_STATUS_SIZE bytes: what the duck is doing now, for every host,
 * read all the time; DEBUG, BRIDGE_DEBUG_SIZE bytes: one whole control cycle and the
 * boot self-test, for the tools that log and check the walk. tools/onboard.py decodes both. */
#include "bridge.h"
#include "walker.h"
#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint32_t now_ms;
    /* The walk model's self-test (slot 0), when it was last read in and checked: */
    float selftest_error;      /* rad; negative: no walk model, a wrong shape or a non-finite output */
    uint32_t selftest_cycles;  /* CPU cycles per inference; 0 without a walk model */
    uint16_t eopb0, cpu_mhz;
    uint8_t eopb0_result;           /* eopb0_result_t of the boot check */
    /* The stored models' states in slot order (slot 0 the walk model's): 0 none in the
     * flash, 1 ready, 2 SRAM too small (EOPB0), 3 self-test failed, 4 damaged or the wrong kind for
     * the slot, 5 the flash cannot be read. */
    uint8_t model_status[BRIDGE_STATUS_MODELS];
    uint8_t calibration;           /* STATUS_CALIBRATION_*, the flags byte's bits 4 and 5 */
    uint8_t bus_user;               /* BRIDGE_BUS_*: who has the servo bus, as the endpoint that asks sees it */
} status_board_t;

/* The flags byte (STATUS byte 3, DEBUG byte 3); bits 6 and 7 are zero. */
#define STATUS_READY 0x01u               /* may start: joint calibration loaded, the walk model ready (walker_can_start) */
#define STATUS_RC_VALID 0x02u            /* the radio is there now (walker_rc_connected) */
#define STATUS_SWITCH_ON 0x04u           /* the radio is there and its CH5 is on */
#define STATUS_IMU_VALID 0x08u           /* the latest IMU sample was usable */
#define STATUS_CALIBRATION_STORED 0x10u  /* a stored calibration is in use */
#define STATUS_CALIBRATION_PROBLEM 0x20u /* the stored calibration is damaged, unknown or rejected in part */

size_t status_pack(const walker_t *walker, const status_board_t *board, uint8_t *out, size_t capacity);
size_t debug_pack(const walker_t *walker, const status_board_t *board, uint8_t *out, size_t capacity);

#endif
