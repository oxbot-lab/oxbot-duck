#ifndef DUCK_BUS_DIRECTION_H
#define DUCK_BUS_DIRECTION_H

#include <stdbool.h>
#include <stdint.h>

#define BUS_DIR_TE (1u << 3)
#define BUS_DIR_RE (1u << 2)

/* Tests may replace this store to observe intermediate states. Production has
 * only direct volatile register accesses, with no callback or function pointer. */
#ifndef BUS_DIRECTION_WRITE
#define BUS_DIRECTION_WRITE(reg, value) (*(reg) = (value))
#endif

#if defined(__GNUC__) || defined(__clang__)
#define BUS_DIRECTION_INLINE static inline __attribute__((always_inline))
#else
#define BUS_DIRECTION_INLINE static inline
#endif

/* The selected pin(s) must already be in the UART alternate-function mode.
 * During RX they must be open drain. The caller owns waiting for TC and all
 * deadline checks; this helper never sends data or changes pull/mode settings.
 * First select open drain, then enable TX only, then optionally drive actively. */
BUS_DIRECTION_INLINE void bus_direction_set_tx(volatile uint32_t *otyper,
                                               volatile uint32_t *cr1,
                                               uint32_t pin, bool active_drive)
{
    BUS_DIRECTION_WRITE(otyper, *otyper | pin);
    BUS_DIRECTION_WRITE(cr1, (*cr1 & ~BUS_DIR_RE) | BUS_DIR_TE);
    if (active_drive) {
        BUS_DIRECTION_WRITE(otyper, *otyper & ~pin);
    }
}

/* Stop active drive before enabling reception, including timeout/error exits.
 * Open-drain selection permits a high TX output to release the signal line;
 * it is not an assertion that an externally held-low line has become high. */
BUS_DIRECTION_INLINE void bus_direction_set_rx(volatile uint32_t *otyper,
                                               volatile uint32_t *cr1,
                                               uint32_t pin)
{
    BUS_DIRECTION_WRITE(otyper, *otyper | pin);
    BUS_DIRECTION_WRITE(cr1, (*cr1 & ~BUS_DIR_TE) | BUS_DIR_RE);
}

#undef BUS_DIRECTION_INLINE

#endif
