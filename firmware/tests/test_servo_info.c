/* SERVO_INFO's servo traffic (src/devices/servo_io.c) against a scripted bus: the
 * packets sent, the reply layout, how each failure is reported, and the time
 * all 15 servos may take. board_exchange's own timing is the board's. */
#include "../src/devices/servo_io.c"

#include <assert.h>
#include <stdio.h>
#include <string.h>

typedef enum { ANSWER, SILENT, BAD_SUM, WRONG_ID, SHORT_ERROR, PARTIAL, TOO_LONG, BUS_FAULT } behaviour_t;

static behaviour_t script[JOINT_COUNT];
static unsigned calls;
static uint32_t worst_case_ms; /* each exchange may take up to its timeout */

void usb_link_poll(void) { }
uint32_t usb_link_epoch(void) { return 0u; }
bool board_torque_off(void *user) { (void)user; return true; }

static uint8_t value(uint8_t id, unsigned k) { return (uint8_t)(id * 7u + k); }

bridge_reason_t board_exchange(void *user, const uint8_t *tx, size_t tx_len, uint8_t *rx, size_t capacity,
                               size_t *rx_len, uint16_t timeout_ms, bool expect_reply)
{
    assert(user == &link && expect_reply && timeout_ms == SERVO_INFO_TIMEOUT_MS);
    assert(calls < JOINT_COUNT);
    const uint8_t id = joint_ids[calls];
    const uint8_t params[2] = {56u, 15u};
    uint8_t want[8];
    assert(tx_len == 8u && servo_packet(want, id, 2u, params, 2u) == 8u && memcmp(tx, want, 8u) == 0);
    worst_case_ms += timeout_ms;
    const behaviour_t b = script[calls++];
    *rx_len = 0u;
    uint8_t data[15];
    for (unsigned k = 0; k < 15u; ++k) { data[k] = value(id, k); }
    switch (b) {
    case ANSWER:
    case BAD_SUM:
    case WRONG_ID:
        assert(capacity >= 21u);
        *rx_len = servo_packet(rx, b == WRONG_ID ? (uint8_t)(id + 1u) : id, 0x20u, data, 15u); /* error byte set */
        if (b == BAD_SUM) { rx[20] ^= 1u; }
        return BRIDGE_DONE;
    case SHORT_ERROR: /* a status packet with an error and no data */
        *rx_len = servo_packet(rx, id, 0x20u, NULL, 0u);
        return BRIDGE_DONE;
    case PARTIAL:
        *rx_len = 7u;
        memset(rx, 0xffu, 7u);
        return BRIDGE_WHY_SERVO_REPLY;
    case TOO_LONG:
        *rx_len = capacity;
        return BRIDGE_WHY_SERVO_REPLY;
    case BUS_FAULT:
        return BRIDGE_WHY_SERVO_BUS;
    default:
        return BRIDGE_WHY_SERVO_SILENT;
    }
}

static void read_with(const behaviour_t *with, uint8_t out[SERVO_INFO_SIZE])
{
    memcpy(script, with, sizeof(script));
    calls = 0u;
    worst_case_ms = 0u;
    memset(out, 0xa5, SERVO_INFO_SIZE);
    assert(servo_read_info(out) == SERVO_INFO_SIZE);
    assert(calls == JOINT_COUNT && worst_case_ms <= 30u);
    assert(out[0] == 1u && out[1] == JOINT_COUNT);
}

static void test_every_result(void)
{
    static const behaviour_t with[JOINT_COUNT] = {
        ANSWER, SILENT, BAD_SUM, WRONG_ID, SHORT_ERROR, PARTIAL, TOO_LONG, BUS_FAULT,
        ANSWER, ANSWER, ANSWER, ANSWER, ANSWER, ANSWER, SILENT
    };
    static const uint8_t expected[JOINT_COUNT] = {0, 1, 2, 2, 2, 2, 2, 3, 0, 0, 0, 0, 0, 0, 1};
    uint8_t out[SERVO_INFO_SIZE];
    read_with(with, out);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const uint8_t *e = out + 2u + 17u * i;
        assert(e[0] == joint_ids[i] && e[1] == expected[i]);
        for (unsigned k = 0; k < 15u; ++k) { assert(e[2u + k] == (expected[i] == 0u ? value(e[0], k) : 0u)); }
    }
}

/* Unpowered servos: nothing answers, and the read still ends within 30 ms. */
static void test_nothing_answers(void)
{
    behaviour_t with[JOINT_COUNT];
    for (unsigned i = 0; i < JOINT_COUNT; ++i) { with[i] = SILENT; }
    uint8_t out[SERVO_INFO_SIZE];
    read_with(with, out);
    assert(worst_case_ms == JOINT_COUNT * SERVO_INFO_TIMEOUT_MS);
    for (unsigned i = 0; i < JOINT_COUNT; ++i) {
        const uint8_t *e = out + 2u + 17u * i;
        assert(e[0] == joint_ids[i] && e[1] == SERVO_INFO_NO_REPLY);
        for (unsigned k = 2u; k < 17u; ++k) { assert(e[k] == 0u); }
    }
}

int main(void)
{
    assert(SERVO_INFO_SIZE == 257u);
    test_every_result();
    test_nothing_answers();
    printf("servo_info: READ 56..70 per joint in order, results 0-3, zeroed registers, %u ms worst case passed\n",
           (unsigned)(JOINT_COUNT * SERVO_INFO_TIMEOUT_MS));
    return 0;
}
