#ifndef DUCK_SERVO_IO_H
#define DUCK_SERVO_IO_H
/* The walker's servo traffic on the board's half-duplex bus: the packets
 * duck_runtime/v5io.py sent through the bridge, now sent directly. */
#include "joints.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Sync read of present position and speed (addresses 56..59) of all joints. */
bool servo_read_joints(int32_t position[JOINT_COUNT], int32_t speed[JOINT_COUNT]);
/* Sync write of goal positions (address 42); the caller clamps to the windows. */
bool servo_write_goals(const uint16_t goals[JOINT_COUNT]);
/* The same with each servo's speed (address 46; 0 no limit). */
bool servo_write_goals_speed(const uint16_t goals[JOINT_COUNT], const uint16_t speed[JOINT_COUNT]);
/* Vendor ARM: run gains (KP 5, KD 10, mouth KP 10), goal = hold, torque on. speed (address 46,
 * 0.732 rpm per count) caps how fast each servo goes there; NULL or 0 is no limit, as every later
 * servo_write_goals sends. */
bool servo_arm(const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT]);
/* One servo's register, read or written with its status reply checked. */
bool servo_read_byte(uint8_t id, uint8_t address, uint8_t *value);
bool servo_write_byte(uint8_t id, uint8_t address, uint8_t value);
/* Broadcast torque off; sent, never physically verified. */
void servo_disarm(void);
/* SERVO_INFO (docs/protocol.md): a READ of addresses 56..70 for each joint, in
 * joint order, each given SERVO_INFO_TIMEOUT_MS, so all 15 take at most 30 ms.
 * The caller checks that the bus is free. Writes SERVO_INFO_SIZE bytes. */
#define SERVO_INFO_TIMEOUT_MS 2u
#define SERVO_INFO_SIZE (2u + 17u * JOINT_COUNT)
enum { SERVO_INFO_READ = 0, SERVO_INFO_NO_REPLY = 1, SERVO_INFO_BAD_REPLY = 2, SERVO_INFO_BUS_ERROR = 3 };
size_t servo_read_info(uint8_t out[SERVO_INFO_SIZE]);
/* Feetech packet: FF FF id len instruction params checksum. Returns its length. */
uint32_t servo_packet(uint8_t *out, uint8_t id, uint8_t instruction, const uint8_t *params, uint32_t count);

#endif
