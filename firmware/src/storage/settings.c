#include "settings.h"

#include <string.h>

/* 设置记录里每样东西在哪（docs/protocol.md 6.9）：版本 4，然后是这些，后面是 0。版本 3
 * 的记录里还有每个位置的开关通道，开关跟着模型走（actions.h），那种记录不认。这条记录
 * 是 Flash 的，不是协议的。 */
#define RECORD_VERSION 4u
enum { AT_VERSION = 0, AT_AUX_ROLE = 1, AT_AUX_BAUD = 2, AT_SOUND = 6, AT_VOLUME = 7, AT_LINKS = 8, USED = 9 };
_Static_assert(USED <= MODEL_SETTINGS_BYTES, "the record: its version, the settings, zeros");

static model_store_t *store;
static uint8_t boot_source; /* SETTINGS_FROM_* */
/* 开机时读到的那条记录（没有时全是 0），以后是最近一次存成的。 */
static uint8_t record[MODEL_SETTINGS_BYTES];

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}
static void put32(uint8_t *p, uint32_t v)
{
    for (unsigned i = 0u; i < 4u; ++i) { p[i] = (uint8_t)(v >> (8u * i)); }
}

void settings_boot(model_store_t *s)
{
    store = s;
    memset(record, 0, sizeof(record));
    const model_result_t r = model_store_settings_load(store, record);
    boot_source = r == MODEL_OK ? SETTINGS_FROM_SAVED : r == MODEL_EMPTY ? SETTINGS_FROM_DEFAULT : SETTINGS_FROM_NO_FLASH;
}

uint8_t settings_get(settings_t *settings)
{
    memset(settings, 0, sizeof(*settings));
    /* 版本不认识的记录：里面的设置不用。 */
    if (record[AT_VERSION] == RECORD_VERSION) {
        settings->aux_role = record[AT_AUX_ROLE];
        settings->aux_baud = get32(record + AT_AUX_BAUD);
        settings->sound = record[AT_SOUND];
        settings->volume = record[AT_VOLUME];
        settings->links = record[AT_LINKS];
    }
    return boot_source;
}

bridge_reason_t settings_save(const settings_t *settings)
{
    uint8_t entry[MODEL_SETTINGS_BYTES] = {[AT_VERSION] = RECORD_VERSION};
    entry[AT_AUX_ROLE] = settings->aux_role;
    put32(entry + AT_AUX_BAUD, settings->aux_baud);
    entry[AT_SOUND] = settings->sound;
    entry[AT_VOLUME] = settings->volume;
    entry[AT_LINKS] = settings->links;
    const bridge_reason_t why = model_store_why(model_store_settings_save(store, entry));
    if (why == BRIDGE_DONE) { memcpy(record, entry, sizeof(entry)); } /* 存成了，SRAM 里的那份才跟着改 */
    return why;
}
