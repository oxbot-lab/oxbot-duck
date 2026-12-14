#ifndef DUCK_BOARD_POWER_H
#define DUCK_BOARD_POWER_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

void board_power_init(void);
void board_power_tick(uint32_t now);
bool board_power_voltage_mv(uint16_t *out);
void board_power_observe_bus(bool failed, uint32_t now);
/* The battery when the walker's servo I/O last failed (BUS_DIAGNOSTICS's last 8 bytes): the
 * time after boot, the voltage then, and the lowest in the 256 ms before. All 0xFF..: none this
 * boot; a voltage 0xFFFF: no reading then. */
typedef struct { uint32_t at_ms; uint16_t mv, low_mv; } board_power_fault_t;
void board_power_fault(board_power_fault_t *out);
#endif
