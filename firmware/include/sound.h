#ifndef DUCK_SOUND_H
#define DUCK_SOUND_H
/* Dispatch motion cues, fault alerts and connection sounds to the serial audio board.
 * It watches the walker and never drives it. Its settings are settings.h's sound, volume and links. No
 * hardware access: the board comes in as a sound_io_t. */
#include "bridge.h"
#include "walker.h"

/* SOUND's sub-commands, its request's first byte (docs/protocol.md); a request of AUDIO_REQUEST_SIZE goes
 * to the audio board as it is. */
enum { SOUND_SETTINGS_READ = 0, SOUND_SETTINGS_SAVE = 1, SOUND_LINKS_READ = 2, SOUND_LINKS_SAVE = 3,
       SOUND_CUES_READ = 4, SOUND_CUES_SAVE = 5 };

typedef struct {
    uint32_t (*millis)(void);
    /* Optional: USB CDC host has opened the serial port (the USB link notice). */
    bool (*usb_open)(void);
    /* NULL when the GPS connector has no audio board: then nothing is ever sent. A frame to it, and what
     * it sent (board.h). */
    bool (*audio_send)(const uint8_t *bytes, size_t len, bool swap);
    size_t (*audio_take)(uint8_t *out, size_t capacity);
} sound_io_t;

/* After settings_boot and before the first sound_poll; the walker is only read, from the first
 * sound_poll on. */
void sound_init(const sound_io_t *io, const walker_t *walker);
/* Every main-loop turn, after walker_service: what the walker did since the last turn, without waiting
 * on the audio board. */
void sound_poll(void);
/* The phone's endpoint sent a reply: the Bluetooth link counts as up for a while (the Bluetooth chip
 * says nothing about connections). */
void sound_phone_replied(void);
/* BOOTLOADER was accepted: no more link notices until the restart. */
void sound_dfu_pending(void);
/* SOUND (docs/protocol.md), as bridge_handler_t, only with an audio board (host_io_t.audio_board).
 * Saving is for a limp duck: host.c's needs checks that before it comes here. */
bridge_reason_t sound_request(void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                              size_t *out_len);

#endif
