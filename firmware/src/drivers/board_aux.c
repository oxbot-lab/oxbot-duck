#include "board.h"
#include "board_config.h"

#include <stddef.h>

/* GPS 插座的 UART7：给语音板的驱动用，或者给接电脑的通道用，不会两个都用。
 * 谁启动谁占这个中断；两个都没启动，这个中断就从不打开。 */
static void (*handler)(void);

void board_aux_claim(void (*isr)(void)) { handler = isr; }

void BOARD_AUX_ISR(void)
{
    if (handler != NULL) { handler(); }
}
