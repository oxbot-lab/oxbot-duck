/* AT32F435xG for the firmware: EOPB0 tier 0, 128 KiB zero-wait
 * flash and 512 KiB SRAM. The code must sit in the zero-wait area. Every model,
 * the walk model too, is read from the external flash into the arena before it
 * runs; the arena exists only with 512 KiB of
 * SRAM, so it is not a loaded section and the firmware checks EOPB0 before use. */
MEMORY {
    rom (rx) : ORIGIN = 0x08000000, LENGTH = 1024K
    ram (rwx) : ORIGIN = 0x20000000, LENGTH = 64K
    arena (rw) : ORIGIN = 0x20010000, LENGTH = 448K
}

/* src/drivers/at32_startup.c: the vector table first, then the code and constants. */
EXTERN(vector_table)
ENTRY(reset_handler)
SECTIONS {
    .text : {
        KEEP(*(.vectors))
        *(.text*)
        . = ALIGN(4);
        *(.rodata*)
        . = ALIGN(4);
    } >rom
    .ARM.extab : { *(.ARM.extab*) } >rom
    .ARM.exidx : { *(.ARM.exidx*) } >rom
    . = ALIGN(4);
    _etext = .;

    /* RAM that a reset leaves alone: the requests main.c keeps across one (DFU, EOPB0). */
    .noinit (NOLOAD) : { *(.noinit*) } >ram
    . = ALIGN(4);
    /* Copied from flash at reset; .bss, cleared at reset, must follow it directly. */
    .data : {
        _data = .;
        *(.data*)
        . = ALIGN(4);
        _edata = .;
    } >ram AT >rom
    _data_loadaddr = LOADADDR(.data);
    .bss : {
        *(.bss*)
        *(COMMON)
        . = ALIGN(4);
        _ebss = .;
    } >ram
    /DISCARD/ : { *(.eh_frame) }
}
PROVIDE(_stack = ORIGIN(ram) + LENGTH(ram));

_model_arena = ORIGIN(arena);
_model_arena_end = ORIGIN(arena) + LENGTH(arena);
ASSERT(_ebss <= ORIGIN(ram) + LENGTH(ram) - 8192, "Keep at least 8 KiB for stack")
ASSERT(LOADADDR(.data) + SIZEOF(.data) <= ORIGIN(rom) + 128K, "The code leaves the 128 KiB zero-wait flash")
