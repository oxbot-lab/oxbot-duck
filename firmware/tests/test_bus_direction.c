#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

static void record_write(volatile uint32_t *reg, uint32_t value);
#define BUS_DIRECTION_WRITE(reg, value) record_write((reg), (value))
#include "bus_direction.h"

#define PIN (1u << 6)
#define UE (1u << 13)
#define RXNEIE (1u << 5)

typedef struct {
    volatile uint32_t *reg;
    uint32_t value;
    uint32_t otyper_after;
    uint32_t cr1_after;
} write_t;

typedef struct {
    volatile uint32_t otyper;
    volatile uint32_t cr1;
    uint32_t unrelated_otyper;
    uint32_t unrelated_cr1;
    write_t writes[16];
    size_t count;
} fixture_t;

static fixture_t *active;

static void assert_transient_invariants(void)
{
    fixture_t *f = active;
    assert((f->otyper & ~PIN) == f->unrelated_otyper);
    assert((f->cr1 & ~(BUS_DIR_TE | BUS_DIR_RE)) == f->unrelated_cr1);
    if ((f->cr1 & BUS_DIR_RE) != 0u) {
        assert((f->otyper & PIN) != 0u); /* Never enable RX while push-pull. */
    }
    if ((f->otyper & PIN) == 0u) {
        assert((f->cr1 & BUS_DIR_TE) != 0u);
        assert((f->cr1 & BUS_DIR_RE) == 0u);
    }
    assert((f->cr1 & (BUS_DIR_TE | BUS_DIR_RE)) != (BUS_DIR_TE | BUS_DIR_RE));
}

static void record_write(volatile uint32_t *reg, uint32_t value)
{
    fixture_t *f = active;
    assert(reg == &f->otyper || reg == &f->cr1);
    assert(f->count < sizeof(f->writes) / sizeof(f->writes[0]));
    *reg = value;
    f->writes[f->count++] = (write_t){reg, value, f->otyper, f->cr1};
    assert_transient_invariants();
}

static void init(fixture_t *f, bool transmitting, bool active_drive)
{
    *f = (fixture_t){0};
    f->unrelated_otyper = 0xa50bu & ~PIN;
    f->unrelated_cr1 = UE | RXNEIE;
    f->otyper = f->unrelated_otyper | (active_drive ? 0u : PIN);
    f->cr1 = f->unrelated_cr1 | (transmitting ? BUS_DIR_TE : BUS_DIR_RE);
    active = f;
    assert_transient_invariants();
}

static void test_receive_to_active_transmit(void)
{
    fixture_t f;
    init(&f, false, false);
    const uint32_t before_cr1 = f.cr1;
    bus_direction_set_tx(&f.otyper, &f.cr1, PIN, true);
    assert(f.count == 3u);
    assert(f.writes[0].reg == &f.otyper && (f.writes[0].value & PIN) != 0u);
    assert(f.writes[0].cr1_after == before_cr1);
    assert(f.writes[1].reg == &f.cr1);
    assert((f.writes[1].cr1_after & (BUS_DIR_TE | BUS_DIR_RE)) == BUS_DIR_TE);
    assert((f.writes[1].otyper_after & PIN) != 0u);
    assert(f.writes[2].reg == &f.otyper && (f.writes[2].value & PIN) == 0u);
    assert((f.cr1 & (BUS_DIR_TE | BUS_DIR_RE)) == BUS_DIR_TE);
}

static void test_active_transmit_to_receive(void)
{
    fixture_t f;
    init(&f, true, true);
    const uint32_t before_cr1 = f.cr1;
    bus_direction_set_rx(&f.otyper, &f.cr1, PIN);
    assert(f.count == 2u);
    assert(f.writes[0].reg == &f.otyper && (f.writes[0].value & PIN) != 0u);
    assert(f.writes[0].cr1_after == before_cr1); /* Release precedes direction change. */
    assert(f.writes[1].reg == &f.cr1);
    assert((f.cr1 & (BUS_DIR_TE | BUS_DIR_RE)) == BUS_DIR_RE);
    assert((f.otyper & PIN) != 0u);
    const uint32_t rx_cr1 = f.cr1, rx_otyper = f.otyper;
    bus_direction_set_rx(&f.otyper, &f.cr1, PIN);
    assert(f.count == 4u && f.cr1 == rx_cr1 && f.otyper == rx_otyper);
}

static void test_open_drain_transmit(void)
{
    fixture_t f;
    init(&f, false, false);
    bus_direction_set_tx(&f.otyper, &f.cr1, PIN, false);
    assert(f.count == 2u);
    assert(f.writes[0].reg == &f.otyper && f.writes[1].reg == &f.cr1);
    bus_direction_set_rx(&f.otyper, &f.cr1, PIN);
    for (size_t i = 0u; i < f.count; ++i) {
        assert((f.writes[i].otyper_after & PIN) != 0u);
    }
    assert((f.cr1 & (BUS_DIR_TE | BUS_DIR_RE)) == BUS_DIR_RE);
}

static void test_repeated_tx_and_policy_change(void)
{
    fixture_t f;
    init(&f, true, true);
    const uint32_t tx_cr1 = f.cr1, tx_otyper = f.otyper;
    bus_direction_set_tx(&f.otyper, &f.cr1, PIN, true);
    assert(f.count == 3u && f.cr1 == tx_cr1 && f.otyper == tx_otyper);
    assert((f.writes[0].otyper_after & PIN) != 0u);
    assert((f.writes[1].otyper_after & PIN) != 0u);
    assert((f.writes[2].otyper_after & PIN) == 0u);
    f.count = 0u;
    bus_direction_set_tx(&f.otyper, &f.cr1, PIN, false);
    assert(f.count == 2u && f.cr1 == tx_cr1);
    for (size_t i = 0u; i < f.count; ++i) {
        assert((f.writes[i].otyper_after & PIN) != 0u);
    }
    bus_direction_set_rx(&f.otyper, &f.cr1, PIN);
    assert((f.cr1 & (BUS_DIR_TE | BUS_DIR_RE)) == BUS_DIR_RE);
}

int main(void)
{
    _Static_assert(BUS_DIR_TE == 8u, "TE must use CR1 bit 3");
    _Static_assert(BUS_DIR_RE == 4u, "RE must use CR1 bit 2");
    test_receive_to_active_transmit();
    test_active_transmit_to_receive();
    test_open_drain_transmit();
    test_repeated_tx_and_policy_change();
    puts("bus_direction: register order, transient invariants and bit preservation passed");
    return 0;
}
