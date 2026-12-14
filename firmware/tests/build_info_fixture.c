/* A stand-in for the generated build_info.c (tools/gen_build_info.py): longer than one
 * BUILD_INFO chunk, so test_bridge reads it in several replies. */
#include "build_info.h"

const char duck_build_info[] =
    "duck-onboard build-info 1\n"
    "version=1.2.3-dev\n"
    "commit=0123456789abcdef0123456789abcdef01234567\n"
    "dirty=yes 89abcdef01234567\n"
    "OPTION_00=value 0 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_01=value 1 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_02=value 2 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_03=value 3 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_04=value 4 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_05=value 5 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_06=value 6 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_07=value 7 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_08=value 8 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_09=value 9 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_10=value 10 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_11=value 11 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_12=value 12 for a text longer than one BUILD_INFO chunk\n"
    "OPTION_13=value 13 for a text longer than one BUILD_INFO chunk\n"
    "MODEL=policies/walk_ox1120_8000.onnx sha256=dfe9ed12aaaaaaaa\n";
const uint16_t duck_build_info_len = 1052u;
/* What tools/gen_build_info.py would write for that text, with TARGET=test-board. */
const uint8_t duck_build_version[3] = {1u, 2u, 3u};
const uint8_t duck_build_flags = 3u;
const uint8_t duck_build_commit[4] = {0x01u, 0x23u, 0x45u, 0x67u};
const char duck_build_board[16] = "test-board";
