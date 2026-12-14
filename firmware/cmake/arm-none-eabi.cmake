# 交叉编译到板上的 AT32F435（Cortex-M4F）。这里只指定工具；编译参数全在 cmake/firmware.cmake。
set(CMAKE_SYSTEM_NAME Generic)
set(CMAKE_SYSTEM_PROCESSOR arm)
set(DUCK_PREFIX arm-none-eabi- CACHE STRING "交叉工具链前缀")
set(CMAKE_C_COMPILER ${DUCK_PREFIX}gcc)
set(CMAKE_OBJCOPY ${DUCK_PREFIX}objcopy CACHE FILEPATH "")
set(CMAKE_SIZE ${DUCK_PREFIX}size CACHE FILEPATH "")
# 裸机没有可以运行的程序，CMake 检查编译器时只编库
set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)
set(CMAKE_C_FLAGS_INIT "")
