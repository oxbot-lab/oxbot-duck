#ifndef DUCK_BUILD_INFO_H
#define DUCK_BUILD_INFO_H
/* Where this image came from (docs/protocol.md BUILD_INFO): text that tools/gen_build_info.py
 * writes at every build, before the compiler runs. It names the git commit, whether the tree
 * had uncommitted changes (with a fingerprint of them, untracked files included), every build
 * option, and the network and calibration files with their sha256. No time stamp: the same
 * sources and options still give the same image. The build directory keeps the same text as
 * build-info.txt. The host tests link tests/build_info_fixture.c instead. */
#include <stdint.h>

extern const char duck_build_info[];
extern const uint16_t duck_build_info_len;

/* The same facts in numbers, for INFO (docs/protocol.md INFO), written from that text. */
#define DUCK_BUILD_DEV 0x01u   /* version= ends in -dev: not a release */
#define DUCK_BUILD_DIRTY 0x02u /* dirty=yes: built with uncommitted changes */
extern const uint8_t duck_build_version[3]; /* version=: major, minor, patch */
extern const uint8_t duck_build_flags;      /* DUCK_BUILD_* */
extern const uint8_t duck_build_commit[4];  /* commit=: its first four bytes; zero outside git */
extern const char duck_build_board[16];     /* TARGET=: the board's name, zero-padded and ended */

#endif
