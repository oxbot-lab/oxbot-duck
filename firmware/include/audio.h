#ifndef DUCK_AUDIO_H
#define DUCK_AUDIO_H
/* Commands for the serial MP3 board (YX9100, the DFPlayer command set):
 * 7E FF 06 command ack param_hi param_lo [check_hi check_lo] EF, where the
 * check is minus the sum of the six bytes from FF to param_lo. */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define AUDIO_FRAME_MAX 10u
#define AUDIO_REQUEST_SIZE 4u /* SOUND request: command, parameter (u16 LE), flags */
#define AUDIO_FLAG_R7 0x01u       /* send on R7: TX and RX swapped, for a crossed cable */
#define AUDIO_FLAG_NO_CHECK 0x02u /* 8-byte frame without the check (YX5300 style) */
#define AUDIO_FLAG_ACK 0x04u      /* the board acknowledges with command 0x41 */
#define AUDIO_FLAGS (AUDIO_FLAG_R7 | AUDIO_FLAG_NO_CHECK | AUDIO_FLAG_ACK)

size_t audio_frame(uint8_t command, uint16_t parameter, uint8_t flags, uint8_t out[AUDIO_FRAME_MAX]);

#endif
