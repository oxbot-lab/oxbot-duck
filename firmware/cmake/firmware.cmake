# The firmware image: build/<preset>/duck-onboard.{elf,bin,map}. The compiler and linker get
# exactly the flags, sources and link order the Makefile used (checked byte for byte against
# Makefile builds when this file was written, 2026-11-17).
if(CMAKE_C_FLAGS OR CMAKE_BUILD_TYPE)
  duck_fail("the firmware's flags are all in cmake/firmware.cmake: unset CFLAGS and CMAKE_BUILD_TYPE "
            "(got CMAKE_C_FLAGS='${CMAKE_C_FLAGS}', CMAKE_BUILD_TYPE='${CMAKE_BUILD_TYPE}')")
endif()

# Artery's AT32F435_437 firmware library (BSD 3-Clause): its headers for every register, and of its
# sources only the USB device stack. The start-up code, the linker script and the small functions
# over the registers are ours (src/drivers/at32_startup.c, at32_hw.c, targets/<TARGET>/*.ld).
set(ARTERY ${PROJECT_SOURCE_DIR}/deps/at32f435_437)
if(NOT EXISTS ${ARTERY}/libraries)
  duck_fail("deps/ is missing: run python3 scripts/fetch_deps.py first")
endif()

set(GEN ${CMAKE_BINARY_DIR}/generated)
duck_gen_joint_limits(${GEN}/joint_limits.c)
duck_gen_attitude(${GEN}/attitude_calibration.c)
# No network in the image: the walk model too comes from the external flash.
# Where the image comes from (include/build_info.h, docs/protocol.md BUILD_INFO): the options as
# resolved here, and before every build the git state and the input files' sha256
# (tools/gen_build_info.py). Its outputs change only when the text does.
set(_options "")
foreach(name EOPB0_TIER TARGET)
  string(APPEND _options "${name}=${${name}}\n")
endforeach()
string(APPEND _options "file:JOINT_CAL=${JOINT_CAL}\nfile:IMU_CAL=${IMU_CAL}\n")
file(CONFIGURE OUTPUT ${CMAKE_BINARY_DIR}/build-options.txt CONTENT "${_options}" @ONLY)
add_custom_target(build_info
  COMMAND ${PYTHON} tools/gen_build_info.py --options ${CMAKE_BINARY_DIR}/build-options.txt
          --out ${GEN}/build_info.c --text ${CMAKE_BINARY_DIR}/build-info.txt
  BYPRODUCTS ${GEN}/build_info.c ${CMAKE_BINARY_DIR}/build-info.txt
  WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} VERBATIM)
set(GEN_SRC ${GEN}/joint_limits.c ${GEN}/attitude_calibration.c ${GEN}/build_info.c)
add_custom_target(generated DEPENDS ${GEN}/joint_limits.c ${GEN}/attitude_calibration.c)
add_dependencies(generated build_info)

set(ARCH -mcpu=cortex-m4 -mthumb -mfloat-abi=hard -mfpu=fpv4-sp-d16 -mfp16-format=ieee)
# No FMA contraction: the controller reproduces the Radxa runtime's float32/double steps.
set(CFLAGS ${ARCH} -std=c11 -Os -g3 -ffreestanding -fno-builtin -fno-common -ffunction-sections -fdata-sections
    -ffp-contract=off -fno-math-errno -Wall -Wextra)
set(OWN_CFLAGS ${CFLAGS} -Werror)
set(DEFS DUCK_EOPB0_TIER=${EOPB0_TIER}u)
set(INCS ${PROJECT_SOURCE_DIR}/include ${TARGET_DIR} ${PROJECT_SOURCE_DIR}/freestanding)
# Only main.c and src/drivers/ see the chip's headers: nothing else can name a register.
set(ARTERY_DEFS ${DEFS} ${TARGET_ARTERY_PART} USE_STDPERIPH_DRIVER)
set(ARTERY_INCS ${PROJECT_SOURCE_DIR}/include/at32 ${PROJECT_SOURCE_DIR}/include ${TARGET_DIR} ${PROJECT_SOURCE_DIR}/freestanding
    ${ARTERY}/libraries/cmsis/cm4/core_support ${ARTERY}/libraries/cmsis/cm4/device_support
    ${ARTERY}/libraries/drivers/inc ${ARTERY}/middlewares/usb_drivers/inc)

# The link order is the order below: our sources, the generated ones, the Artery USB stack.
# Each source carries its own flags, the target none.
set(S ${PROJECT_SOURCE_DIR}/src)
# Hardware-independent controller code, also built natively by the host build.
set(CONTROL_SRC ${S}/control/joints.c ${S}/control/attitude.c ${S}/control/policy.c ${S}/control/duck_math.c
    ${S}/control/walker.c ${S}/protocol/status.c)
# The folders are by what the code is for (README "目录"); the order here is still the link order.
set(OWN_SRC ${S}/drivers/at32_startup.c ${S}/drivers/at32_hw.c ${S}/main.c ${S}/protocol/host.c ${S}/control/sound.c
    ${S}/storage/skill_models.c ${S}/storage/settings.c ${S}/storage/aux_port.c ${S}/storage/actions.c
    ${S}/drivers/board_aux.c ${S}/protocol/bridge.c ${S}/drivers/board.c ${S}/drivers/usb_link_at32.c ${S}/runtime.c
    ${S}/devices/imu.c ${S}/drivers/board_imu.c ${S}/devices/crsf.c ${S}/drivers/board_rc.c ${S}/drivers/uart_link.c
    ${S}/drivers/bt_link.c ${S}/drivers/uart_fifo.c ${S}/drivers/at32_clock.c ${S}/devices/servo_io.c ${S}/devices/audio.c
    ${S}/drivers/board_audio.c ${CONTROL_SRC} ${S}/drivers/eopb0_at32.c ${S}/storage/model_store.c
    ${S}/drivers/board_ext_flash.c ${S}/drivers/board_power.c ${S}/storage/calib.c)
set(ARTERY_SRC ${ARTERY}/libraries/drivers/src/at32f435_437_usb.c ${ARTERY}/middlewares/usb_drivers/src/usb_core.c
    ${ARTERY}/middlewares/usb_drivers/src/usbd_core.c ${ARTERY}/middlewares/usb_drivers/src/usbd_int.c
    ${ARTERY}/middlewares/usb_drivers/src/usbd_sdr.c)

foreach(f IN LISTS OWN_SRC GEN_SRC)
  if(f STREQUAL "${S}/main.c" OR f MATCHES "^${S}/drivers/")
    set_source_files_properties(${f} PROPERTIES COMPILE_DEFINITIONS "${ARTERY_DEFS}" INCLUDE_DIRECTORIES "${ARTERY_INCS}"
                                COMPILE_OPTIONS "${OWN_CFLAGS}")
  else()
    set_source_files_properties(${f} PROPERTIES COMPILE_DEFINITIONS "${DEFS}" INCLUDE_DIRECTORIES "${INCS}"
                                COMPILE_OPTIONS "${OWN_CFLAGS}")
  endif()
endforeach()
# The policy runs every cycle: optimise it for speed, not size.
set_source_files_properties(${S}/control/policy.c PROPERTIES COMPILE_OPTIONS "${OWN_CFLAGS};-O2")
set_source_files_properties(${ARTERY_SRC} PROPERTIES COMPILE_DEFINITIONS "${ARTERY_DEFS}" INCLUDE_DIRECTORIES "${ARTERY_INCS}"
                            COMPILE_OPTIONS "${CFLAGS}")

set(LDSCRIPT ${TARGET_DIR}/${TARGET_LDSCRIPT})
set(IMAGE duck-onboard)
set(CMAKE_C_LINK_EXECUTABLE "<CMAKE_C_COMPILER> <LINK_FLAGS> <OBJECTS> -lgcc -o <TARGET>")
add_executable(${IMAGE} ${OWN_SRC} ${GEN_SRC} ${ARTERY_SRC})
add_dependencies(${IMAGE} build_info)
set_target_properties(${IMAGE} PROPERTIES SUFFIX .elf RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR} LINK_DEPENDS ${LDSCRIPT})
target_link_options(${IMAGE} PRIVATE ${ARCH} -nostdlib -Wl,--gc-sections -Wl,--build-id=none
                    -Wl,-Map=${CMAKE_BINARY_DIR}/${IMAGE}.map "SHELL:-T ${LDSCRIPT}")
add_custom_command(TARGET ${IMAGE} POST_BUILD
  COMMAND ${CMAKE_SIZE} ${IMAGE}.elf
  COMMAND ${CMAKE_OBJCOPY} -O binary ${IMAGE}.elf ${IMAGE}.bin
  COMMAND shasum -a 256 ${IMAGE}.bin
  BYPRODUCTS ${CMAKE_BINARY_DIR}/${IMAGE}.bin
  WORKING_DIRECTORY ${CMAKE_BINARY_DIR} VERBATIM)
add_custom_target(firmware DEPENDS ${IMAGE})

# Flash over the AT32 ROM DFU loader. tools/flash.py first asks a running
# duck-onboard to restart into it (only while limp), so the BOOT button is
# needed only for other firmware; target dfu alone just enters DFU.
set(UV_SERIAL uv run --quiet --no-project --with pyserial python)
add_custom_target(flash COMMAND ${UV_SERIAL} tools/flash.py ${CMAKE_BINARY_DIR}/${IMAGE}.bin
                  DEPENDS ${IMAGE} WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} USES_TERMINAL VERBATIM)
add_custom_target(dfu COMMAND ${UV_SERIAL} tools/onboard.py dfu
                  WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} USES_TERMINAL VERBATIM)
