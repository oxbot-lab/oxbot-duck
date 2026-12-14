#include "board_power.h"
#include "board.h"
#include "board_config.h"
#include "at32_hw.h"
#include "at32f435_437_adc.h"

#define WINDOW_SAMPLES 256u
#define PROTECTION_SAMPLES 8u
#define ADC_FULL_SCALE 4095u
#define ADC_REFERENCE_MV 3300u
#define POWER_UNAVAILABLE UINT16_MAX

static volatile bool sampling;
static volatile uint16_t samples[WINDOW_SAMPLES];
static volatile uint32_t head, last_sample_ms;
static volatile unsigned valid_samples;

typedef struct { uint16_t latest, minimum; } power_range_t;
static bool bus_failed, fault_recorded;
static uint32_t fault_at;
static power_range_t fault_range;

void board_power_init(void)
{
    at32_clock_on(BOARD_VBAT_GPIO_CLOCK);
    at32_pins_mode(BOARD_VBAT_GPIO, GPIO_MODE_ANALOG, GPIO_PULL_NONE, BOARD_VBAT_PIN);
    at32_clock_on(CRM_ADC1_PERIPH_CLOCK);
    ADCCOM->cctrl_bit.adcdiv = ADC_HCLK_DIV_16;
    ADC1->spt2 = (uint32_t)ADC_SAMPLETIME_247_5 << (3u * BOARD_VBAT_ADC_CHANNEL);
    ADC1->osq3 = BOARD_VBAT_ADC_CHANNEL; /* One ordinary conversion, right-aligned 12-bit. */
    ADC1->ctrl2_bit.adcen = 1;
    const uint32_t start = board_millis();
    while (board_millis() == start) { }
    ADC1->ctrl2_bit.adcalinit = 1;
    while (ADC1->ctrl2_bit.adcalinit) {
        if (board_millis() - start > 10u) { return; }
    }
    ADC1->ctrl2_bit.adcal = 1;
    while (ADC1->ctrl2_bit.adcal) {
        if (board_millis() - start > 10u) { return; }
    }
    sampling = true;
}

/* SysTick starts the next conversion and collects the previous one, even during a UART timeout. */
void board_power_tick(uint32_t now)
{
    if (!sampling) { return; }
    if (ADC1->sts & ADC_OCCE_FLAG) {
        samples[head & (WINDOW_SAMPLES - 1u)] = (uint16_t)ADC1->odt;
        ++head;
        if (valid_samples < WINDOW_SAMPLES) { ++valid_samples; }
        last_sample_ms = now;
    }
    ADC1->ctrl2_bit.ocswtrg = 1;
}

static power_range_t read_range(void)
{
    for (unsigned attempt = 0u; attempt < 2u; ++attempt) {
        const uint32_t end = head;
        const unsigned count = valid_samples;
        const uint32_t sampled_at = last_sample_ms;
        if (!count || board_millis() - sampled_at > 20u) { break; }
        uint16_t latest = samples[(end - 1u) & (WINDOW_SAMPLES - 1u)];
        power_range_t range = {latest, latest};
        for (unsigned i = 2u; i <= count; ++i) {
            const uint16_t value = samples[(end - i) & (WINDOW_SAMPLES - 1u)];
            if (value < range.minimum) { range.minimum = value; }
        }
        if (head == end) { return range; }
    }
    return (power_range_t){POWER_UNAVAILABLE, POWER_UNAVAILABLE};
}

void board_power_observe_bus(bool failed, uint32_t now)
{
    if (failed && !bus_failed) {
        fault_at = now;
        fault_range = read_range();
        fault_recorded = true;
    }
    bus_failed = failed;
}

static uint16_t to_mv(uint16_t adc)
{
    if (adc == POWER_UNAVAILABLE) { return POWER_UNAVAILABLE; }
    /* Betaflight's divider 10, multiplier 1. VREF is nominal until checked against a meter. */
    return (uint16_t)(((uint32_t)adc * ADC_REFERENCE_MV * BOARD_VBAT_SCALE + ADC_FULL_SCALE * 5u) /
                      (ADC_FULL_SCALE * 10u));
}

bool board_power_voltage_mv(uint16_t *out)
{
    if (valid_samples < PROTECTION_SAMPLES) { return false; }
    const uint32_t end = head;
    const uint32_t sampled_at = last_sample_ms;
    if (board_millis() - sampled_at > 20u) { return false; }
    uint32_t sum = 0;
    for (unsigned i = 1; i <= PROTECTION_SAMPLES; ++i) {
        sum += samples[(end - i) & (WINDOW_SAMPLES - 1u)];
    }
    *out = to_mv((uint16_t)((sum + PROTECTION_SAMPLES / 2u) / PROTECTION_SAMPLES));
    return true;
}

void board_power_fault(board_power_fault_t *out)
{
    if (!fault_recorded) {
        *out = (board_power_fault_t){UINT32_MAX, POWER_UNAVAILABLE, POWER_UNAVAILABLE};
        return;
    }
    *out = (board_power_fault_t){fault_at, to_mv(fault_range.latest), to_mv(fault_range.minimum)};
}
