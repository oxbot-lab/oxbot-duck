#include "aux_port.h"
#include "settings.h"

#include <string.h>

const uint32_t aux_port_bauds[AUX_PORT_BAUDS] = {115200u, 230400u, 460800u, 921600u, 1000000u, 1500000u};

/* in_use：开机以来用的，以及当时它是从哪来的。saved：设置里现在存的，也就是下次开机
 * 要用的。 */
static aux_port_t in_use = {AUX_PORT_DEFAULT_ROLE, 0u}, saved = {AUX_PORT_DEFAULT_ROLE, 0u};
static uint8_t source; /* SETTINGS_FROM_* */

bool aux_port_baud_ok(uint32_t baud)
{
    for (unsigned i = 0u; i < AUX_PORT_BAUDS; ++i) {
        if (aux_port_bauds[i] == baud) { return true; }
    }
    return false;
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}
static void put32(uint8_t *p, uint32_t v)
{
    for (unsigned i = 0u; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); }
}

/* 用途和它要的波特率对得上：电脑的要在列表里，别的用途没有波特率。 */
static bool makes_sense(uint8_t role, uint32_t baud)
{
    if (role == AUX_PORT_COMPUTER) { return aux_port_baud_ok(baud); }
    return (role == AUX_PORT_UNUSED || role == AUX_PORT_AUDIO) && baud == 0u;
}

aux_port_t aux_port_boot(void)
{
    settings_t s;
    const uint8_t loaded = settings_get(&s);
    const aux_port_t kept = {s.aux_role, s.aux_baud};
    const aux_port_t fallback = {AUX_PORT_DEFAULT_ROLE, 0u};
    source = loaded == SETTINGS_FROM_NO_FLASH       ? SETTINGS_FROM_NO_FLASH
             : s.aux_role == 0u                     ? SETTINGS_FROM_DEFAULT
             : makes_sense(kept.role, kept.baud)    ? SETTINGS_FROM_SAVED
                                                    : SETTINGS_FROM_DAMAGED;
    in_use = saved = source == SETTINGS_FROM_SAVED ? kept : fallback;
    return in_use;
}

#define AUX_PORT_HEAD 13u
_Static_assert(AUX_PORT_HEAD + 4u * AUX_PORT_BAUDS == BRIDGE_AUX_PORT_SIZE, "AUX_PORT reply size mismatch");

bridge_reason_t aux_port_request(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                 size_t capacity, size_t *out_len)
{
    (void)user;
    *out_len = 0u;
    if (capacity < BRIDGE_AUX_PORT_SIZE) { return BRIDGE_WHY_INTERNAL; }
    if (len == AUX_PORT_SAVE_SIZE) {
        const aux_port_t wanted = {request[0], get32(request + 1)};
        if (!makes_sense(wanted.role, wanted.baud)) { return BRIDGE_WHY_VALUE; }
        settings_t s;
        (void)settings_get(&s);
        s.aux_role = wanted.role;
        s.aux_baud = wanted.baud;
        const bridge_reason_t why = settings_save(&s);
        if (why != BRIDGE_DONE) { return why; } /* 什么都没存 */
        saved = wanted;
    } else if (len != 0u) {
        return BRIDGE_WHY_MALFORMED;
    }
    out[0] = BRIDGE_AUX_PORT_VERSION;
    out[1] = in_use.role;
    out[2] = saved.role;
    out[3] = source;
    put32(out + 4, in_use.baud);
    put32(out + 8, saved.baud);
    out[12] = AUX_PORT_BAUDS;
    for (unsigned i = 0u; i < AUX_PORT_BAUDS; ++i) { put32(out + AUX_PORT_HEAD + 4u * i, aux_port_bauds[i]); }
    *out_len = BRIDGE_AUX_PORT_SIZE;
    return BRIDGE_DONE;
}
