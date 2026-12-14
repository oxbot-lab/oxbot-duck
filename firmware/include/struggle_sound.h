#ifndef DUCK_STRUGGLE_SOUND_H
#define DUCK_STRUGGLE_SOUND_H
#include <stdbool.h>
#include <stdint.h>

/* Audio-only inference, not a foot contact measurement. Call with fresh walking
 * samples and neutral sticks. Reset when another skill or a drive command takes over. */
typedef struct {
    uint32_t last_ms, start_ms, samples;
    int32_t lo[10], hi[10];
    double tracking_error, gyro_energy;
    unsigned active_windows, calm_windows;
    bool latched;
} struggle_sound_t;

static inline bool struggle_sample(struggle_sound_t *s, uint32_t ms, const int32_t *pos,
                                   const uint16_t *goal, const float *gyro)
{
    if (ms - s->last_ms > 160u) {
        s->samples = s->active_windows = s->calm_windows = 0;
    }
    s->last_ms = ms;
    if (s->samples == 0) {
        s->start_ms = ms;
        s->tracking_error = s->gyro_energy = 0;
    }
    for (unsigned j = 0; j < 10; ++j) {
        if (!s->samples || pos[j] < s->lo[j]) { s->lo[j] = pos[j]; }
        if (!s->samples || pos[j] > s->hi[j]) { s->hi[j] = pos[j]; }
        double error = (double)goal[j] - pos[j];
        s->tracking_error += error < 0 ? -error : error;
    }
    for (unsigned k = 0; k < 3; ++k) { s->gyro_energy += gyro[k] * gyro[k]; }
    ++s->samples;
    if (ms - s->start_ms < 500u) { return false; }

    double excursion[2] = {0, 0};
    for (unsigned j = 0; j < 10; ++j) { excursion[j / 5] += (double)s->hi[j] - s->lo[j]; }
    bool active = s->samples >= 6 && excursion[0] > 5 * 150 && excursion[1] > 5 * 150 &&
                  s->tracking_error > s->samples * 10 * 75 && s->gyro_energy > s->samples * 0.25;
    s->samples = 0;
    if (active) {
        s->calm_windows = 0;
        if (s->active_windows < 2) { ++s->active_windows; }
        if (!s->latched && s->active_windows == 2) { s->latched = true; return true; }
    } else {
        s->active_windows = 0;
        if (s->calm_windows < 3) { ++s->calm_windows; }
        if (s->calm_windows == 3) { s->latched = false; }
    }
    return false;
}
#endif
