#include "host.h"

#include "actions.h"
#include "aux_port.h"
#include "board.h" /* 只用 board_link_t：板子的函数经 host_io_t 传进来 */
#include "crsf.h"
#include "servo_io.h"
#include "skill_models.h"
#include "sound.h"

#include <string.h>

/* 三个口能发的请求一样：不同的只有各自收发字节的通道。 */
typedef struct {
    bridge_t *bridge; /* 单独放，免得带初值的口把它带进 .data 在 Flash 里的那份 */
    board_link_t link;
    bool (*emit)(void *user, const uint8_t *bytes, size_t len);
    bool (*read_byte)(uint8_t *byte);
    size_t (*tx_free)(void);
    bool (*take_reset)(void);
} host_endpoint_t;

#define ENDPOINTS 3u
static bridge_t bridges[ENDPOINTS];
/* USB、GPS 插座的 UART7 上的电脑、经蓝牙芯片连的手机。 */
static host_endpoint_t endpoints[ENDPOINTS] = {
    {.bridge = &bridges[0]},
    {.bridge = &bridges[1]},
    {.bridge = &bridges[2]},
};
static host_io_t io;
static walker_t *walker;
static calib_t *calib;
static bool dfu_pending;
static uint32_t dfu_requested_ms;

static bool leased(void)
{
    for (unsigned i = 0u; i < ENDPOINTS; ++i) {
        if (bridges[i].armed) { return true; }
    }
    return false;
}
/* 走路状态机能不能用舵机总线（walker_io_t.bus_free）：没有口持有租约，也没有收下 BOOTLOADER。
 * 回了 OK 就一定重启：重启前那 0.1 秒里拨开关也不站起（停止原因 11），不然 main.c 要等它停下才
 * 重启，可能是很久以后。 */
bool host_bus_free(void *user)
{
    (void)user;
    return !leased() && !dfu_pending;
}
/* 别的口持有租约：租约结束之前舵机总线归那个口。 */
static bool leased_elsewhere(const host_endpoint_t *host)
{
    for (unsigned i = 0u; i < ENDPOINTS; ++i) {
        if (&endpoints[i] != host && bridges[i].armed) { return true; }
    }
    return false;
}

/* SOUND 里存东西的子命令（sound.h）：存自动配音、连接播报、动作配音。 */
static bool sound_saves(const uint8_t *request, size_t len)
{
    return (len == 3u && request[0] == SOUND_SETTINGS_SAVE) || (len == 2u && request[0] == SOUND_LINKS_SAVE) ||
           (len == 1u + MOTION_CUES_BYTES && request[0] == SOUND_CUES_SAVE);
}

/* 一条请求要舵机总线怎样（docs/protocol.md 第 5 节那张表）。别的地方不再查：bridge.c 在请求的长度
 * 之后、命令自己的检查之前问 host_taken。 */
enum {
    NEED_LIMP = 1u,           /* 走路状态机没占着（状态 0、1、4）：否则 WALKING */
    NEED_NO_OTHER_LEASE = 2u, /* 别的口没有租约：否则 LEASED */
    NEED_NO_LEASE = 4u        /* 哪个口都没有，这个口自己的也算：否则 LEASED */
};
static unsigned needs(uint8_t opcode, const uint8_t *request, size_t len)
{
    const uint8_t sub = len != 0u ? request[0] : 0xffu;
    switch (opcode) {
    case BRIDGE_OP_EXCHANGE: /* 用舵机总线：自己的租约就是为这个拿的 */
    case BRIDGE_OP_ARM:
    case BRIDGE_OP_KEEPALIVE: return NEED_LIMP | NEED_NO_OTHER_LEASE;
    case BRIDGE_OP_BOOTLOADER: /* 重启、读舵机、对频（对频时遥控链路是断的）：谁都不能正用着 */
    case BRIDGE_OP_SERVO_INFO:
    case BRIDGE_OP_RX_BIND: return NEED_LIMP | NEED_NO_LEASE;
    case BRIDGE_OP_CALIBRATE: /* 采样、设关节、保存、恢复出厂；读和取消任何时候都行 */
        return sub >= CALIB_SAMPLE_JOINTS && sub <= CALIB_RESET ? NEED_LIMP | NEED_NO_LEASE : 0u;
    /* 写片外 Flash 的：上传、清空模型，存设置。走路时主循环不能等 Flash，模型缓冲区也正用着 */
    case BRIDGE_OP_MODELS: return sub >= MODELS_BEGIN && sub <= MODELS_CLEAR ? NEED_LIMP : 0u;
    case BRIDGE_OP_SWITCHES: return len == WALKER_SLOTS ? NEED_LIMP : 0u;
    case BRIDGE_OP_AUX_PORT: return len == AUX_PORT_SAVE_SIZE ? NEED_LIMP : 0u;
    case BRIDGE_OP_SOUND: return sound_saves(request, len) ? NEED_LIMP : 0u;
    default: return 0u;
    }
}
/* 走路状态机从站起到停下占着舵机总线；起身卡住、松力等着重试一次时（状态 7）也还是它的。 */
static bridge_reason_t limits(const host_endpoint_t *host, unsigned need)
{
    if ((need & NEED_LIMP) != 0u && (walker_owns_bus(walker) || walker->state == WALKER_STALL_RETRY)) {
        return BRIDGE_WHY_WALKING;
    }
    if ((need & NEED_NO_LEASE) != 0u && leased()) { return BRIDGE_WHY_LEASED; }
    if ((need & NEED_NO_OTHER_LEASE) != 0u && leased_elsewhere(host)) { return BRIDGE_WHY_LEASED; }
    return BRIDGE_DONE;
}
static bridge_reason_t host_taken(void *user, uint8_t opcode, const uint8_t *request, size_t len)
{
    return limits(user, needs(opcode, request, len));
}
/* calib_io_t.busy：采样期间舵机总线要一直空着。 */
bridge_reason_t host_bus_taken(void *user)
{
    (void)user;
    return limits(NULL, NEED_LIMP | NEED_NO_LEASE);
}

static bridge_reason_t host_calibrate(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                      size_t capacity, size_t *out_len)
{
    (void)user;
    return calib_command(calib, request, len, out, capacity, out_len, io.millis());
}

/* 每一帧先到这里：这个口刚才复位了就不做；DISARM 任何时候都做，请求带了字节也做（不挑格式）。 */
static bridge_reason_t host_admit(void *user, uint8_t opcode)
{
    const host_endpoint_t *host = user;
    if (host->link.epoch() != host->link.request_epoch) { return BRIDGE_WHY_LINK_RESET; }
    if (opcode == BRIDGE_OP_DISARM) {
        /* 任何口发来的急停：走路状态机停下，别的口的租约都结束，然后核心结束这个口的租约、
         * 广播断力。 */
        walker_stop(walker, WALKER_STOP_HOST); /* 不记是哪个口 */
        for (unsigned i = 0u; i < ENDPOINTS; ++i) {
            if (&endpoints[i] != host && bridges[i].armed) { bridge_transport_reset(&bridges[i], io.millis()); }
        }
    }
    return BRIDGE_DONE;
}
static bridge_reason_t host_exchange(void *user, const uint8_t *tx, size_t tx_len, uint8_t *rx,
                                     size_t capacity, size_t *rx_len, uint16_t timeout_ms, bool expect_reply)
{
    host_endpoint_t *host = user;
    if (host->link.epoch() != host->link.request_epoch) { *rx_len = 0u; return BRIDGE_WHY_LINK_RESET; }
    return io.exchange(&host->link, tx, tx_len, rx, capacity, rx_len, timeout_ms, expect_reply);
}
static bool host_emit(void *user, const uint8_t *bytes, size_t len)
{
    const host_endpoint_t *host = user;
    if (host->link.epoch() != host->link.request_epoch) { return false; }
    if (!host->emit(NULL, bytes, len)) { return false; }
    if (host == &endpoints[2]) { sound_phone_replied(); }
    return true;
}
/* BOOTLOADER：4 个字节 DFU!，回复以后重启进 ROM DFU（main.c）。 */
static bridge_reason_t host_bootloader(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                       size_t capacity, size_t *out_len)
{
    (void)user; (void)len; (void)out; (void)capacity; (void)out_len;
    if (memcmp(request, "DFU!", 4u) != 0) { return BRIDGE_WHY_VALUE; }
    dfu_pending = true;
    dfu_requested_ms = io.millis();
    sound_dfu_pending();
    return BRIDGE_DONE;
}
bool host_dfu_requested(uint32_t *requested_ms)
{
    *requested_ms = dfu_requested_ms;
    return dfu_pending;
}

/* SERVO_INFO（docs/protocol.md），每个口都能用：只在走路状态机松力、没有上位机持有租约时做（needs），
 * 这样没有别人用总线。最多 30 ms（servo_io.h）；看门狗允许约 0.5 秒。 */
_Static_assert(SERVO_INFO_SIZE <= BRIDGE_SERVO_INFO_MAX_SIZE, "SERVO_INFO reply size mismatch");
_Static_assert(JOINT_COUNT * SERVO_INFO_TIMEOUT_MS <= 30u, "SERVO_INFO must stay short");
static bridge_reason_t host_servo_info(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                       size_t capacity, size_t *out_len)
{
    (void)user; (void)request; (void)len;
    if (capacity < SERVO_INFO_SIZE) { return BRIDGE_WHY_INTERNAL; }
    *out_len = io.servo_info(out);
    return BRIDGE_DONE;
}

/* RX_BIND（docs/protocol.md）：让板载 ELRS 接收机进对频，只在走路状态机松力、没有上位机持有
 * 租约时做（needs）。对频时遥控链路是断的，直到找到新的遥控器，所以机器鸭站着的时候不能做；松力时
 * 走路状态机只是照常等开关。 */
static bridge_reason_t host_rx_bind(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                    size_t capacity, size_t *out_len)
{
    (void)user; (void)request; (void)len; (void)out; (void)capacity; (void)out_len;
    uint8_t frame[CRSF_BIND_FRAME_SIZE];
    crsf_bind_frame(frame, sizeof(frame));
    return io.rc_send(frame, sizeof(frame)) ? BRIDGE_DONE : BRIDGE_WHY_RECEIVER_SEND;
}

/* DRIVE（docs/protocol.md）：网页当遥控器，同一时间只听一个口：别的口的请求被拒绝
 * （DRIVEN_ELSEWHERE），直到这个口停发满 WALKER_RC_LOST_LIMP_MS，那时走路状态机反正也已经把
 * 网页当遥控器的这次控制停掉了。 */
#define DRIVE_FLAGS 0x03u
enum { DRIVE_ON = 1u, DRIVE_MOUTH = 2u };
static struct {
    const host_endpoint_t *host; /* 这些请求是哪个口的 */
    bool has;
    uint32_t at_ms;
    walker_app_t app;
} drive;

/* 从这个口看，谁在用舵机总线（STATUS 偏移 4）。走路状态机的 driver 从站起到停下
 * 有值，堵转后松力等待一次重试时保留原控制源。有口持有租约时走路状态机不启动，走路状态机占着总线时租约也
 * 开始不了（host_admit）：同一时间只有一方。 */
static uint8_t bus_user_for(const host_endpoint_t *host)
{
    if (walker->driver == WALKER_BY_REMOTE) { return BRIDGE_BUS_REMOTE; }
    if (walker->driver == WALKER_BY_APP) { return drive.host == host ? BRIDGE_BUS_THIS_DRIVES : BRIDGE_BUS_OTHER_DRIVES; }
    if (host->bridge->armed) { return BRIDGE_BUS_THIS_LEASE; }
    return leased_elsewhere(host) ? BRIDGE_BUS_OTHER_LEASE : BRIDGE_BUS_FREE;
}
static size_t pack_status(const host_endpoint_t *host, uint8_t *out, size_t capacity);

bool host_read_app(void *user, walker_app_t *app, uint32_t *age_ms)
{
    (void)user;
    if (!drive.has) { return false; }
    *app = drive.app;
    *age_ms = io.millis() - drive.at_ms;
    return true;
}

static bool drive_stick_ok(uint8_t raw)
{
    const int v = (int8_t)raw;
    return v >= -WALKER_APP_STICK_MAX && v <= WALKER_APP_STICK_MAX;
}

/* 五个字节（标志、点着哪个位置的动作、往前、往左、转）：这个口的遥控器现在的样子；走路状态机把
 * 它当成遥控器的一帧（src/control/walker.c 的 read_app）。回复是一份 STATUS，所以当
 * 遥控器的上位机不用读别的。 */
static bridge_reason_t host_drive(void *user, const uint8_t *request, size_t len, uint8_t *out,
                                  size_t capacity, size_t *out_len)
{
    const host_endpoint_t *host = user;
    const uint32_t now = io.millis();
    *out_len = 0u;
    if (capacity < BRIDGE_STATUS_SIZE) { return BRIDGE_WHY_INTERNAL; }
    if (len != BRIDGE_DRIVE_REQUEST_SIZE) { return BRIDGE_WHY_MALFORMED; }
    if ((request[0] & ~DRIVE_FLAGS) != 0u || request[1] >= WALKER_SLOTS || !drive_stick_ok(request[2]) ||
        !drive_stick_ok(request[3]) || !drive_stick_ok(request[4])) {
        return BRIDGE_WHY_VALUE;
    }
    if (drive.has && drive.host != host && now - drive.at_ms <= WALKER_RC_LOST_LIMP_MS) {
        return BRIDGE_WHY_DRIVEN_ELSEWHERE;
    }
    if (drive.host != host) { walker->app_off = false; } /* 新来的网页，开关也要先见到关 */
    walker_app_t *a = &drive.app;
    a->on = (request[0] & DRIVE_ON) != 0u;
    a->mouth = (request[0] & DRIVE_MOUTH) != 0u;
    a->action = request[1]; /* 0：没点；位置 0 是走路，也是没点 */
    a->forward = (int8_t)request[2];
    a->left = (int8_t)request[3];
    a->turn = (int8_t)request[4];
    drive.host = host;
    drive.has = true;
    drive.at_ms = now;
    *out_len = pack_status(host, out, capacity);
    return *out_len == BRIDGE_STATUS_SIZE ? BRIDGE_DONE : BRIDGE_WHY_INTERNAL;
}

/* STATUS 和 DEBUG：走路状态机的和板子的那部分，加上从这个口看谁在用舵机总线。 */
static void board_part(const host_endpoint_t *host, status_board_t *board)
{
    memset(board, 0, sizeof(*board));
    io.status(board);
    board->bus_user = bus_user_for(host);
}
static size_t pack_status(const host_endpoint_t *host, uint8_t *out, size_t capacity)
{
    status_board_t board;
    board_part(host, &board);
    return status_pack(walker, &board, out, capacity);
}
static bridge_reason_t host_status(void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                                   size_t *out_len)
{
    (void)request; (void)len;
    *out_len = pack_status(user, out, capacity);
    return BRIDGE_DONE;
}
static bridge_reason_t host_debug(void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity,
                                  size_t *out_len)
{
    (void)request; (void)len;
    status_board_t board;
    board_part(user, &board);
    *out_len = debug_pack(walker, &board, out, capacity);
    return BRIDGE_DONE;
}

/* 板子的快照（host_io_t），请求为空（核心查过了），长度不对核心回 INTERNAL。 */
#define SNAPSHOT(name, part)                                                                                  \
    static bridge_reason_t name(void *user, const uint8_t *request, size_t len, uint8_t *out, size_t capacity, \
                                size_t *out_len)                                                              \
    {                                                                                                         \
        (void)request; (void)len;                                                                             \
        *out_len = io.part(user, out, capacity);                                                              \
        return BRIDGE_DONE;                                                                                   \
    }
SNAPSHOT(host_imu, imu)
SNAPSHOT(host_rc, rc)
SNAPSHOT(host_bus_diagnostics, bus_diagnostics)
SNAPSHOT(host_bus_trace, bus_trace)

/* 每个口都能发每一条请求。板子上没有的可选部件（host_io_t：接收机、语音板），
 * 在每个口上都拒绝。 */
static void endpoint_init(host_endpoint_t *host, const host_port_t *port)
{
    host->link = (board_link_t){port->epoch, port->poll, port->changed_stage, 0u};
    host->emit = port->emit;
    host->read_byte = port->read_byte;
    host->tx_free = port->tx_free;
    host->take_reset = port->take_reset;
    bridge_config_t config = {.reset_flags = io.reset_flags};
    memcpy(config.serial, io.serial, sizeof(config.serial));
    const bridge_callbacks_t callbacks = {
        .user = host, .bus_exchange = host_exchange, .torque_off = io.torque_off, .emit = host_emit,
        .admit = host_admit, .taken = host_taken,
        .handlers = {
            [BRIDGE_OP_STATUS] = host_status,
            [BRIDGE_OP_DEBUG] = host_debug,
            [BRIDGE_OP_IMU] = io.imu == NULL ? NULL : host_imu,
            [BRIDGE_OP_RC] = io.rc == NULL ? NULL : host_rc,
            [BRIDGE_OP_SERVO_INFO] = host_servo_info,
            [BRIDGE_OP_BUS_DIAGNOSTICS] = io.bus_diagnostics == NULL ? NULL : host_bus_diagnostics,
            [BRIDGE_OP_BUS_TRACE] = io.bus_trace == NULL ? NULL : host_bus_trace,
            [BRIDGE_OP_SWITCHES] = skill_models_switches,
            [BRIDGE_OP_AUX_PORT] = aux_port_request,
            [BRIDGE_OP_BOOTLOADER] = host_bootloader,
            [BRIDGE_OP_RX_BIND] = io.rc_send == NULL ? NULL : host_rx_bind,
            [BRIDGE_OP_MODELS] = skill_models_request,
            [BRIDGE_OP_CALIBRATE] = host_calibrate,
            [BRIDGE_OP_DRIVE] = host_drive,
            [BRIDGE_OP_SOUND] = io.audio_board ? sound_request : NULL,
        },
    };
    bridge_init(host->bridge, &config, &callbacks);
}

void host_init(const host_io_t *board, const host_port_t *usb, const host_port_t *uart7, const host_port_t *phone,
               walker_t *w, calib_t *c)
{
    const host_port_t *const ports[ENDPOINTS] = {usb, uart7, phone};
    io = *board;
    walker = w;
    calib = c;
    dfu_pending = false;
    memset(&drive, 0, sizeof(drive));
    for (unsigned i = 0u; i < ENDPOINTS; ++i) { endpoint_init(&endpoints[i], ports[i]); }
}

static void endpoint_tick(host_endpoint_t *host)
{
    if (host->take_reset()) { bridge_transport_reset(host->bridge, io.millis()); }
    bridge_tick(host->bridge, io.millis());
}

void host_tick(void)
{
    for (unsigned i = 0u; i < ENDPOINTS; ++i) { endpoint_tick(&endpoints[i]); }
}

static void endpoint_read(host_endpoint_t *host)
{
    uint8_t byte;
    /* 先留够一整帧回复的空位，再收下一个字节。 */
    if (host->tx_free() < BRIDGE_MAX_FRAME) { return; }
    host->link.request_epoch = host->link.epoch();
    if (!host->read_byte(&byte)) { return; }
    if (host->link.epoch() != host->link.request_epoch) {
        bridge_transport_reset(host->bridge, io.millis());
        return;
    }
    bridge_feed(host->bridge, &byte, 1u, io.millis());
    /* 核心检查一帧的 CRC 时，UART 中断可能让这一帧作废。
     * 准入检查和 emit 拒绝那个 epoch；feed 返回以后把解析器清掉。 */
    if (host->link.epoch() != host->link.request_epoch) {
        bridge_transport_reset(host->bridge, io.millis());
    }
}

void host_read(void)
{
    for (unsigned i = 0u; i < ENDPOINTS; ++i) { endpoint_read(&endpoints[i]); }
}
