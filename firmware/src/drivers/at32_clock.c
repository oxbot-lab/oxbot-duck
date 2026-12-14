#include "at32_clock.h"
#include "board_config.h"
#include "at32_hw.h"

/* 时钟树用到的 CRM 和 Flash 寄存器，按地址写。偏移和字段来自厂家 ArteryTek 的
 * AT32F435_437 固件库 v2.2.5 里的 crm_type、flash_type。 */
#define CRM_CTRL MMIO32(CRM_BASE + 0x00u)
#define CRM_PLLCFG MMIO32(CRM_BASE + 0x04u)
#define CRM_CFG MMIO32(CRM_BASE + 0x08u)
#define CRM_MISC1 MMIO32(CRM_BASE + 0xa0u)
#define CRM_MISC2 MMIO32(CRM_BASE + 0xa4u)
#define FLASH_DIVR MMIO32(FLASH_REG_BASE + 0x60u)

#define CRM_CTRL_HICKEN (1u << 0)
#define CRM_CTRL_HICKSTBL (1u << 1)
#define CRM_CTRL_HEXTEN (1u << 16)
#define CRM_CTRL_HEXTSTBL (1u << 17)
#define CRM_CTRL_PLLEN (1u << 24)
#define CRM_CTRL_PLLSTBL (1u << 25)
#define CRM_PLLCFG_MASK ((0xfu << 0) | (0x1ffu << 6) | (7u << 16) | (1u << 22))
#define CRM_PLLCFG_MS(x) ((uint32_t)(x) << 0)
#define CRM_PLLCFG_NS(x) ((uint32_t)(x) << 6)
#define CRM_PLLCFG_FR_4 (2u << 16)
#define CRM_PLLCFG_RCS_HEXT (1u << 22)
#define CRM_CFG_SCLKSEL_MASK (3u << 0)
#define CRM_CFG_SCLKSEL_PLL (2u << 0)
#define CRM_CFG_SCLKSTS_MASK (3u << 2)
#define CRM_CFG_SCLKSTS_HICK (0u << 2)
#define CRM_CFG_SCLKSTS_PLL (2u << 2)
/* ahbdiv[7:4]、apb1div[12:10]、apb2div[15:13]；0 是 1 分频。 */
#define CRM_CFG_BUS_DIV_MASK ((0xfu << 4) | (7u << 10) | (7u << 13))
#define CRM_MISC1_HICK_TO_USB (1u << 13)
#define CRM_MISC2_AUTO_STEP (3u << 4)
#define CRM_MISC2_USBDIV_MASK (0xfu << 12)
#define CRM_MISC2_USBDIV_3 (5u << 12)
#define FLASH_DIVR_FDIV_MASK 3u
#define FLASH_DIVR_FDIV_2 0u

_Static_assert(BOARD_HSE_HZ == 8000000u && BOARD_CPU_HZ == 144000000u,
               "PLL factors below assume 8 MHz HEXT and 144 MHz SCLK");

void at32_clock_setup(void)
{
    /* ROM 的 DFU 引导程序可能不经复位就跳到这里。从自己的向量表开始，所有中断都关掉，
     * SysTick 停掉。 */
    __disable_irq();
    SCB->VTOR = (uint32_t)&vector_table;
    SysTick->CTRL = 0u;
    for (unsigned i = 0u; i < 8u; ++i) {
        NVIC->ICER[i] = 0xffffffffu;
        NVIC->ICPR[i] = 0xffffffffu;
    }
    /* 重新设 PLL 期间用 HICK 跑（刚复位过的话是空操作）。 */
    CRM_CTRL |= CRM_CTRL_HICKEN;
    while ((CRM_CTRL & CRM_CTRL_HICKSTBL) == 0u) { }
    CRM_CFG &= ~CRM_CFG_SCLKSEL_MASK;
    while ((CRM_CFG & CRM_CFG_SCLKSTS_MASK) != CRM_CFG_SCLKSTS_HICK) { }
    CRM_CTRL &= ~CRM_CTRL_PLLEN;
    while ((CRM_CTRL & CRM_CTRL_PLLSTBL) != 0u) { }

    /* Flash 时钟 SCLK/2 = 72 MHz。144 MHz 在复位后 LDO 的设置以内（1.2 V 允许到 240 MHz），
     * 所以不动 PWC。 */
    FLASH_DIVR = (FLASH_DIVR & ~FLASH_DIVR_FDIV_MASK) | FLASH_DIVR_FDIV_2;
    CRM_CTRL |= CRM_CTRL_HEXTEN; /* 晶振，不是旁路：HEXTBYPS 保持复位后的 0。 */
    while ((CRM_CTRL & CRM_CTRL_HEXTSTBL) == 0u) { }
    /* 8 MHz / MS 1 * NS 72 = 576 MHz 的 VCO，/ FR 4 = 144 MHz（SDK 表里的一项）。 */
    CRM_PLLCFG = (CRM_PLLCFG & ~CRM_PLLCFG_MASK) |
                 CRM_PLLCFG_MS(1u) | CRM_PLLCFG_NS(72u) | CRM_PLLCFG_FR_4 | CRM_PLLCFG_RCS_HEXT;
    CRM_CTRL |= CRM_CTRL_PLLEN;
    while ((CRM_CTRL & CRM_CTRL_PLLSTBL) == 0u) { }
    /* AHB、APB1、APB2 都是 144 MHz，也就是 APB 的上限。USB = PLL / 3 = 48 MHz。 */
    CRM_CFG &= ~CRM_CFG_BUS_DIV_MASK;
    CRM_MISC1 &= ~CRM_MISC1_HICK_TO_USB;
    CRM_MISC2 = (CRM_MISC2 & ~CRM_MISC2_USBDIV_MASK) | CRM_MISC2_USBDIV_3;
    /* 切到 108 MHz 以上时，SDK 是在 auto step 模式下切的。 */
    CRM_MISC2 |= CRM_MISC2_AUTO_STEP;
    CRM_CFG = (CRM_CFG & ~CRM_CFG_SCLKSEL_MASK) | CRM_CFG_SCLKSEL_PLL;
    while ((CRM_CFG & CRM_CFG_SCLKSTS_MASK) != CRM_CFG_SCLKSTS_PLL) { }
    CRM_MISC2 &= ~CRM_MISC2_AUTO_STEP;

    __enable_irq();
}
