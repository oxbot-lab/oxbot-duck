#ifndef DUCK_SETTINGS_H
#define DUCK_SETTINGS_H
/* The board's settings: what the GPS connector is for, and the automatic sounds.
 * They are one record in the external flash's settings log (model_store.h), and every save writes the
 * whole record; docs/protocol.md section 6.9 has its bytes. Only this module knows them: the others get
 * and save fields, and judge what the values mean themselves (aux_port.c, sound.c). No hardware access:
 * the flash comes in as the model store. */
#include "bridge.h"
#include "model_store.h"

/* Where a setting in use came from, as SWITCHES, SOUND 04 and AUX_PORT report it: nothing
 * saved, the saved one, a saved one that makes no sense, or a flash that could not be read (the default
 * is in use for the last two). */
enum {
    SETTINGS_FROM_DEFAULT = 0, SETTINGS_FROM_SAVED = 1, SETTINGS_FROM_DAMAGED = 2, SETTINGS_FROM_NO_FLASH = 3
};

/* settings_t.sound: the automatic sounds (SOUND 01). Never saved, or 1 and 2 (unused), is off at volume
 * SETTINGS_SOUND_VOLUME; the warnings and link notices play either way. */
enum {
    SETTINGS_SOUND_NONE = 0, /* never saved */
    SETTINGS_SOUND_OFF = 3,
    SETTINGS_SOUND_ON = 4
};
#define SETTINGS_SOUND_VOLUME 20u /* until one is saved */
/* settings_t.links: saved, and SOUND 03's mask in bits 0 to 2. */
#define SETTINGS_LINKS_SAVED 0x80u

typedef struct {
    uint8_t aux_role;  /* aux_port_role_t; 0: never chosen */
    uint32_t aux_baud; /* a computer's; 0 otherwise */
    uint8_t sound;     /* SETTINGS_SOUND_* */
    uint8_t volume;    /* 0 to 30 */
    uint8_t links;     /* SETTINGS_LINKS_SAVED and the mask */
} settings_t;

/* At boot, after skill_models_boot (the store) and before the watchdog: loads the record; a full settings
 * sector is erased here, up to 0.4 s. Everything below needs this first. */
void settings_boot(model_store_t *store);
/* The settings as loaded at boot or last saved, all 0 when there were none (or the record is of another
 * version); returns how the record loaded at boot: SETTINGS_FROM_DEFAULT (none), SAVED or NO_FLASH. */
uint8_t settings_get(settings_t *settings);
/* Saves them all (the requests that save are for a limp duck, host.c's needs): DONE, or why nothing was
 * saved (FLASH_BUSY, FLASH), what settings_get gives then unchanged. */
bridge_reason_t settings_save(const settings_t *settings);

#endif
