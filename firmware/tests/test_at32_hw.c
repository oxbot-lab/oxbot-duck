/* src/drivers/at32_hw.c on plain memory: where the registers lie and which bits its names mean,
 * against Artery's own definitions, and what each small function leaves in the registers. Whether
 * the chip then does what the registers say is checked on the board. */
#include "../src/drivers/at32_hw.h"

#include <assert.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

/* The clock and reset registers, the NVIC and the core's debug registers as plain memory. */
static uint32_t fake_crm[64];
static NVIC_Type fake_nvic;
static SCB_Type fake_scb;
static DWT_Type fake_dwt;
static CoreDebug_Type fake_debug;
#undef CRM_BASE
#define CRM_BASE ((uintptr_t)fake_crm)
#undef NVIC
#define NVIC (&fake_nvic)
#undef SCB
#define SCB (&fake_scb)
#undef DWT
#define DWT (&fake_dwt)
#undef CoreDebug
#define CoreDebug (&fake_debug)
#include "../src/drivers/at32_hw.c"

/* The registers behind the short names are at the offsets the AT32F435 manual gives. */
_Static_assert(offsetof(usart_type, sts) == 0x00 && offsetof(usart_type, dt) == 0x04 && offsetof(usart_type, baudr) == 0x08 &&
               offsetof(usart_type, ctrl1) == 0x0c && offsetof(usart_type, ctrl2) == 0x10 && offsetof(usart_type, ctrl3) == 0x14,
               "USART registers");
_Static_assert(offsetof(spi_type, ctrl1) == 0x00 && offsetof(spi_type, ctrl2) == 0x04 && offsetof(spi_type, sts) == 0x08 &&
               offsetof(spi_type, dt) == 0x0c, "SPI registers");
_Static_assert(offsetof(gpio_type, cfgr) == 0x00 && offsetof(gpio_type, omode) == 0x04 && offsetof(gpio_type, odrvr) == 0x08 &&
               offsetof(gpio_type, pull) == 0x0c && offsetof(gpio_type, idt) == 0x10 && offsetof(gpio_type, odt) == 0x14 &&
               offsetof(gpio_type, scr) == 0x18 && offsetof(gpio_type, muxl) == 0x20 && offsetof(gpio_type, muxh) == 0x24,
               "GPIO registers");
_Static_assert(offsetof(at32_vector_table_t, sys_tick) == 15u * sizeof(void *) &&
               offsetof(at32_vector_table_t, irq) == 16u * sizeof(void *), "the core's sixteen vectors come first");

/* Each bit named by position is the bit of Artery's field of that name. */
static void test_bits(void)
{
    usart_type u;
    memset(&u, 0, sizeof(u));
    u.ctrl1_bit.ren = 1u; assert(u.ctrl1 == USART_CR1_RE); u.ctrl1 = 0u;
    u.ctrl1_bit.ten = 1u; assert(u.ctrl1 == USART_CR1_TE); u.ctrl1 = 0u;
    u.ctrl1_bit.rdbfien = 1u; assert(u.ctrl1 == USART_CR1_RXNEIE); u.ctrl1 = 0u;
    u.ctrl1_bit.tdbeien = 1u; assert(u.ctrl1 == USART_CR1_TXEIE); u.ctrl1 = 0u;
    u.ctrl1_bit.psel = 1u; assert(u.ctrl1 == USART_CR1_PS); u.ctrl1 = 0u;
    u.ctrl1_bit.pen = 1u; assert(u.ctrl1 == USART_CR1_PCE); u.ctrl1 = 0u;
    u.ctrl1_bit.dbn_l = 1u; assert(u.ctrl1 == USART_CR1_M); u.ctrl1 = 0u;
    u.ctrl1_bit.uen = 1u; assert(u.ctrl1 == USART_CR1_UE);
    u.ctrl2_bit.stopbn = 3u; assert(u.ctrl2 == USART_CR2_STOP);
    u.ctrl3_bit.errien = 1u; assert(u.ctrl3 == USART_CR3_EIE); u.ctrl3 = 0u;
    u.ctrl3_bit.slben = 1u; assert(u.ctrl3 == USART_CR3_HDSEL); u.ctrl3 = 0u;
    u.ctrl3_bit.rtsen = 1u; assert(u.ctrl3 == USART_CR3_RTSE); u.ctrl3 = 0u;
    u.ctrl3_bit.ctsen = 1u; assert(u.ctrl3 == USART_CR3_CTSE);

    spi_type s;
    memset(&s, 0, sizeof(s));
    s.ctrl1_bit.msten = 1u; assert(s.ctrl1 == SPI_CR1_MSTR); s.ctrl1 = 0u;
    s.ctrl1_bit.mdiv_l = 1u; assert(s.ctrl1 == SPI_CR1_BAUDRATE_FPCLK_DIV_4); s.ctrl1 = 0u;
    s.ctrl1_bit.mdiv_l = 6u; assert(s.ctrl1 == SPI_CR1_BAUDRATE_FPCLK_DIV_128); s.ctrl1 = 0u;
    s.ctrl1_bit.spien = 1u; assert(s.ctrl1 == SPI_CR1_SPE); s.ctrl1 = 0u;
    s.ctrl1_bit.swcsil = 1u; assert(s.ctrl1 == SPI_CR1_SSI); s.ctrl1 = 0u;
    s.ctrl1_bit.swcsen = 1u; assert(s.ctrl1 == SPI_CR1_SSM);
    s.ctrl2_bit.dmaren = 1u; assert(s.ctrl2 == SPI_CR2_RXDMAEN); s.ctrl2 = 0u;
    s.ctrl2_bit.dmaten = 1u; assert(s.ctrl2 == SPI_CR2_TXDMAEN);
}

static void test_pins(void)
{
    gpio_type g;
    memset(&g, 0, sizeof(g));
    /* Only the pins named change; the others keep whatever they had. */
    g.cfgr = 0xffffffffu; g.pull = 0xaaaaaaaau;
    at32_pins_mode(&g, GPIO_MODE_MUX, GPIO_PULL_UP, GPIO_PINS_3 | GPIO_PINS_8);
    assert(g.cfgr == ((0xffffffffu & ~(3u << 6) & ~(3u << 16)) | (2u << 6) | (2u << 16)));
    assert(g.pull == ((0xaaaaaaaau & ~(3u << 6) & ~(3u << 16)) | (1u << 6) | (1u << 16)));
    at32_pins_mode(&g, GPIO_MODE_OUTPUT, GPIO_PULL_NONE, GPIO_PINS_15);
    assert((g.cfgr >> 30) == 1u && (g.pull >> 30) == 0u);

    g.omode = 0x00f0u; g.odrvr = 0xffffffffu;
    at32_pins_output(&g, GPIO_OUTPUT_OPEN_DRAIN, GPIO_DRIVE_STRENGTH_STRONGER, GPIO_PINS_8);
    assert(g.omode == 0x01f0u && g.odrvr == ((0xffffffffu & ~(3u << 16)) | (1u << 16)));
    at32_pins_output(&g, GPIO_OUTPUT_PUSH_PULL, GPIO_DRIVE_STRENGTH_STRONGER, GPIO_PINS_4 | GPIO_PINS_8);
    assert(g.omode == 0x00e0u);

    g.muxl = 0x11111111u; g.muxh = 0x22222222u;
    at32_pins_mux(&g, GPIO_MUX_8, GPIO_PINS_3 | GPIO_PINS_4);
    assert(g.muxl == 0x11188111u && g.muxh == 0x22222222u);
    at32_pins_mux(&g, GPIO_MUX_7, GPIO_PINS_9 | GPIO_PINS_10);
    assert(g.muxl == 0x11188111u && g.muxh == 0x22222772u);
    at32_pins_mux(&g, GPIO_MUX_5, GPIO_PINS_5 | GPIO_PINS_13);
    assert(g.muxl == 0x11588111u && g.muxh == 0x22522772u);

    at32_pins_high(&g, GPIO_PINS_8); assert(g.scr == 0x00000100u);
    at32_pins_low(&g, GPIO_PINS_13); assert(g.scr == 0x20000000u);
    g.odt = 0x0020u;
    at32_pins_toggle(&g, GPIO_PINS_5); assert(g.scr == 0x00200000u); /* was high: clear */
    g.odt = 0x0000u;
    at32_pins_toggle(&g, GPIO_PINS_5); assert(g.scr == 0x00000020u); /* was low: set */
    g.idt = 0x0108u;
    assert(at32_pins_read(&g, GPIO_PINS_8) == GPIO_PINS_8 && at32_pins_read(&g, GPIO_PINS_4) == 0u);
}

static void test_usart(void)
{
    usart_type u;
    memset(&u, 0xff, sizeof(u));
    /* The divisors at the 144 MHz bus clock: the servo bus, the receiver, the Radxa, Bluetooth, the audio board. */
    static const uint32_t baud[] = {1000000u, 420000u, 1500000u, 115200u, 9600u}, divisor[] = {144u, 343u, 96u, 1250u, 15000u};
    for (unsigned i = 0u; i < sizeof(baud) / sizeof(baud[0]); ++i) {
        at32_usart_8n1(&u, baud[i]);
        assert(u.baudr == divisor[i]);
    }
    /* Eight data bits, one stop bit, no parity, no flow control; nothing else in the registers touched. */
    assert(u.ctrl1 == (0xffffffffu & ~(USART_CR1_M | USART_CR1_PCE | USART_CR1_PS)));
    assert(u.ctrl2 == (0xffffffffu & ~USART_CR2_STOP) && u.ctrl3 == (0xffffffffu & ~(USART_CR3_RTSE | USART_CR3_CTSE)));

    u.ctrl1 = USART_CR1_TE | USART_CR1_UE;
    at32_usart_mode(&u, USART_CR1_RE); assert(u.ctrl1 == (USART_CR1_RE | USART_CR1_UE));
    at32_usart_mode(&u, USART_CR1_TE | USART_CR1_RE); assert(u.ctrl1 == (USART_CR1_TE | USART_CR1_RE | USART_CR1_UE));
    at32_usart_off(&u); assert(u.ctrl1 == (USART_CR1_TE | USART_CR1_RE));
    at32_usart_rx_interrupt_on(&u); assert(u.ctrl1 == (USART_CR1_TE | USART_CR1_RE | USART_CR1_RXNEIE));
    at32_usart_on(&u); assert(u.ctrl1 == (USART_CR1_TE | USART_CR1_RE | USART_CR1_RXNEIE | USART_CR1_UE));
}

static void test_clocks_and_interrupts(void)
{
    /* The enables at CRM offsets 0x30 (AHB1), 0x40 (APB1) and 0x44 (APB2); the resets at 0x20 and 0x24. */
    at32_clock_on(CRM_GPIOA_PERIPH_CLOCK); at32_clock_on(CRM_GPIOH_PERIPH_CLOCK);
    assert(fake_crm[0x30 / 4] == ((1u << 0) | (1u << 7)));
    at32_clock_on(CRM_USART2_PERIPH_CLOCK); at32_clock_on(CRM_UART4_PERIPH_CLOCK); at32_clock_on(CRM_UART7_PERIPH_CLOCK);
    at32_clock_on(CRM_SPI2_PERIPH_CLOCK);
    assert(fake_crm[0x40 / 4] == ((1u << 17) | (1u << 19) | (1u << 30) | (1u << 14)));
    at32_clock_on(CRM_USART1_PERIPH_CLOCK); at32_clock_on(CRM_SPI1_PERIPH_CLOCK);
    assert(fake_crm[0x44 / 4] == ((1u << 4) | (1u << 12)));
    fake_crm[0x24 / 4] = 0xffffffffu;
    at32_reset_pulse(CRM_SPI1_PERIPH_RESET); assert(fake_crm[0x24 / 4] == (0xffffffffu & ~(1u << 12)));
    at32_reset_pulse(CRM_SPI2_PERIPH_RESET); assert(fake_crm[0x20 / 4] == 0u);

    /* The interrupts the firmware uses: USART1 37, USART2 38, UART4 52, UART7 82. */
    assert(USART1_IRQn == 37 && USART2_IRQn == 38 && UART4_IRQn == 52 && UART7_IRQn == 82);
    at32_irq_on(USART2_IRQn); assert(fake_nvic.ISER[1] == (1u << 6));
    at32_irq_on(UART7_IRQn); assert(fake_nvic.ISER[2] == (1u << 18));
    at32_irq_off(UART4_IRQn); assert(fake_nvic.ICER[1] == (1u << 20));
    at32_irq_priority(UART7_IRQn, 0x40u); at32_irq_priority(USART1_IRQn, 0x80u);
    assert(fake_nvic.IP[82] == 0x40u && fake_nvic.IP[37] == 0x80u && fake_nvic.IP[38] == 0u); /* the byte as given, not shifted */

    assert(at32_cycle_counter_on());
    assert((fake_debug.DEMCR & CoreDebug_DEMCR_TRCENA_Msk) != 0u && (fake_dwt.CTRL & DWT_CTRL_CYCCNTENA_Msk) != 0u);
    fake_dwt.CTRL = DWT_CTRL_NOCYCCNT_Msk;
    assert(!at32_cycle_counter_on() && (fake_dwt.CTRL & DWT_CTRL_CYCCNTENA_Msk) == 0u);
}

int main(void)
{
    test_bits();
    test_pins();
    test_usart();
    test_clocks_and_interrupts();
    puts("test_at32_hw: ok");
    return 0;
}
