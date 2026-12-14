#ifndef DUCK_AUX_PORT_H
#define DUCK_AUX_PORT_H
/* What the GPS connector's UART7 is for: nothing, the audio board, or a computer that
 * speaks the host protocol (docs/protocol.md) at a baud rate from a short list. One firmware
 * serves all three: the choice is a setting in the external flash (settings.h), read once at boot,
 * so a change takes effect at the next start. No hardware access: main.c starts the driver the
 * setting names. */
#include "bridge.h"
#include <stdbool.h>
#include <stdint.h>

/* As AUX_PORT sends them and as the settings keep them; 0 there means never chosen. */
typedef enum { AUX_PORT_UNUSED = 1, AUX_PORT_AUDIO = 2, AUX_PORT_COMPUTER = 3 } aux_port_role_t;
#define AUX_PORT_DEFAULT_ROLE AUX_PORT_AUDIO /* a duck as sold carries the audio board */

typedef struct {
    uint8_t role;  /* aux_port_role_t */
    uint32_t baud; /* a computer's; 0 otherwise */
} aux_port_t;

/* The baud rates a computer may use: 115200 to the 1.5 Mbaud the Radxa has had . */
#define AUX_PORT_BAUDS 6u
extern const uint32_t aux_port_bauds[AUX_PORT_BAUDS];
bool aux_port_baud_ok(uint32_t baud);

/* At boot, once the settings are loaded (settings_boot): what the connector is for until the next
 * start. Nothing saved, or something that makes no sense, is the default; AUX_PORT says which
 * (SETTINGS_FROM_*). */
aux_port_t aux_port_boot(void);
/* AUX_PORT (docs/protocol.md), as bridge_handler_t: an empty request reads, AUX_PORT_SAVE_SIZE bytes
 * (role, baud) save, only while limp (host.c's needs checks that). */
#define AUX_PORT_SAVE_SIZE 5u
bridge_reason_t aux_port_request(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                 size_t capacity, size_t *out_len);

#endif
