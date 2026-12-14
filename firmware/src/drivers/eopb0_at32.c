/* 用厂家 Artery 的寄存器定义写的 EOPB0。两步分别是厂家 SDK v2.2.5 的
 * flash_user_system_data_erase（它保留 FAP）和 flash_eopb0_config，Betaflight 在这颗芯片上
 * 跑的就是这个顺序；在这里展开写出来，这样不用把 SDK 的 Flash 驱动链接进来。 */
#include "eopb0.h"
#include "at32f435_437.h"
#include "at32f435_437_flash.h"

#define ATTEMPT_MAGIC 0x45304233u /* "E0B3" */

unsigned eopb0_tier(void) { return USD->eopb0 & 0x7u; }

uint32_t eopb0_sram_bytes(unsigned tier) { return (512u - 64u * tier) * 1024u; }

/* 擦除会清掉的每个字段，除了 FAP（会保留）和 EOPB0，都还是擦除状态（0xFFFF）：
 * ssb .. epp3、epp4 .. epp7 和 QSPI 密钥。这时擦除不会丢任何东西。 */
static bool others_erased(void)
{
    const volatile uint16_t *usd = (const volatile uint16_t *)USD_BASE;
    static const uint8_t fields[] = {1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 26, 27, 28, 29, 30, 31, 32, 33};
    for (unsigned i = 0; i < sizeof(fields); ++i) {
        if (usd[fields[i]] != 0xffffu) { return false; }
    }
    return true;
}

/* flash_operation_wait_for：先等 bank 1 不忙，再看它的错误标志。 */
static bool usd_wait(uint32_t time_out)
{
    while (FLASH->sts_bit.obf != RESET) {
        if (time_out-- == 0u) { return false; }
    }
    return FLASH->sts_bit.prgmerr == RESET && FLASH->sts_bit.epperr == RESET;
}

static void usd_unlock(void)
{
    FLASH->unlock = FLASH_UNLOCK_KEY1;
    FLASH->unlock = FLASH_UNLOCK_KEY2;
    FLASH->usd_unlock = FLASH_UNLOCK_KEY1;
    FLASH->usd_unlock = FLASH_UNLOCK_KEY2;
    while (FLASH->ctrl_bit.usdulks == RESET) { }
}

/* 擦除，把读保护那一项写回去（原来就开着读保护的不写），再写 EOPB0。 */
static bool usd_program_eopb0(unsigned tier)
{
    const bool protected_flash = FLASH->usd_bit.fap != RESET;
    usd_unlock();
    FLASH->ctrl_bit.usders = TRUE;
    FLASH->ctrl_bit.erstr = TRUE;
    bool ok = usd_wait(ERASE_TIMEOUT);
    FLASH->ctrl_bit.usders = FALSE;
    if (ok && !protected_flash) {
        FLASH->ctrl_bit.usdprgm = TRUE;
        USD->fap = FAP_RELIEVE_KEY;
        ok = usd_wait(PROGRAMMING_TIMEOUT);
        FLASH->ctrl_bit.usdprgm = FALSE;
    }
    if (ok) {
        FLASH->ctrl_bit.usdprgm = TRUE;
        USD->eopb0 = (uint16_t)tier;
        ok = usd_wait(PROGRAMMING_TIMEOUT);
        FLASH->ctrl_bit.usdprgm = FALSE;
    }
    FLASH->ctrl_bit.oplk = TRUE;
    return ok;
}

eopb0_result_t eopb0_ensure(unsigned tier, volatile uint32_t *attempted)
{
    if (eopb0_tier() == tier) {
        *attempted = 0u;
        return EOPB0_OK;
    }
    if (*attempted == ATTEMPT_MAGIC) {
        *attempted = 0u;
        return EOPB0_FAILED;
    }
    if (!others_erased()) { return EOPB0_NOT_DEFAULT; }
    *attempted = ATTEMPT_MAGIC;
    if (!usd_program_eopb0(tier) || eopb0_tier() != tier) {
        *attempted = 0u;
        return EOPB0_PROGRAM_ERROR;
    }
    NVIC_SystemReset();
    for (;;) { }
}
