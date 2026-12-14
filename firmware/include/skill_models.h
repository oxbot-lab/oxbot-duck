#ifndef DUCK_SKILL_MODELS_H
#define DUCK_SKILL_MODELS_H
/* Access to the walking and action policies stored in external flash. Each model is
 * read into the shared SRAM arena. Switch assignments belong to models (actions.h).
 * See docs/protocol.md for the MODELS and SWITCHES requests. */
#include "bridge.h"
#include "ext_flash.h"
#include "model_store.h"
#include "policy.h"
#include "status.h"
#include "walker.h"

/* At boot, before the watchdog and the walker: starts the store, then reads and checks every slot's
 * model; the walk model stays in the arena. arena NULL: this EOPB0 tier has no SRAM for it, and every
 * slot reports that. cycles_per_us: the CPU's, for MODELS's times (the io's and the walker's
 * cycles), 0 if there is no clock. */
void skill_models_boot(const ext_flash_io_t *io, uint8_t *arena, size_t arena_bytes, uint32_t cycles_per_us);
/* After walker_init and actions_boot: the walker gets the models that passed their check, actions.h
 * which network each slot holds, and the walker its models' switch channels. Everything below needs
 * this first. */
void skill_models_attach(walker_t *walker);
/* walker_io_t.prepare_model: a model is ready while the arena holds it (the walk model most of
 * the time); else it is read in, about 75 ms. */
const policy_model_t *skill_models_prepare(void *user, const policy_model_t *wanted);
/* Every main-loop turn: the arena goes back to the walk model once a skill has let go of it, and
 * the store's own background work (an upload's erase; limp, reading the walk model back). */
void skill_models_poll(void);
/* The slots' part of STATUS and DEBUG: the six models' states, the walk model's self-test. */
void skill_models_status(status_board_t *board);
/* MODELS's sub-commands, its request's first byte (docs/protocol.md). */
enum { MODELS_READ = 0, MODELS_BEGIN = 1, MODELS_WRITE = 2, MODELS_COMMIT = 3, MODELS_CLEAR = 4 };
/* MODELS and SWITCHES (docs/protocol.md), as bridge_handler_t. Uploads, clearing and saving the
 * switches are for a limp duck: host.c's needs checks that before they come here. */
bridge_reason_t skill_models_request(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                     size_t capacity, size_t *out_len);
bridge_reason_t skill_models_switches(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                      size_t capacity, size_t *out_len);
/* The store, for what else the external flash keeps: the calibration (calib.h), the actions' settings
 * (actions.h) and the board's (settings.h). */
model_store_t *skill_models_store(void);

#endif
