/* FLOW AIO45 上自己走路的机器鸭：启动、把板子的驱动接到不碰硬件的逻辑上、主循环。
 * 走路状态机（src/control/walker.c）按板载 ELRS 接收机、IMU 和 DRIVE 驱动舵机总线；
 * USB、接 Radxa 的 UART7、接蓝牙芯片（手机）的 UART1 是上位机的三个口
 * （src/protocol/host.c，docs/protocol.md）；模型和标定放在片外 Flash 里（src/storage/）。
 * 这里只接线，不决定哪条命令做什么。 */
#include "attitude.h"
#include "aux_port.h"
#include "board.h"
#include "board_config.h"
#include "board_power.h"
#include "bt_link.h"
#include "calib.h"
#include "eopb0.h"
#include "host.h"
#include "model_store.h"
#include "actions.h"
#include "policy.h"
#include "servo_io.h"
#include "settings.h"
#include "skill_models.h"
#include "sound.h"
#include "status.h"
#include "uart_link.h"
#include "usb_link.h"
#include "walker.h"
#include "drivers/at32_hw.h"

/* 固件只有一种。镜像里没有模型：走路模型从片外 Flash 读进
 * SRAM 的缓冲区，平时就放在那里；啄地、前滚翻、坐站、表情、起身的模型用的时候读进来盖掉它
 * ，做完再把走路模型读回来。 */
#define DFU_REQUEST 0x44465521u /* "DFU!" */
#define ROM_LOADER 0x1fff0000u
#define DFU_REPLY_GRACE_MS 100u
#define DFU_DISCONNECT_MS 200u
#define EOPB0 MMIO16(0x1fffc010u)
/* AT32 的看门狗（寄存器排法和 STM32 的 IWDG 一样），时钟是约 40 kHz 的 LICK。 */
#define WDT_CMD MMIO32(0x40003000u)
#define WDT_DIV MMIO32(0x40003004u)
#define WDT_RLD MMIO32(0x40003008u)
#define WDT_STS MMIO32(0x4000300cu)
#define CRM_CTRLSTS MMIO32(0x40023800u + 0x74u) /* bit 0 是 LICKEN，bit 1 是 LICKSTBL */

/* 软件复位进 ROM 引导程序以后还在：启动代码不清它。 */
static volatile uint32_t dfu_request __attribute__((section(".noinit")));

static walker_t walker;

static void jump_to_rom_loader_if_requested(void)
{
    if (dfu_request != DFU_REQUEST) { return; }
    dfu_request = 0u;
    /* 刚复位完：时钟、外设、中断都还没设。 */
    const volatile uint32_t *rom = (const volatile uint32_t *)ROM_LOADER;
    __asm__ volatile("msr msp, %0" : : "r"(rom[0]) : "memory");
    ((void (*)(void))rom[1])();
    for (;;) { }
}

static void watchdog_start(void)
{
    /* 约 0.5 秒（LICK / 32，重装值 625）。主循环卡住就复位芯片，启动时会广播断力。 */
    CRM_CTRLSTS |= 1u;
    for (uint32_t n = 0; n < 1000000u && !(CRM_CTRLSTS & 2u); ++n) { }
    WDT_CMD = 0xccccu;
    WDT_CMD = 0x5555u;
    WDT_DIV = 3u;
    WDT_RLD = 625u;
    for (uint32_t n = 0; n < 1000000u && (WDT_STS & 3u); ++n) { }
    WDT_CMD = 0xaaaau;
}
static void watchdog_kick(void) { WDT_CMD = 0xaaaau; }
/* 片外 Flash 为了保存而擦一个扇区的时候（标定记录从头写起：一般 45 ms，最多 400 ms，只在
 * 松力时）：主循环没在转，所以存储自己喂看门狗。等多久由存储自己的时限管着。 */
static void flash_waiting(void *user) { (void)user; watchdog_kick(); }

/* 板子上的 walker_io_t */
static bool io_read_rc(void *user, uint16_t us[WALKER_CHANNELS], uint32_t *age_ms)
{
    (void)user;
    uint16_t raw[WALKER_CHANNELS];
    if (!board_rc_channels(raw, age_ms)) { return false; }
    for (unsigned i = 0; i < WALKER_CHANNELS; ++i) { us[i] = walker_crsf_to_us(raw[i]); }
    return true;
}
static bool io_read_joints(void *user, int32_t p[JOINT_COUNT], int32_t s[JOINT_COUNT])
{ (void)user; return servo_read_joints(p, s); }
static bool io_read_board_voltage(void *user, uint16_t *mv) { (void)user; return board_power_voltage_mv(mv); }
static bool io_read_imu(void *user, int16_t a[3], int16_t g[3]) { (void)user; return board_imu_sample(a, g); }
static bool io_arm(void *user, const uint16_t hold[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ (void)user; return servo_arm(hold, speed); }
static bool io_read_register(void *user, uint8_t id, uint8_t address, uint8_t *value)
{ (void)user; return servo_read_byte(id, address, value); }
static bool io_write_register(void *user, uint8_t id, uint8_t address, uint8_t value)
{ (void)user; return servo_write_byte(id, address, value); }
static bool io_write(void *user, const uint16_t goals[JOINT_COUNT]) { (void)user; return servo_write_goals(goals); }
static bool io_write_speed(void *user, const uint16_t goals[JOINT_COUNT], const uint16_t speed[JOINT_COUNT])
{ (void)user; return servo_write_goals_speed(goals, speed); }
static void io_disarm(void *user) { (void)user; servo_disarm(); }
static uint32_t io_millis(void *user) { (void)user; return board_millis(); }
static uint32_t io_cycles(void *user) { (void)user; return DWT_CYCCNT; }

#ifndef DUCK_EOPB0_TIER
#define DUCK_EOPB0_TIER 0u
#endif
/* 第 0 档：零等待区 128 KiB 放程序；SRAM 512 KiB，其中 448 KiB 是模型缓冲区，
 * 所有模型都在里面算，走路模型也是（编译开关 EOPB0_TIER）。 */
#define ARENA_EOPB0_TIER DUCK_EOPB0_TIER
extern uint8_t _model_arena[], _model_arena_end[];
/* 改完 EOPB0 的那次复位以后还在（eopb0.h）。 */
static volatile uint32_t eopb0_attempt __attribute__((section(".noinit")));
static uint8_t eopb0_result;

/* 模型缓冲区（src/storage/skill_models.c）就是 EOPB0 这一档多出来的那段 SRAM。 */
static void prepare_models_at_boot(const ext_flash_io_t *io)
{
    eopb0_result = (uint8_t)eopb0_ensure(ARENA_EOPB0_TIER, &eopb0_attempt); /* 改了以后会复位 */
    /* 这一档的 SRAM 够到缓冲区的末尾，缓冲区才存在；不够就一个字节都不碰它。 */
    const bool arena = (uint32_t)(_model_arena_end - (uint8_t *)0x20000000u) <= eopb0_sram_bytes(eopb0_tier());
    skill_models_boot(io, arena ? _model_arena : NULL, (size_t)(_model_arena_end - _model_arena),
                      BOARD_CPU_HZ / 1000000u); /* DWT 数的是 CPU 周期 */
}

/* 板上标定，存在片外 Flash 里设置下面的那个扇区。采样和保存只在走路状态机松力、
 * 没有上位机持有租约时做。 */
static calib_t calib;
static bool calib_read_joints(void *user, int32_t position[JOINT_COUNT])
{
    (void)user;
    int32_t speed[JOINT_COUNT];
    return servo_read_joints(position, speed);
}
static bool calib_read_imu(void *user, int16_t a[3], int16_t g[3], uint32_t *sequence)
{ (void)user; return board_imu_latest(a, g, sequence); }
static int calib_save(void *user, const uint8_t *record, size_t len)
{ (void)user; return (int)model_store_calib_save(skill_models_store(), record, len); }
/* 保存或恢复出厂换了正在用的标定（松力时）：走路状态机重新载入关节表，显示用的姿态滤波
 * 重新开始。 */
static void calib_applied(void *user)
{
    (void)user;
    walker.ready = joints_load(walker.cal);
    attitude_reset(&walker.limp_att);
}

/* 在看门狗和走路状态机之前：用了一半以上的扇区在这里擦，最多 0.4 秒。 */
static void prepare_calibration_at_boot(void)
{
    const calib_io_t io = {
        .user = NULL, .busy = host_bus_taken, .read_joints = calib_read_joints, .read_imu = calib_read_imu,
        .save = calib_save, .applied = calib_applied
    };
    calib_init(&calib, &io);
    static uint8_t page[EXT_FLASH_PAGE];
    uint8_t found = MODEL_CALIB_NONE;
    const model_result_t r = model_store_calib_load(skill_models_store(), page, &found);
    calib_boot(&calib, (int)r, found, page);
}

/* 板子上的 host_io_t：三个口各自收发字节的通道，和它们的请求能碰到的东西。 */
static const host_port_t usb_port = {
    usb_link_epoch, usb_link_poll, BRIDGE_DIAG_USB_SESSION_CHANGED,
    usb_link_emit, usb_link_read_byte, usb_link_tx_free, usb_link_take_reset
};
/* 收发舵机包期间串口由中断照看，那里不用轮询 USB。 */
static const host_port_t radxa_port = {
    uart_link_epoch, NULL, BRIDGE_DIAG_UART_SESSION_CHANGED,
    uart_link_emit, uart_link_read_byte, uart_link_tx_free, uart_link_take_reset
};
static const host_port_t phone_port = {
    bt_link_epoch, NULL, BRIDGE_DIAG_UART_SESSION_CHANGED,
    bt_link_emit, bt_link_read_byte, bt_link_tx_free, bt_link_take_reset
};

static void board_status(status_board_t *board)
{
    board->now_ms = board_millis();
    board->eopb0 = EOPB0;
    board->cpu_mhz = (uint16_t)(BOARD_CPU_HZ / 1000000u);
    board->eopb0_result = eopb0_result;
    board->calibration = calib_status_flags(&calib);
    skill_models_status(board);
}

/* GPS 插座设成语音板时，开机再把 audio_board 填上。 */
static host_io_t host_io = {
    .millis = board_millis, .exchange = board_exchange, .torque_off = board_torque_off,
    .bus_diagnostics = board_diagnostics, .bus_trace = board_trace, .imu = board_imu, .rc = board_rc,
    .servo_info = servo_read_info,
#if BOARD_RC
    .rc_send = board_rc_send,
#endif
    .status = board_status,
};

int main(void)
{
    jump_to_rom_loader_if_requested();
    board_init();
    /* 看门狗或者别的复位以后，舵机可能还上着力。 */
    servo_disarm();
    board_power_init();
    ext_flash_io_t ext_io;
    board_ext_flash_init(&ext_io);
    ext_io.waiting = flash_waiting;
    prepare_models_at_boot(&ext_io);
    /* 板子的设置（GPS 插座、自动配音）：写满了的设置扇区在这里擦，最多 0.4 秒。 */
    settings_boot(skill_models_store());
    prepare_calibration_at_boot();
    /* 每个动作的设置（开关、配音），存在标定下面的那个扇区：用了一半以上的话也在这里擦，
     * 最多 0.4 秒。哪个位置装着哪个模型，skill_models_attach 再交给它。 */
    actions_boot(skill_models_store());
    /* GPS 插座的 UART7 到下次开机之前给谁用：语音板（第一次 SOUND 时才启动它的
     * 驱动）、电脑（下面启动这条通道），或者不用。 */
    const aux_port_t aux = aux_port_boot();
    const bool audio = aux.role == AUX_PORT_AUDIO;
    host_io.audio_board = audio;
    /* 配音只看走路状态机；没有语音板时什么都不发。 */
    const sound_io_t sound_io = {
        .millis = board_millis, .usb_open = usb_link_open,
        .audio_send = audio ? board_audio_send : NULL, .audio_take = audio ? board_audio_take : NULL
    };
    sound_init(&sound_io, &walker);
    board_serial(host_io.serial);
    host_io.reset_flags = board_reset_flags(); /* 上面 board_init 读好的 */
    host_init(&host_io, &usb_port, &radxa_port, &phone_port, &walker, &calib);
    if (aux.role == AUX_PORT_COMPUTER) { uart_link_init(aux.baud); }
    usb_link_init();
    board_imu_init();
    board_rc_init();
    bt_link_init();
    const walker_io_t io = {
        .user = NULL, .read_rc = io_read_rc, .read_app = host_read_app, .read_joints = io_read_joints,
        .read_board_voltage = io_read_board_voltage,
        .read_imu = io_read_imu, .arm = io_arm, .read_register = io_read_register,
        .write_register = io_write_register, .write_goals = io_write, .write_goals_speed = io_write_speed,
        .disarm = io_disarm, .bus_free = host_bus_free,
        .millis = io_millis, .cycles = io_cycles, .prepare_model = skill_models_prepare
    };
    /* 走路模型和别的模型一样来自片外 Flash：skill_models_attach 把开机时检查通过
     * 的那个交给走路状态机，没有就不给。 */
    walker_init(&walker, &io, true);
    skill_models_attach(&walker);
    watchdog_start();

    for (;;) {
        watchdog_kick();
        usb_link_poll();
        host_tick();
        board_imu_poll();
        board_rc_poll();
        host_read();
        (void)walker_service(&walker, board_millis());
        board_power_observe_bus(walker.servo_io_failed, board_millis());
        sound_poll();
        skill_models_poll();
        calib_poll(&calib, board_millis());
        uint32_t dfu_requested_ms;
        /* 收下 BOOTLOADER 时走路状态机松着力，之后也不会站起（host_bus_free）：等它只是保险。 */
        if (host_dfu_requested(&dfu_requested_ms) && board_millis() - dfu_requested_ms >= DFU_REPLY_GRACE_MS &&
            !walker_owns_bus(&walker)) {
            servo_disarm();
            /* 让主机先看到虚拟串口设备消失，ROM 引导程序再枚举；不然主机可能把引导程序
             * 当成原来的设备。 */
            usb_link_disconnect();
            const uint32_t t0 = board_millis();
            while (board_millis() - t0 < DFU_DISCONNECT_MS) { watchdog_kick(); }
            dfu_request = DFU_REQUEST;
            at32_system_reset();
        }
    }
}
