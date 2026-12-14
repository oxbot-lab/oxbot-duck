#ifndef DUCK_ACTIONS_H
#define DUCK_ACTIONS_H
/* Each action's own settings: its switch channel and what it sounds like at the
 * moments of its run: up to three calls of the factory bank each, by track. The board keeps them apart from the model files, bound to the model
 * and not to the slot: by the network's fingerprint, the model file's ONNX sha256 prefix. A model
 * installed in another slot, or again, takes its settings with it; a slot given another model starts
 * without any. Nothing has settings until they are saved (SWITCHES, SOUND 05): no switch, no sounds.
 *
 * The table lives in a log of its own in the external flash (model_store.h), one record holding it
 * all; it keeps ACTIONS_MAX models, the installed ones before any other. The walk model (slot 0) has
 * none: its switch is CH5, its sounds are sound.c's own. No hardware access. */
#include "bridge.h"
#include "model_store.h"
#include "walker.h"

/* The moments of an action that may sound. The numbers are SOUND's and the log's: they never change. */
typedef enum {
    MOTION_CUE_START = 0,        /* the action begins (a fall action: after the home pose) */
    MOTION_CUE_MOUTH_CLOSED = 1, /* its mouth_steps cycles are over: actions that open the mouth */
    MOTION_CUE_DONE = 2,         /* it hands back to walking */
    MOTION_CUE_HOLD_ON = 3,      /* WALKER_COMMAND_HOLD: the command goes to 1 (the first cycle too) */
    MOTION_CUE_HOLD_OFF = 4      /* WALKER_COMMAND_HOLD: the command goes back to 0 */
} motion_cue_moment_t;
#define MOTION_CUE_MOMENTS 5u
#define MOTION_CUE_TRACKS 3u /* calls a moment may take turns with */
/* slot by slot, moment by moment, a moment's tracks: the calls first, 0 after them */
#define MOTION_CUES_BYTES (WALKER_SLOTS * MOTION_CUE_MOMENTS * MOTION_CUE_TRACKS)
_Static_assert(1u + MOTION_CUES_BYTES == BRIDGE_SOUND_CUES_SIZE, "SOUND 04: where from, then the table");
#define ACTIONS_MAX 20u /* models the board keeps settings for */

/* At boot, before the watchdog: the saved table, if any. A log sector more than half used is
 * compacted here, up to 0.4 s. store NULL: nothing saved, and nothing can be. */
void actions_boot(model_store_t *store);
/* The models in the slots now, by fingerprint (0: none; the walk slot's is ignored): after boot and
 * whenever a slot's model changes. */
void actions_set_models(const uint32_t model[WALKER_SLOTS]);
/* Where the table in use came from (SETTINGS_FROM_*, settings.h). */
uint8_t actions_source(void);
/* Counts every change of the slots' sounds (a save, other models): whoever keeps track of what a
 * moment played starts again when it moves. */
uint32_t actions_changes(void);

/* Each slot's switch channel index (WALKER_NO_CHANNEL without): its model's, unless a lower slot
 * has that channel already (or the same model): that one keeps it. Always walker_channels_ok. */
void actions_channels(uint8_t channel[WALKER_SLOTS]);
/* Channels by slot as SWITCHES gives them (CH numbers, 0 none) that may be saved: walker_channels_ok,
 * and 0 for every slot without a model. */
bool actions_channels_ok(const uint8_t ch[WALKER_SLOTS]);
/* Saves them for the slots' models: DONE, or why nothing changed (VALUE, or what the flash did).
 * Whether the duck is limp is the caller's to check. */
bridge_reason_t actions_save_channels(const uint8_t ch[WALKER_SLOTS]);

/* The calls a slot's moment takes turns with (factory_audio_ids.h's track numbers), its model's, into
 * track: how many. 0 for none, the walk slot, an empty slot, a slot or moment past the table. */
unsigned actions_cue(unsigned slot, unsigned moment, uint8_t track[MOTION_CUE_TRACKS]);
/* SOUND 04 and 05's reply: where the table came from, then each slot's model's cues (0 when empty). */
void actions_cues_reply(uint8_t out[BRIDGE_SOUND_CUES_SIZE]);
/* A cue table by slot that may be saved: each moment's tracks are calls (sound_call_bits), none twice,
 * the 0s after them; all 0 for the walk slot and for every slot without a model. */
bool actions_cues_ok(const uint8_t table[MOTION_CUES_BYTES]);
/* Saves it for the slots' models: DONE, or why nothing changed. A full log sector is erased first,
 * up to 0.4 s. Whether the duck is limp is the caller's to check. */
bridge_reason_t actions_save_cues(const uint8_t table[MOTION_CUES_BYTES]);

#endif
