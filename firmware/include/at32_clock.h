#ifndef DUCK_AT32_CLOCK_H
#define DUCK_AT32_CLOCK_H
/* AT32F435 boot cleanup and 144 MHz clock tree from the 8 MHz HEXT, with the
 * 48 MHz USB clock from the PLL. Both APBs run at the CPU clock. */
void at32_clock_setup(void);
#endif
