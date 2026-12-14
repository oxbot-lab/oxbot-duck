#ifndef DUCK_BRIDGE_H
#define DUCK_BRIDGE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Frame header 'O' 'X' ('X' 'G' before 2026-11-22) */
#define BRIDGE_MAGIC0 0x4fu /* 'O' */
#define BRIDGE_MAGIC1 0x58u /* 'X' */
#define BRIDGE_PROTOCOL_VERSION 1u
#define BRIDGE_MAX_PAYLOAD 512u
#define BRIDGE_MAX_FRAME (BRIDGE_MAX_PAYLOAD + 10u)
#define BRIDGE_MAX_SERVO_REPLY (BRIDGE_MAX_PAYLOAD - 1u)
#define BRIDGE_ARM_LEASE_MS 2000u
#define BRIDGE_FRAME_IDLE_TIMEOUT_MS 250u
/* INFO (docs/protocol.md INFO): who the board is and what it can do, all of it
 * the same for this whole boot and on every endpoint. A head of BRIDGE_INFO_HEAD_SIZE bytes, then the
 * command table: one byte for each command number from 0, the command's version (BRIDGE_*_VERSION),
 * or 0 when this board does not have the command. The reply says where the table starts and how
 * many bytes it has, so both can grow. Byte 3 is this boot's reset flags (BRIDGE_RESET_*). */
#define BRIDGE_INFO_HEAD_SIZE 40u
#define BRIDGE_INFO_SERIAL_SIZE 12u /* the chip's unique ID; as hex, the USB serial number */
#define BRIDGE_INFO_BOARD_SIZE 16u  /* the board's name (TARGET), ASCII, zero-padded and ended */
/* A command's version is what INFO's table holds for it, and the first byte of its reply where the
 * reply has a version byte. Firmware 1.0.0 uses version 1. Hosts must check the command table and reply lengths. */
#define BRIDGE_INFO_VERSION 1u
#define BRIDGE_EXCHANGE_VERSION 1u
#define BRIDGE_ARM_VERSION 1u
#define BRIDGE_KEEPALIVE_VERSION 1u
#define BRIDGE_DISARM_VERSION 1u
#define BRIDGE_IMU_VERSION 1u
#define BRIDGE_RC_VERSION 1u
#define BRIDGE_BOOTLOADER_VERSION 1u
#define BRIDGE_MODELS_VERSION 1u
#define BRIDGE_SWITCHES_VERSION 1u
#define BRIDGE_CALIBRATE_VERSION 1u
#define BRIDGE_RX_BIND_VERSION 1u
#define BRIDGE_SOUND_VERSION 1u
#define BRIDGE_DRIVE_VERSION 1u
#define BRIDGE_AUX_PORT_VERSION 1u
/* BUS_DIAGNOSTICS, STATUS, DEBUG, SERVO_INFO, BUILD_INFO and BUS_TRACE have theirs below. */
/* BUS_DIAGNOSTICS: the servo bus's hardware, and the battery at the latest servo I/O failure. */
#define BRIDGE_BUS_DIAGNOSTICS_VERSION 1u
#define BRIDGE_BUS_DIAGNOSTICS_SIZE 79u
/* INFO byte 3: CRM_CTRLSTS bits 24..31 as read at boot (AT32F435, the same as STM32F4 RCC_CSR);
 * the board clears them then, so they are this boot's reset only. */
#define BRIDGE_RESET_PIN 0x04u       /* NRST; also set with most internal resets */
#define BRIDGE_RESET_POWER 0x08u     /* power-on or low voltage */
#define BRIDGE_RESET_SOFTWARE 0x10u  /* the firmware's own reset: DFU, EOPB0, after flashing */
#define BRIDGE_RESET_WATCHDOG 0x20u  /* the ~0.5 s WDT: a hung loop */
#define BRIDGE_RESET_WINDOW_WATCHDOG 0x40u
#define BRIDGE_RESET_LOW_POWER 0x80u
#define BRIDGE_IMU_SIZE 40u
#define BRIDGE_RC_SIZE 64u
/* STATUS: what the duck is doing now, small enough to read all the time; DRIVE
 * answers with it too. Byte 4 says who has the servo bus, byte 5 the acting slot, bytes 6..13 the
 * fifteen slots' model states (half a byte each), bytes 100..101 the battery's voltage. */
#define BRIDGE_STATUS_VERSION 1u
#define BRIDGE_STATUS_SIZE 102u
/* The stored models' states in slot order, slot 0 the walk model's. */
#define BRIDGE_STATUS_MODELS 15u
/* STATUS byte 4: who has the servo bus, as the asking endpoint sees it. The walker has it
 * from the stand-up to the stop, driven by the radio or by an endpoint's DRIVE; else an endpoint may
 * hold the torque lease (ARM). Never two at once. */
enum {
    BRIDGE_BUS_FREE = 0,         /* limp: nobody */
    BRIDGE_BUS_REMOTE = 1,       /* the walker, driven by the radio */
    BRIDGE_BUS_THIS_DRIVES = 2,  /* the walker, driven by this endpoint's DRIVE */
    BRIDGE_BUS_OTHER_DRIVES = 3, /* the walker, driven by another endpoint's DRIVE */
    BRIDGE_BUS_THIS_LEASE = 4,   /* this endpoint holds the torque lease */
    BRIDGE_BUS_OTHER_LEASE = 5   /* another endpoint holds it */
};
/* DEBUG: one whole control cycle for the tools that log and check the walk: the
 * network's inputs and outputs, goals, raw sensors, timings, counters, and the boot self-test.
 * Its layout follows the walking network (55 observations, 14 actions) and may change with it. */
#define BRIDGE_DEBUG_VERSION 1u
#define BRIDGE_DEBUG_SIZE 480u
#define BRIDGE_MODELS_SIZE 130u
#define BRIDGE_SWITCHES_SIZE 19u
#define BRIDGE_DRIVE_REQUEST_SIZE 5u /* flags, action, forward, left, turn (docs/protocol.md DRIVE); the reply is a STATUS */
#define BRIDGE_AUX_PORT_SIZE 37u /* 13, then six baud rates (docs/protocol.md AUX_PORT) */
#define BRIDGE_SERVO_INFO_VERSION 1u
#define BRIDGE_SERVO_INFO_ADDRESS 56u
#define BRIDGE_SERVO_INFO_REGISTERS 15u
#define BRIDGE_SERVO_INFO_ENTRY_SIZE (2u + BRIDGE_SERVO_INFO_REGISTERS)
#define BRIDGE_SERVO_INFO_MAX_SERVOS 15u
#define BRIDGE_SERVO_INFO_MAX_SIZE (2u + BRIDGE_SERVO_INFO_ENTRY_SIZE * BRIDGE_SERVO_INFO_MAX_SERVOS)
#define BRIDGE_CALIBRATE_MAX_SIZE 281u /* the head and the capture report (docs/protocol.md) */
/* SOUND 04 and 05's reply: where the motion cues came from, then 5 moments for each of the
 * 15 slots. The longest SOUND reply; the audio board's bytes are 32 at most. */
#define BRIDGE_SOUND_CUES_SIZE 226u
#define BRIDGE_SOUND_MAX_SIZE BRIDGE_SOUND_CUES_SIZE
#define BRIDGE_BUILD_INFO_VERSION 1u
#define BRIDGE_BUILD_INFO_HEADER_SIZE 5u /* version, total length u16, offset u16 */
#define BRIDGE_BUILD_INFO_CHUNK 480u      /* text bytes per reply at most */
#define BRIDGE_BUS_TRACE_VERSION 1u
#define BRIDGE_BUS_TRACE_HEADER_SIZE 24u
#define BRIDGE_BUS_TRACE_MAX_PREFIX 32u
#define BRIDGE_BUS_TRACE_MAX_EDGES 96u
#define BRIDGE_BUS_TRACE_MAX_SIZE (BRIDGE_BUS_TRACE_HEADER_SIZE + BRIDGE_BUS_TRACE_MAX_PREFIX + 4u * BRIDGE_BUS_TRACE_MAX_EDGES)
/* The head of MODELS's and CALIBRATE's replies: something slow the board does by itself
 * after a step that answered at once (MODELS: the erase BEGIN starts; CALIBRATE: a capture). A host
 * reads the command again until byte 1 is no longer RUNNING. Version, state, the reason it failed
 * (FAILED only, else 0), which one it is (the command says), then u32 done and u32 total (the
 * command says in what), little-endian. */
#define BRIDGE_PROGRESS_SIZE 12u
enum { BRIDGE_PROGRESS_NONE = 0, BRIDGE_PROGRESS_RUNNING = 1, BRIDGE_PROGRESS_DONE = 2, BRIDGE_PROGRESS_FAILED = 3 };

/* A reply's first byte: 0 and the data, or which kind of failure it is. The kind says
 * what the host is to do; the reason, the failure's second byte, says why. */
typedef enum {
    BRIDGE_OK = 0,
    BRIDGE_BAD_FRAME = 1,   /* the frame is broken: send it again */
    BRIDGE_NO_COMMAND = 2,  /* this board does not have the command now: waiting does not help */
    BRIDGE_BAD_REQUEST = 3, /* the request itself is wrong: the host's mistake, or a wrong file */
    BRIDGE_NOT_NOW = 4,     /* a right request the duck cannot take as it is now */
    BRIDGE_FAILED = 5       /* tried, and it did not work: hardware or data */
} bridge_status_t;

/* Why: one table for every command, each number given out once, in a range for
 * each kind, so bridge_status_of gives the kind; within a range the numbers have no gaps. A reason is
 * here only when the host or the person does something different for it: the details are elsewhere
 * (BUS_DIAGNOSTICS for the servo bus, MODELS for the flash chip, INFO for which firmware). What the
 * firmware's own requests return, and what the replies that tell how something slow ended hold (the
 * progress head's byte 2, CALIBRATE's report). */
typedef enum {
    BRIDGE_DONE = 0, /* no failure */
    /* 1..15 BAD_FRAME */
    BRIDGE_WHY_FRAME = 1,      /* the frame's version, length or CRC: send it again */
    /* 16..31 NO_COMMAND */
    BRIDGE_WHY_ABSENT = 16,    /* this board does not have the command now (INFO's table says which) */
    /* 32..63 BAD_REQUEST */
    BRIDGE_WHY_MALFORMED = 32, /* a request this firmware does not take: its length, a sub-command, a servo
                                * packet, more servo replies than a frame holds. Host and firmware differ */
    BRIDGE_WHY_VALUE = 33,     /* a value the board does not allow: out of range, an unknown flag, a wrong
                                * word, a servo write not on the list or a goal outside its window */
    BRIDGE_WHY_ORDER = 34,     /* a step out of order: an upload's, a calibration saved before it is sampled */
    BRIDGE_WHY_MODEL_FILE = 35, /* not a model file, a header that fails its checks, or too large */
    BRIDGE_WHY_MODEL_KIND = 36, /* the slot takes another kind of model: slot 0 the walk, the rest actions */
    /* 64..95 NOT_NOW */
    BRIDGE_WHY_WALKING = 64,          /* the walker has the servo bus: the duck is under torque */
    BRIDGE_WHY_LEASED = 65,           /* an endpoint holds the torque lease */
    BRIDGE_WHY_NOT_ARMED = 66,        /* this endpoint does not: ARM first */
    BRIDGE_WHY_FLASH_BUSY = 67,       /* the external flash: an erase, or a model read in the background */
    BRIDGE_WHY_SAMPLING = 68,         /* a calibration capture is running */
    BRIDGE_WHY_DRIVEN_ELSEWHERE = 69, /* another endpoint is the remote */
    BRIDGE_WHY_SOUND_FULL = 70,       /* the audio board's queue */
    /* 96..255 FAILED */
    BRIDGE_WHY_INTERNAL = 96,      /* the firmware disagrees with itself: must not happen */
    BRIDGE_WHY_LINK_RESET = 97,    /* the endpoint reset while its request was handled */
    BRIDGE_WHY_SERVO_SILENT = 98,  /* not one byte from the servo */
    BRIDGE_WHY_SERVO_BUS = 99,     /* could not send, or receive errors: most likely no power on the servos */
    BRIDGE_WHY_SERVO_REPLY = 100,  /* bytes that are not the reply asked for, or more than fit: most likely two
                                    * servos with one ID */
    BRIDGE_WHY_RECEIVER_SEND = 101,
    BRIDGE_WHY_FLASH = 102,        /* the external flash: missing, an error, stuck busy, or read back different */
    /* A calibration capture's end (calib.h CALIB_*): */
    BRIDGE_WHY_CAPTURE_TORQUE = 103, /* torque came on, or an endpoint armed */
    BRIDGE_WHY_CAPTURE_NO_REPLY = 104,
    BRIDGE_WHY_JOINT_MOVED = 105,
    BRIDGE_WHY_JOINT_BAD = 106,
    BRIDGE_WHY_IMU_UNUSABLE = 107,
    BRIDGE_WHY_IMU_TOO_FEW = 108,
    BRIDGE_WHY_NOT_GRAVITY = 109,
    BRIDGE_WHY_BODY_MOVED = 110,
    BRIDGE_WHY_ROTATING = 111,
    BRIDGE_WHY_TILT = 112,
    BRIDGE_WHY_GYRO_DIFFERS = 113,
    BRIDGE_WHY_BAD_ROTATION = 114,
    BRIDGE_WHY_CANCELLED = 115
} bridge_reason_t;

/* The progress head (BRIDGE_PROGRESS_SIZE bytes); why is written only when the state is FAILED. */
static inline void bridge_put_progress(uint8_t *out, uint8_t version, uint8_t state, bridge_reason_t why,
                                       uint8_t which, uint32_t done, uint32_t total)
{
    out[0] = version;
    out[1] = state;
    out[2] = state == BRIDGE_PROGRESS_FAILED ? (uint8_t)why : 0u;
    out[3] = which;
    for (unsigned i = 0u; i < 4u; ++i) {
        out[4u + i] = (uint8_t)(done >> (8u * i));
        out[8u + i] = (uint8_t)(total >> (8u * i));
    }
}

/* The command numbers, by what a command is like: reads, settings, things done at once,
 * slow things, what is sent again and again, what is passed on. INFO is 1 and BOOTLOADER 12 as they
 * always were, so a host can tell any firmware and send it to DFU. 0 is no command. */
typedef enum {
    /* reads: nothing changes, any time */
    BRIDGE_OP_INFO = 1,
    BRIDGE_OP_STATUS = 2,
    BRIDGE_OP_DEBUG = 3,            /* a whole control cycle, for the tools */
    BRIDGE_OP_BUILD_INFO = 4,
    BRIDGE_OP_IMU = 5,
    BRIDGE_OP_RC = 6,
    BRIDGE_OP_SERVO_INFO = 7,
    BRIDGE_OP_BUS_DIAGNOSTICS = 8,  /* the servo bus's hardware */
    BRIDGE_OP_BUS_TRACE = 9,        /* the servo bus's last send, pin edges */
    /* settings: read, or save */
    BRIDGE_OP_SWITCHES = 10,        /* the moves' switch channels */
    BRIDGE_OP_AUX_PORT = 11,        /* what the GPS connector is for */
    /* done at once */
    BRIDGE_OP_BOOTLOADER = 12,
    BRIDGE_OP_DISARM = 13,
    BRIDGE_OP_RX_BIND = 14,
    /* slow: the progress head */
    BRIDGE_OP_MODELS = 15,
    BRIDGE_OP_CALIBRATE = 16,
    /* sent again and again */
    BRIDGE_OP_ARM = 17,
    BRIDGE_OP_KEEPALIVE = 18,
    BRIDGE_OP_DRIVE = 19,           /* the app's remote */
    /* passed on */
    BRIDGE_OP_EXCHANGE = 20,        /* a servo packet */
    BRIDGE_OP_SOUND = 21            /* to the audio board */
} bridge_opcode_t;
/* INFO's command table: numbers 0 up to the highest one given out. With a new command, this, a
 * BRIDGE_*_VERSION above and its line in bridge.c's spec. */
#define BRIDGE_COMMAND_COUNT 22u

typedef enum {
    BRIDGE_DIAG_IDLE = 0,
    BRIDGE_DIAG_PIN_LOW_BEFORE_TX = 1,
    BRIDGE_DIAG_TXE_TIMEOUT = 2,
    BRIDGE_DIAG_TX_DEADLINE = 3,
    BRIDGE_DIAG_TC_TIMEOUT = 4,
    BRIDGE_DIAG_RX_ERROR = 5,
    BRIDGE_DIAG_USB_SESSION_CHANGED = 6,
    BRIDGE_DIAG_RX_TIMEOUT = 7,
    BRIDGE_DIAG_RX_INCOMPLETE = 8,
    BRIDGE_DIAG_RX_OVERFLOW = 9,
    BRIDGE_DIAG_TX_COMPLETE = 10,
    BRIDGE_DIAG_UART_SESSION_CHANGED = 11
} bridge_diagnostic_stage_t;

typedef struct {
    uint8_t serial[BRIDGE_INFO_SERIAL_SIZE]; /* INFO: the chip's unique ID */
    uint8_t reset_flags;                     /* INFO byte 3: BRIDGE_RESET_* of this boot */
} bridge_config_t;

/* A command outside the core (docs/protocol.md section 6): the request in, the reply out. Writes at
 * most capacity bytes (the command's longest reply), sets *out_len (0 until it does), and returns DONE,
 * or why not: then the reply has no data. The core has checked the request's length where the
 * command's is fixed (bridge.c's spec), and taken has said yes. */
typedef bridge_reason_t (*bridge_handler_t)(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                            size_t capacity, size_t *out_len);

typedef struct {
    void *user;
    /* Called only after all framing, instruction and safety checks pass.
     * Must not exceed rx_capacity, and must always set *rx_len. Returning DONE
     * means transport success only: the core separately validates status packets.
     * A failure (SERVO_SILENT, SERVO_BUS, SERVO_REPLY, LINK_RESET) may return raw partial diagnostic
     * bytes, never a valid result.
     * Must finish within timeout_ms; do not retry writes automatically. */
    bridge_reason_t (*bus_exchange)(void *user, const uint8_t *tx, size_t tx_len,
                                   uint8_t *rx, size_t rx_capacity, size_t *rx_len,
                                   uint16_t timeout_ms, bool expect_reply);
    /* Best-effort broadcast torque-off. true means SENT, never physical verification.
     * It must not enable torque or retry indefinitely. */
    bool (*torque_off)(void *user);
    /* A complete response frame; false means the transport did not accept it. */
    bool (*emit)(void *user, const uint8_t *bytes, size_t len);
    /* Optional: called for each CRC-valid frame before anything else, a rejection answered with its
     * reason alone. The endpoint's own concerns: a link that reset, the stop that always works. */
    bridge_reason_t (*admit)(void *user, uint8_t opcode);
    /* Optional: why the duck cannot take this request now, or DONE (docs/protocol.md section 5: who has
     * the servo bus). Called once for a command this board has whose length is right, before the
     * command checks anything itself. */
    bridge_reason_t (*taken)(void *user, uint8_t opcode, const uint8_t *request, size_t len);
    /* The commands outside the core, by number (BRIDGE_OP_*); NULL where this board does not have one
     * now. INFO's table and NO_COMMAND go by them and bridge.c's spec. */
    bridge_handler_t handlers[BRIDGE_COMMAND_COUNT];
} bridge_callbacks_t;

typedef struct {
    bridge_config_t config;
    bridge_callbacks_t callbacks;
    bool armed;
    uint32_t lease_started_ms;
    uint8_t input[BRIDGE_MAX_FRAME];
    size_t input_len;
    uint32_t input_updated_ms;
    uint8_t reply[BRIDGE_MAX_SERVO_REPLY];
    uint8_t output[BRIDGE_MAX_FRAME];
    uint32_t frames_received;
    uint32_t frames_rejected;
    uint32_t bus_transactions;
    uint32_t stop_attempts;
    uint32_t emit_failures;
} bridge_t;

void bridge_init(bridge_t *bridge, const bridge_config_t *config,
                 const bridge_callbacks_t *callbacks);
void bridge_feed(bridge_t *bridge, const uint8_t *bytes, size_t len, uint32_t now_ms);
void bridge_tick(bridge_t *bridge, uint32_t now_ms);
/* Call on transport disconnect, reset, suspend, overflow or framing errors.
 * Drops partial input and disarms; if armed, attempts one torque-off. */
void bridge_transport_reset(bridge_t *bridge, uint32_t now_ms);
uint16_t bridge_crc16(const uint8_t *bytes, size_t len);
/* The kind a reason belongs to: its range in bridge_reason_t. */
bridge_status_t bridge_status_of(bridge_reason_t why);

#endif
