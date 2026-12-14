/* AT32F435 的复位入口和向量表。向量表放在 Flash 的最前面（链接脚本的 .vectors）；内核从那里
 * 取栈指针和复位处理函数，at32_clock_setup 再把 VTOR 指回它，以防 ROM 引导程序没经复位就跳到
 * 这里。 */
#include "at32_hw.h"

/* 链接脚本给的：.data 存在 Flash 里的位置和它在 RAM 里的位置，.bss 的结尾（.bss 紧跟在 .data
 * 后面），还有栈顶。 */
extern uint32_t _data_loadaddr, _data, _edata, _ebss, _stack;
int main(void);

/* 出了故障，或者来了没人处理的中断：停在这里，等看门狗复位芯片。 */
static void stuck(void) { for (;;) { } }
static void ignored(void) { }

void reset_handler(void);
void nmi_handler(void) __attribute__((weak, alias("ignored")));
void hard_fault_handler(void) __attribute__((weak, alias("stuck")));
void mem_manage_handler(void) __attribute__((weak, alias("stuck")));
void bus_fault_handler(void) __attribute__((weak, alias("stuck")));
void usage_fault_handler(void) __attribute__((weak, alias("stuck")));
void sv_call_handler(void) __attribute__((weak, alias("ignored")));
void debug_monitor_handler(void) __attribute__((weak, alias("ignored")));
void pend_sv_handler(void) __attribute__((weak, alias("ignored")));
void sys_tick_handler(void) __attribute__((weak, alias("ignored")));
/* 固件用到的中断，名字是 target.h 给它们的处理函数起的；板子上没有其中哪个部件，就不写它的
 * 处理函数。 */
void usart1_isr(void) __attribute__((weak, alias("stuck")));
void usart2_isr(void) __attribute__((weak, alias("stuck")));
void uart4_isr(void) __attribute__((weak, alias("stuck")));
void uart7_isr(void) __attribute__((weak, alias("stuck")));

__attribute__((section(".vectors"), used)) const at32_vector_table_t vector_table = {
    .initial_stack = &_stack,
    .reset = reset_handler,
    .nmi = nmi_handler,
    .hard_fault = hard_fault_handler,
    .mem_manage = mem_manage_handler,
    .bus_fault = bus_fault_handler,
    .usage_fault = usage_fault_handler,
    .sv_call = sv_call_handler,
    .debug_monitor = debug_monitor_handler,
    .pend_sv = pend_sv_handler,
    .sys_tick = sys_tick_handler,
    .irq = {
        [0 ... USART1_IRQn - 1] = stuck,
        [USART1_IRQn] = usart1_isr,
        [USART2_IRQn] = usart2_isr,
        [USART2_IRQn + 1 ... UART4_IRQn - 1] = stuck,
        [UART4_IRQn] = uart4_isr,
        [UART4_IRQn + 1 ... UART7_IRQn - 1] = stuck,
        [UART7_IRQn] = uart7_isr,
        [UART7_IRQn + 1 ... AT32_IRQ_COUNT - 1] = stuck,
    },
};
_Static_assert(USART2_IRQn == USART1_IRQn + 1, "the table above lists USART1 and USART2 side by side");

void reset_handler(void)
{
    volatile uint32_t *from = &_data_loadaddr, *to = &_data;
    while (to < &_edata) { *to++ = *from++; }
    while (to < &_ebss) { *to++ = 0u; }
    /* 进中断时栈按 8 字节对齐；在第一次用浮点数之前把 FPU 开放给程序。 */
    SCB->CCR |= SCB_CCR_STKALIGN_Msk;
    SCB->CPACR |= (3u << 20) | (3u << 22); /* CP10 和 CP11，完全访问 */
    __DSB();
    __ISB();
    (void)main();
    for (;;) { }
}
