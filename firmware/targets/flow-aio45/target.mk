# FLOW AIO45 (target.h has its wiring). Read by CMakeLists.txt after the build
# options are checked.
#
# The chip: an AT32F435 with 1 MiB of flash. The part number picks the Artery
# library's device definitions (usb_link_at32.c, eopb0_at32.c).
TARGET_CHIP := at32f435
TARGET_ARTERY_PART := AT32F435RGT7
# Memory layout: walk-all needs EOPB0 tier 3, 320 KiB zero-wait flash and
# 320 KiB SRAM (build option EOPB0_TIER).
TARGET_LDSCRIPT := at32f435g-walk-all.ld
