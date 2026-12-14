#include "audio.h"

size_t audio_frame(uint8_t command, uint16_t parameter, uint8_t flags, uint8_t out[AUDIO_FRAME_MAX])
{
    size_t n = 0u;
    out[n++] = 0x7eu;
    out[n++] = 0xffu;
    out[n++] = 0x06u;
    out[n++] = command;
    out[n++] = (flags & AUDIO_FLAG_ACK) ? 1u : 0u;
    out[n++] = (uint8_t)(parameter >> 8);
    out[n++] = (uint8_t)parameter;
    if (!(flags & AUDIO_FLAG_NO_CHECK)) {
        uint16_t sum = 0u;
        for (size_t i = 1u; i < 7u; ++i) { sum = (uint16_t)(sum + out[i]); }
        const uint16_t check = (uint16_t)(0u - sum);
        out[n++] = (uint8_t)(check >> 8);
        out[n++] = (uint8_t)check;
    }
    out[n++] = 0xefu;
    return n;
}
