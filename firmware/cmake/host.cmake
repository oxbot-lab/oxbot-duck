# The Mac side (preset host, build/host): unit tests with ASan/UBSan (ctest), the STATUS check
# (build/host/harness, tools/check_status.py) and model files for the external flash. The generated C is built from the same options as the firmware.
set(GEN ${CMAKE_BINARY_DIR}/generated)
duck_gen_joint_limits(${GEN}/joint_limits.c)
duck_gen_attitude(${GEN}/attitude_calibration.c)
duck_export_model(${GEN}/walk_model_${WEIGHTS}.c ${MODEL} walk ${WEIGHTS} C)
# The walk model as a model file: test_model_store reads it to check the format against policy.c.
duck_export_model(${GEN}/walk_model_${WEIGHTS}.bin ${MODEL} walk ${WEIGHTS} IMAGE)
# The on-board calibration's test vectors: tools/make_joint_cal.py on a zero pose kept in tests/fixtures.
file(GLOB _fixtures ${PROJECT_SOURCE_DIR}/tests/fixtures/*)
add_custom_command(OUTPUT ${GEN}/calib_vectors.txt
  COMMAND ${PYTHON} tools/gen_calib_vectors.py --out ${GEN}/calib_vectors.txt
  DEPENDS ${PROJECT_SOURCE_DIR}/tools/gen_calib_vectors.py ${PROJECT_SOURCE_DIR}/tools/make_joint_cal.py ${_fixtures}
          ${PROJECT_SOURCE_DIR}/calibration/joint-calibration-20261102m.json
          ${PROJECT_SOURCE_DIR}/calibration/joint-calibration-20261027.json
          ${PROJECT_SOURCE_DIR}/calibration/aio45-imu-20261027-02.json
  WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} VERBATIM)

set(S ${PROJECT_SOURCE_DIR}/src)
set(T ${PROJECT_SOURCE_DIR}/tests)
# -ffp-contract=off as in the firmware: the tests compare exact float steps.
set(HOST_CFLAGS -std=c11 -O1 -g -Wall -Wextra -Werror -ffp-contract=off)
set(SANITIZERS -fsanitize=address,undefined -fno-omit-frame-pointer)
set(CONTROL ${S}/control/joints.c ${S}/control/attitude.c ${S}/control/policy.c ${S}/control/duck_math.c
    ${S}/control/walker.c ${S}/protocol/status.c
    ${GEN}/joint_limits.c ${GEN}/attitude_calibration.c ${GEN}/walk_model_${WEIGHTS}.c)
# test_uart_link, test_bt_link, test_audio and test_at32_hw build against the board's wiring table and
# Artery's register definitions (src/drivers/at32_hw.h), with the peripherals as plain memory.
set(ARTERY ${PROJECT_SOURCE_DIR}/deps/at32f435_437/libraries)
set(BOARD_INCS ${TARGET_DIR} ${PROJECT_SOURCE_DIR}/include/at32 ${ARTERY}/cmsis/cm4/core_support
    ${ARTERY}/cmsis/cm4/device_support ${ARTERY}/drivers/inc)
set(BOARD_DEFS ${TARGET_ARTERY_PART} USE_STDPERIPH_DRIVER)
enable_testing()

# duck_test(<name> [PEDANTIC] [NO_SANITIZERS] [NO_TEST] SOURCES ... [DEFS ...] [INCS ...] [LIBM])
function(duck_test name)
  cmake_parse_arguments(A "PEDANTIC;NO_SANITIZERS;NO_TEST;LIBM" "" "SOURCES;DEFS;INCS" ${ARGN})
  add_executable(${name} ${A_SOURCES})
  set_target_properties(${name} PROPERTIES RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR})
  target_compile_options(${name} PRIVATE ${HOST_CFLAGS})
  if(A_PEDANTIC)
    target_compile_options(${name} PRIVATE -pedantic)
  endif()
  if(NOT A_NO_SANITIZERS)
    target_compile_options(${name} PRIVATE ${SANITIZERS})
    target_link_options(${name} PRIVATE ${SANITIZERS})
  endif()
  target_compile_definitions(${name} PRIVATE ${A_DEFS})
  target_include_directories(${name} PRIVATE ${PROJECT_SOURCE_DIR}/include ${A_INCS})
  if(A_LIBM)
    target_link_libraries(${name} PRIVATE m)
  endif()
  if(NOT A_NO_TEST)
    add_test(NAME ${name} COMMAND ${name})
  endif()
endfunction()

duck_test(test_imu PEDANTIC SOURCES ${S}/devices/imu.c ${T}/test_imu.c)
duck_test(test_model_store PEDANTIC LIBM DEFS WALK_IMAGE="${GEN}/walk_model_${WEIGHTS}.bin"
          SOURCES ${S}/storage/model_store.c ${S}/control/policy.c ${S}/control/duck_math.c ${GEN}/walk_model_${WEIGHTS}.c ${T}/test_model_store.c)
# The model file is read at run time, not compiled in: build it with the test.
add_custom_target(walk_model_image DEPENDS ${GEN}/walk_model_${WEIGHTS}.bin)
add_dependencies(test_model_store walk_model_image)
duck_test(test_crsf PEDANTIC SOURCES ${S}/devices/crsf.c ${T}/test_crsf.c)
duck_test(test_bridge PEDANTIC SOURCES ${S}/protocol/bridge.c ${S}/control/joints.c ${T}/joint_limits_fixture.c
          ${T}/build_info_fixture.c ${T}/test_bridge.c)
duck_test(test_bus_direction PEDANTIC SOURCES ${T}/test_bus_direction.c)
duck_test(test_uart_link PEDANTIC DEFS ${BOARD_DEFS} INCS ${BOARD_INCS} SOURCES ${T}/test_uart_link.c)
duck_test(test_bt_link PEDANTIC DEFS ${BOARD_DEFS} INCS ${BOARD_INCS}
          SOURCES ${S}/protocol/bridge.c ${S}/control/joints.c ${T}/joint_limits_fixture.c ${T}/build_info_fixture.c
                  ${T}/test_bt_link.c)
# The small functions over the registers, and the registers' places and bits against Artery's headers.
duck_test(test_at32_hw PEDANTIC DEFS ${BOARD_DEFS} INCS ${BOARD_INCS} SOURCES ${T}/test_at32_hw.c)
duck_test(test_audio PEDANTIC DEFS ${BOARD_DEFS} INCS ${BOARD_INCS} SOURCES ${S}/devices/audio.c ${T}/test_audio.c)
duck_test(test_servo_info PEDANTIC SOURCES ${S}/control/joints.c ${T}/joint_limits_fixture.c ${T}/test_servo_info.c)
duck_test(test_math LIBM SOURCES ${S}/control/duck_math.c ${T}/test_math.c)
duck_test(test_policy LIBM SOURCES ${CONTROL} ${T}/test_policy.c)
duck_test(test_calib PEDANTIC LIBM DEFS CALIB_VECTORS="${GEN}/calib_vectors.txt"
          SOURCES ${S}/storage/calib.c ${S}/storage/model_store.c ${CONTROL} ${T}/test_calib.c)
add_custom_target(calib_vectors DEPENDS ${GEN}/calib_vectors.txt)
add_dependencies(test_calib calib_vectors)
duck_test(test_walker LIBM SOURCES ${CONTROL} ${T}/test_walker.c)
# The three endpoints as main.c wires them, the real parts behind them and a scripted board.
duck_test(test_host PEDANTIC LIBM
          SOURCES ${S}/protocol/host.c ${S}/control/sound.c ${S}/protocol/bridge.c ${S}/storage/skill_models.c
                  ${S}/storage/settings.c ${S}/storage/aux_port.c ${S}/storage/model_store.c ${S}/storage/actions.c
                  ${S}/storage/calib.c ${S}/devices/crsf.c ${S}/devices/audio.c ${CONTROL}
                  ${T}/build_info_fixture.c ${T}/test_host.c)

# The models in the external flash with a real model file: the walk model the arena keeps,
# a skill's read over it and the walk model back, uploads to the walk slot.
duck_test(test_skill_models PEDANTIC LIBM DEFS WALK_IMAGE="${GEN}/walk_model_${WEIGHTS}.bin"
          SOURCES ${S}/storage/skill_models.c ${S}/storage/model_store.c ${S}/storage/actions.c ${CONTROL}
                  ${T}/test_skill_models.c)
add_dependencies(test_skill_models walk_model_image)

# The STATUS payload from the C packer, decoded by tools/onboard.py, INFO's reply from the bridge
# core, decoded by tools/servo_bridge.py , and MODELS, CONTROLS, AUX_PORT and CALIBRATE from
# test_host replies: firmware -> Python here; Python -> the configurator's decoders by
# tools/gen_web_vectors.py, in its own repository.
duck_test(harness NO_TEST LIBM SOURCES ${CONTROL} ${S}/protocol/bridge.c ${T}/build_info_fixture.c ${T}/harness.c)
add_test(NAME status_check COMMAND ${PYTHON} tools/check_status.py $<TARGET_FILE:harness> $<TARGET_FILE:test_host>
         WORKING_DIRECTORY ${PROJECT_SOURCE_DIR})

# Model files for the external flash's slots, in build/models/, each
# named after its ONNX: target models writes every default network (CMakeLists.txt: PICK_MODEL,
# ROLL_MODEL, GETUP_MODEL, SIT_MODEL, EXPRESSIVE_MODEL, SHY_MODEL, and MODEL for the walk slot);
# pick-model .. walk-model one each. tools/onboard.py model upload puts the walk model in slot 0 and an
# action in the first empty slot, or the one given.
set(MODELS_DIR ${PROJECT_SOURCE_DIR}/build/models)
set(_all_models "")
foreach(_slot pick roll getup sit expressive shy walk)
  string(TOUPPER ${_slot} _var)
  set(_onnx "${${_var}_MODEL}")
  if(_slot STREQUAL "walk")
    set(_onnx "${MODEL}")
  endif()
  if(_onnx STREQUAL "")
    add_custom_target(${_slot}-model COMMAND ${CMAKE_COMMAND} -E echo "${_slot}-model needs -D${_var}_MODEL=<an oxduck_rl network>"
                      COMMAND ${CMAKE_COMMAND} -E false VERBATIM)
    continue()
  endif()
  get_filename_component(_name ${_onnx} NAME_WE)
  duck_export_model(${MODELS_DIR}/${_name}-int8-g32.bin ${_onnx} ${_slot} int8-g32 IMAGE LABEL "${_slot} ${_name}")
  add_custom_target(${_slot}-model DEPENDS ${MODELS_DIR}/${_name}-int8-g32.bin)
  list(APPEND _all_models ${MODELS_DIR}/${_name}-int8-g32.bin)
endforeach()
add_custom_target(models DEPENDS ${_all_models})

add_custom_target(fetch COMMAND ${PYTHON} scripts/fetch_deps.py WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} USES_TERMINAL VERBATIM)
