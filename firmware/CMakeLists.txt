cmake_minimum_required(VERSION 3.25)
project(duck_onboard LANGUAGES C)

# Two builds from one tree (CMakePresets.json):
#   with the cmake/arm-none-eabi.cmake toolchain → the firmware image (cmake/firmware.cmake);
#   without one → the Mac's unit tests and the tools (cmake/host.cmake).
# Every option keeps the name it had in the Makefile; pass them with -D.

set(PYTHON python3 CACHE STRING "Python for the generators that need only the standard library")
# The generators need numpy and onnx; uv provides them without a project venv.
set(UVPY uv run --quiet --no-project --with numpy --with onnx python)

function(duck_option name default doc)
  set(${name} "${default}" CACHE STRING "${doc}")
endfunction()
function(duck_fail)
  string(JOIN "" msg ${ARGN})
  message(FATAL_ERROR "${msg}")
endfunction()
function(duck_one_of name)
  if(NOT "${${name}}" IN_LIST ARGN)
    string(JOIN " " allowed ${ARGN})
    duck_fail("${name} must be one of: ${allowed}")
  endif()
endfunction()
function(duck_int_range name lo hi)
  if(NOT "${${name}}" MATCHES "^[0-9]+$" OR ${name} LESS ${lo} OR ${name} GREATER ${hi})
    duck_fail("${name} must be ${lo}..${hi}")
  endif()
endfunction()
# CMake compares valid numbers as doubles, like the Makefile's awk.
function(duck_real_range name lo hi what)
  if(NOT "${${name}}" MATCHES "^[0-9]*\\.?[0-9]+$" OR ${name} LESS ${lo} OR ${name} GREATER ${hi})
    duck_fail("${what}")
  endif()
endfunction()

# Walking policy for the 28-degree STAND pose, installed in external flash slot 0.
duck_option(MODEL policies/walk_ox1120_8000.onnx "walk network, slot 0")
# Default action slots, in installation order. Model parameters are in tools/export_model.py.
duck_option(PICK_MODEL policies/pick_ox1120_7500.onnx "pick network, slot 1 by default")
duck_option(ROLL_MODEL policies/roll_ox1119_8000.onnx "forward-roll network, slot 2 by default")
duck_option(GETUP_MODEL policies/getup_ox1123_5750.onnx "getup network, slot 3 by default")
duck_option(SIT_MODEL policies/sit_ox1119_4999.onnx "sit-stand network, slot 4 by default")
duck_option(EXPRESSIVE_MODEL policies/excited_ox1120_2250.onnx "expressive-motion network (Excited), slot 5 by default")
duck_option(SHY_MODEL policies/shy_ox1120_2750.onnx "expressive-motion network (Shy), slot 6 by default")

# Reject obsolete cached options so the build always matches the supported board configuration.
set(_fixed
  MOTION walk-all  SIT_SCALE 1.0  SIT_SPLIT 1
  POSE oxduck  SMOOTH 1  WALK_SPLIT 1  KP 5  KD 10  PICK_SLOT pick  GETUP_SWITCH sit  EXPRESSIVE 1
  EXPRESSIVE_STEPS 150  AUTO_GETUP 1  PICK_RUN_STEPS 180  VX_LIMIT 1  VX_FWD 0.2  VX_BACK 0.18
  GRAVITY_TAU 0.3  STAND_HIP 0.4886921905584123  STAND_KNEE 0.0049  STAND_ANKLE 0.4837921905584123
  KICK_STEPS 100)
while(_fixed)
  list(POP_FRONT _fixed _name _value)
  if(DEFINED ${_name} AND NOT "${${_name}}" STREQUAL "${_value}")
    duck_fail("${_name}=${${_name}} was removed: the firmware is fixed to ${_name}=${_value}. "
              "A build directory that cached another value "
              "must be deleted and configured again")
  endif()
endwhile()
if(DEFINED KICK_MODEL AND NOT KICK_MODEL STREQUAL "")
  duck_fail("KICK_MODEL: ball kick is not a supported build option")
endif()

duck_option(WEIGHTS fp16 "fp16, int8-row or int8-g32")
duck_one_of(WEIGHTS fp16 int8-row int8-g32)
duck_option(EOPB0_TIER 0 "0..7")
duck_int_range(EOPB0_TIER 0 7)
if(DEFINED AUDIO)
  message(WARNING "AUDIO=${AUDIO} is no longer a build option: there is one firmware, and what the "
                  "GPS connector is for is a setting on the board (tools/onboard.py aux)")
  unset(AUDIO CACHE)
  unset(AUDIO)
endif()
duck_option(JOINT_CAL calibration/joint-calibration-2048.json "joint calibration (scripts/gen_joint_limits.py)")
duck_option(IMU_CAL calibration/aio45-imu-nominal.json "IMU calibration (tools/gen_calibration.py)")
if(IMU_CAL STREQUAL "calibration/aio45-imu-20261027-02.json")
  message(WARNING "IMU_CAL=${IMU_CAL}: a board-specific calibration instead of the nominal mounting. If this "
                  "build directory only cached the old default, delete it and configure again to get the "
                  "design mounting")
endif()
if(DEFINED STAND_BIAS)
  message(WARNING "STAND_BIAS=${STAND_BIAS} is no longer a build option: the firmware has no stand "
                  "bias. A duck that needed one has its IMU calibrated again in the zero-pose jig")
  unset(STAND_BIAS CACHE)
  unset(STAND_BIAS)
endif()

file(GLOB _target_mks RELATIVE ${PROJECT_SOURCE_DIR}/targets ${PROJECT_SOURCE_DIR}/targets/*/target.mk)
list(TRANSFORM _target_mks REPLACE "/target.mk$" "")
duck_option(TARGET flow-aio45 "board, a directory under targets/")
duck_one_of(TARGET ${_target_mks})
set(TARGET_DIR ${PROJECT_SOURCE_DIR}/targets/${TARGET})
file(STRINGS ${TARGET_DIR}/target.mk _target_lines REGEX "^[A-Z_]+ *:= *")
foreach(_line IN LISTS _target_lines)
  string(REGEX MATCH "^([A-Z_]+) *:= *(.*)$" _ ${_line})
  set(${CMAKE_MATCH_1} "${CMAKE_MATCH_2}")
endforeach()
# The chip code exists for the AT32F435 only: all of src/drivers/ (the registers by Artery's
# headers in at32_hw.h, the start-up, the clock tree, USB, EOPB0, the DMA in board_ext_flash.c),
# the watchdog in main.c, and ARCH and the library in cmake/firmware.cmake. A board on another
# chip needs that split out first.
if(NOT TARGET_CHIP STREQUAL "at32f435")
  duck_fail("targets/${TARGET}/target.mk: TARGET_CHIP is ${TARGET_CHIP}, only the AT32F435 chip code exists")
endif()

# Generated C (and model files): the commands run from the project root with the paths as given,
# so the generated text is what the Makefile wrote.
function(duck_abs out path)
  get_filename_component(abs "${path}" ABSOLUTE BASE_DIR ${PROJECT_SOURCE_DIR})
  set(${out} ${abs} PARENT_SCOPE)
endfunction()
function(duck_gen_joint_limits out)
  duck_abs(cal ${JOINT_CAL})
  add_custom_command(OUTPUT ${out}
    COMMAND ${PYTHON} scripts/gen_joint_limits.py ${JOINT_CAL} --out ${out}
    DEPENDS ${cal} ${PROJECT_SOURCE_DIR}/scripts/gen_joint_limits.py
    WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} VERBATIM)
endfunction()
function(duck_gen_attitude out)
  duck_abs(imu ${IMU_CAL})
  add_custom_command(OUTPUT ${out}
    COMMAND ${PYTHON} tools/gen_calibration.py --imu ${IMU_CAL} --gravity-tau 0.3 --out ${out}
    DEPENDS ${imu} ${PROJECT_SOURCE_DIR}/tools/gen_calibration.py
    WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} VERBATIM)
endfunction()
# duck_export_model(<output> <onnx> <name> <weights> C|IMAGE [LABEL <label>])
function(duck_export_model out onnx name weights kind)
  cmake_parse_arguments(A "" "LABEL" "" ${ARGN})
  duck_abs(src ${onnx})
  if(kind STREQUAL "C")
    set(dest --out ${out})
  else()
    set(dest --image ${out})
  endif()
  if(A_LABEL)
    set(label --label ${A_LABEL})
  endif()
  add_custom_command(OUTPUT ${out}
    COMMAND ${UVPY} tools/export_model.py ${onnx} --name ${name} --weights ${weights} ${label} ${dest}
    DEPENDS ${src} ${PROJECT_SOURCE_DIR}/tools/export_model.py
    WORKING_DIRECTORY ${PROJECT_SOURCE_DIR} VERBATIM)
endfunction()

if(CMAKE_CROSSCOMPILING)
  include(cmake/firmware.cmake)
else()
  include(cmake/host.cmake)
endif()
