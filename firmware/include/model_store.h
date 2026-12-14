#ifndef DUCK_MODEL_STORE_H
#define DUCK_MODEL_STORE_H
/* Model files in the external flash (MODELS in docs/protocol.md):
 * slots of 512 KiB from address 0 (256 KiB until then), room for a
 * model of twice today's size. A slot holds a 128-byte header in its
 * first page and the payload from byte 256: the model's arrays laid out as
 * policy_copy writes them (policy_bind), then the self-test inputs and
 * outputs. An upload erases the slot, programs the payload, reads it back
 * against the header's CRC-32 and only then programs the header, so a slot
 * holds a whole model file or none.
 *
 * One slot is resident: its payload stays in a buffer in SRAM and runs from
 * there. When the buffer is lent out (model_store_release), the store reads
 * the payload back by DMA in the background once allowed, and checks it again
 * before saying it holds the model. model_store_switch makes another slot the
 * resident one (the roll model for a roll, then the walk
 * model again); its header is read before its payload.
 *
 * The chip's last 4 KiB sector, past the slots, keeps the board's settings (settings.c's): a
 * log of 32-byte entries (16 until then), each a MODEL_SETTINGS_BYTES
 * payload and its CRC-32.
 * The last entry whose CRC matches holds. A save programs the next free entry
 * and never erases, so it takes a few milliseconds; loading at boot erases the
 * sector once no entry is free and writes the last good one back.
 *
 * The sector below it keeps the on-board calibration: a log with one
 * record per 256-byte page. A record starts with "DOCL" and its length (16..256,
 * CRC included) at byte 4, and ends with the CRC-32 of the bytes before it; what
 * lies between is calib.c's. Loading at boot compacts the sector once more than
 * half of it is used. The sector below that is the same kind of log for the
 * actions' settings (each model's switch channel and sounds), its records starting with
 * "DOAC" (actions.c's). */
#include "bridge.h"
#include "ext_flash.h"
#include "policy.h"
#include "walker.h"

#define MODEL_SLOT_BYTES 0x80000u
#define MODEL_SLOTS 32u                    /* at most; an 8 MiB chip has 15 besides the settings */
#define MODEL_HEADER_BYTES 128u
#define MODEL_PAYLOAD_OFFSET EXT_FLASH_PAGE
#define MODEL_FORMAT_VERSION 5u               /* 2: the model's parameters, no kind. 3: byte 91 its sounds. 4: byte 91 zero. 5: no centred flag, the others renumbered */
#define MODEL_NAME_BYTES 32u
#define MODEL_MAX_SELFTEST 64u
#define MODEL_INFO_VERSION BRIDGE_MODELS_VERSION
#define MODEL_INFO_SIZE BRIDGE_MODELS_SIZE
#define MODEL_INFO_SKILL 70u               /* the caller's 24 bytes: the slot's model (skill_models.c) */
#define MODEL_INFO_SKILL_BYTES 24u
#define MODEL_INFO_PARAMS 111u             /* the slot's parameters, 19 bytes (docs/protocol.md MODELS) */
#define MODEL_ERASE_LIMIT_MS 3000u         /* W25Q64JV 64 KiB block erase: 2 s at most */
#define MODEL_PROGRAM_LIMIT_MS 10u         /* page program: 3 ms at most */
#define MODEL_CRC_CHUNK 4096u              /* bytes checked per poll after a background read */
#define MODEL_RETRY_MS 1000u               /* after a background read that failed */
#define MODEL_SETTINGS_ENTRY 32u           /* a settings entry: the payload and its CRC-32 */
#define MODEL_SETTINGS_BYTES (MODEL_SETTINGS_ENTRY - 4u)
#define MODEL_SETTINGS_ENTRIES (EXT_FLASH_SECTOR / MODEL_SETTINGS_ENTRY)
#define MODEL_SECTOR_ERASE_LIMIT_MS 1000u  /* W25Q64JV 4 KiB sector erase: 400 ms at most */
#define MODEL_CALIB_RECORDS (EXT_FLASH_SECTOR / EXT_FLASH_PAGE)
#define MODEL_CALIB_MIN_BYTES 16u
#define MODEL_ACTIONS_PAGES 2u             /* an actions record takes two pages */
#define MODEL_ACTIONS_RECORD_MAX (MODEL_ACTIONS_PAGES * EXT_FLASH_PAGE)
#define MODEL_ACTIONS_RECORDS (EXT_FLASH_SECTOR / MODEL_ACTIONS_RECORD_MAX)

typedef enum {
    MODEL_OK = 0,
    MODEL_EMPTY = 1,        /* no model file in the slot */
    MODEL_NO_CHIP = 2,      /* no flash chip, or an ID that makes no sense */
    MODEL_SPI_ERROR = 3,
    MODEL_TIMEOUT = 4,      /* the chip stayed busy */
    MODEL_BAD_HEADER = 5,   /* a header that fails its own checks */
    MODEL_TOO_LARGE = 6,    /* larger than a slot or the buffer */
    MODEL_CRC_MISMATCH = 7, /* the payload or header read back differs */
    MODEL_BAD_STEP = 8,     /* an upload step out of order */
    MODEL_BUSY = 9,         /* an erase or background read: try again */
    MODEL_NO_SLOT = 10      /* a slot past the chip */
} model_result_t;

typedef enum { MODEL_UPLOAD_IDLE = 0, MODEL_UPLOAD_ERASING = 1, MODEL_UPLOAD_WRITING = 2 } model_upload_t;
/* What a page log (the calibration's, the actions') held at boot. */
typedef enum {
    MODEL_CALIB_NONE = 0,    /* every page erased */
    MODEL_CALIB_NEWEST = 1,  /* the last record written is good */
    MODEL_CALIB_OLDER = 2,   /* the last one is damaged; an earlier good one was taken */
    MODEL_CALIB_DAMAGED = 3  /* records, none good */
} model_calib_found_t;
/* What the buffer holds of the resident slot. */
typedef enum {
    MODEL_HOLDS_NOTHING = 0, MODEL_HOLDS_READING = 1, MODEL_HOLDS_CHECKING = 2, MODEL_HOLDS_LOADED = 3
} model_holds_t;

/* A file header. Its model's kind is its command: the sticks for the walk model, any
 * other for an action. */
typedef struct {
    walker_params_t params;                /* how the walker runs it, checked */
    uint8_t weights;                       /* policy_weights_t */
    uint16_t selftest_count;
    uint32_t payload_bytes, payload_crc, onnx_sha_prefix;
    struct { uint16_t in, out, stride, group; } layer[POLICY_LAYERS];
    char name[MODEL_NAME_BYTES];           /* UTF-8, zero padded */
} model_header_t;

/* A log of records in a sector, each in pages of its own: the calibration's (one page each), the
 * actions' (two). A boot that finds more than half of them used compacts the log. */
typedef struct {
    uint32_t address;
    uint8_t pages;                         /* a record's */
    bool known;                            /* loaded: next is the next free record */
    uint8_t next;
} model_log_t;

typedef struct {
    ext_flash_io_t io;
    uint8_t jedec[3];
    bool chip;
    uint8_t slots;                         /* that fit the chip below the logs */
    uint32_t settings_address;             /* the chip's last sector */
    bool settings_known;                   /* loaded: settings_next is the next free entry */
    uint16_t settings_next;
    model_log_t calib;                     /* the sector below the settings */
    model_log_t actions;                   /* the sector below that */
    uint8_t *buffer;
    size_t capacity;
    /* upload */
    uint8_t upload, upload_slot, upload_result; /* model_upload_t, model_result_t of the last step */
    uint8_t erase, erase_result;           /* BRIDGE_PROGRESS_* of the last BEGIN's erase, and how it failed */
    uint8_t blocks, erased;                /* erase blocks of the slot, and those sent */
    bool erase_waiting;
    uint32_t erase_started_ms;
    uint8_t upload_raw[MODEL_HEADER_BYTES];
    model_header_t upload_header;
    uint32_t written;                      /* payload bytes programmed */
    /* the resident slot */
    uint8_t resident_slot;
    bool resident_known;                   /* resident is the slot's checked header */
    bool resident_unread;                  /* switched: the header is read before the payload */
    model_header_t resident;
    uint8_t holds;                         /* model_holds_t */
    size_t checked;
    uint32_t crc, read_started_cycles, retry_at_ms;
    bool retry_wait;
    uint32_t loads, load_failures, load_cycles; /* boot and background reads (not an upload's), the last one's time */
} model_store_t;

/* CRC-32 as zlib's crc32(): start with 0, pass the last result to go on. */
uint32_t model_crc32(uint32_t crc, const uint8_t *p, size_t len);
/* MODEL_OK, MODEL_EMPTY (not a model file at all) or MODEL_BAD_HEADER (also parameters that make
 * no sense, docs/protocol.md MODELS). */
model_result_t model_header_parse(const uint8_t raw[MODEL_HEADER_BYTES], model_header_t *h);
/* The runnable model and its self-test in a payload of size bytes in memory,
 * 16-byte aligned. False if the header and the payload disagree. */
bool model_bind(const model_header_t *h, const uint8_t *payload, size_t size, policy_model_t *model,
                policy_selftest_t *selftest);

/* Reads the chip's ID. buffer NULL: nothing can be loaded or uploaded. */
void model_store_init(model_store_t *s, const ext_flash_io_t *io, uint8_t *buffer, size_t capacity,
                      uint8_t resident_slot);
/* Reads the resident slot into the buffer, waiting for it, and checks it. */
model_result_t model_store_load(model_store_t *s);
/* The resident slot's header once checked; NULL before, or while it is uploaded. */
const model_header_t *model_store_resident(const model_store_t *s);
/* True while the buffer holds the resident slot's payload, checked. */
bool model_store_holds(const model_store_t *s);
/* Someone else takes the buffer: stops a background read at once. */
void model_store_release(model_store_t *s);
/* From now on the resident slot is slot: the buffer forgets what it holds,
 * unless slot is resident already. model_store_load, or model_store_poll when
 * allowed, reads it in. */
void model_store_switch(model_store_t *s, uint8_t slot);
/* Main-loop step: an upload's erase, or a background read of the resident
 * slot into the buffer while it holds nothing (after a switch, its header
 * first), started only if allowed. */
void model_store_poll(model_store_t *s, bool reload_allowed);
/* Upload: begin erases the slot (polls go on with it) after checking the
 * header; write programs payload bytes [offset, offset + len), one page in
 * order (the last page again is accepted and skipped); commit reads the
 * payload back into the buffer, checks it and programs the header. Uploading
 * the resident slot forgets it until the commit succeeds. */
model_result_t model_store_begin(model_store_t *s, uint8_t slot, const uint8_t header[MODEL_HEADER_BYTES]);
model_result_t model_store_write(model_store_t *s, uint32_t offset, const uint8_t *data, size_t len);
model_result_t model_store_commit(model_store_t *s);
/* Empties a slot: erases its first sector, header and all (waiting for it, 400 ms at most). The
 * resident slot is forgotten until a model is uploaded to it again. */
model_result_t model_store_clear(model_store_t *s, uint8_t slot);
/* At boot: the last good settings entry (MODEL_OK; MODEL_EMPTY if none). Must come before any save. */
model_result_t model_store_settings_load(model_store_t *s, uint8_t payload[MODEL_SETTINGS_BYTES]);
/* Programs the next entry and reads it back. Once every entry is used it erases the sector first
 * (waiting for it, 400 ms at most) and starts again at the first entry, as the page logs below do, so
 * there is no limit on the number of saves. MODEL_BUSY during an erase or background read. */
model_result_t model_store_settings_save(model_store_t *s, const uint8_t payload[MODEL_SETTINGS_BYTES]);
/* A calibration record's framing: "DOCL", a length in range, the CRC-32. */
bool model_calib_framed(const uint8_t record[EXT_FLASH_PAGE]);
/* At boot: the last framed calibration record into record (MODEL_OK, *found
 * says how it went; record is untouched unless a good one was found), after
 * compacting a log more than half used, waiting for it. Must come before any save. */
model_result_t model_store_calib_load(model_store_t *s, uint8_t record[EXT_FLASH_PAGE], uint8_t *found);
/* Programs a framed record of len bytes into the next page and reads it back.
 * Once every page is used it erases the sector first (waiting for it, 400 ms
 * at most) and starts again at the first page, so there is no limit on the
 * number of saves. MODEL_BUSY during an erase or background read,
 * MODEL_BAD_HEADER if not framed. */
model_result_t model_store_calib_save(model_store_t *s, const uint8_t *record, size_t len);
/* Pages a save can still use before it has to erase the sector first. */
unsigned model_store_calib_left(const model_store_t *s);
/* The same for the actions' log, its records starting with "DOAC" and up to two pages
 * long: MODEL_ACTIONS_RECORDS of them in the sector, not MODEL_CALIB_RECORDS. */
bool model_actions_framed(const uint8_t record[MODEL_ACTIONS_RECORD_MAX]);
model_result_t model_store_actions_load(model_store_t *s, uint8_t record[MODEL_ACTIONS_RECORD_MAX], uint8_t *found);
model_result_t model_store_actions_save(model_store_t *s, const uint8_t *record, size_t len);
unsigned model_store_actions_left(const model_store_t *s);

/* Why the store did not do it: a file that cannot go in is MODEL_FILE, a slot
 * past the chip VALUE, everything the chip did FLASH. */
bridge_reason_t model_store_why(model_result_t r);
/* MODELS's reply, MODEL_INFO_SIZE bytes, little-endian (docs/protocol.md): the progress of the
 * last BEGIN's erase, the upload, the slot's header and the store's state, with MODEL_INFO_SKILL
 * zero for the caller, then the slot's parameters. Times in microseconds, from the CPU cycles counted (cycles_per_us; 0 reports
 * 0). Returns the size; writes nothing if capacity is smaller. */
size_t model_store_info(model_store_t *s, uint8_t slot, uint32_t cycles_per_us, uint8_t *out, size_t capacity);

#endif
