/* AT32F435（FLOW AIO45）的 USB CDC 通道，用厂家 Artery 的设备库，也就是 Betaflight 在这块
 * 板子上用的协议栈。靠轮询，不用中断；USB 复位、挂起、取消配置或者 DTR 掉下去都会做会话
 * 复位。 */
#include "usb_link.h"
#include "board.h"
#include "board_config.h"
#include "usb_core.h"
#include "usbd_core.h"
#include "usbd_int.h"

#define FIFO_SIZE 4096u
#define EP_OUT 0x01u
#define EP_IN 0x82u
#define EP_NOTIFY 0x83u
#define PACKET 64u
#define CDC_SET_LINE_CODING 0x20u
#define CDC_GET_LINE_CODING 0x21u
#define CDC_SET_CONTROL_LINE_STATE 0x22u

static uint8_t rx_fifo[FIFO_SIZE], tx_fifo[FIFO_SIZE];
static size_t rh, rt, th, tt;
static bool configured, suspended, dtr, reset_pending, tx_busy, zlp_pending;
static uint32_t epoch;
static otg_core_type otg;
static uint8_t out_packet[PACKET] __attribute__((aligned(4)));
static uint8_t in_packet[PACKET] __attribute__((aligned(4)));
static uint8_t line_coding_in[8] __attribute__((aligned(4)));
/* 1000000 波特率，1 个停止位，无校验，8 个数据位；只上报，从不生效。 */
static uint8_t line_coding[7] = {0x40, 0x42, 0x0f, 0x00, 0, 0, 8};

static uint8_t device_desc[18] = {
    18, USB_DESCIPTOR_TYPE_DEVICE, 0x00, 0x02, 0x02, 0, 0, 64,
    (uint8_t)BOARD_USB_VID, (uint8_t)(BOARD_USB_VID >> 8),
    (uint8_t)BOARD_USB_PID, (uint8_t)(BOARD_USB_PID >> 8),
    0x00, 0x01, 1, 2, 3, 1
};
/* CDC ACM：控制接口 0（通知 0x83），数据接口 1（0x01/0x82）。 */
static uint8_t config_desc[67] = {
    9, USB_DESCIPTOR_TYPE_CONFIGURATION, 67, 0, 2, 1, 0, 0x80, 50,
    9, USB_DESCIPTOR_TYPE_INTERFACE, 0, 0, 1, 0x02, 0x02, 0x00, 0,
    5, 0x24, 0x00, 0x10, 0x01,
    5, 0x24, 0x01, 0, 1,
    4, 0x24, 0x02, 2,
    5, 0x24, 0x06, 0, 1,
    7, USB_DESCIPTOR_TYPE_ENDPOINT, EP_NOTIFY, 0x03, 16, 0, 16,
    9, USB_DESCIPTOR_TYPE_INTERFACE, 1, 0, 2, 0x0a, 0, 0, 0,
    7, USB_DESCIPTOR_TYPE_ENDPOINT, EP_OUT, 0x02, PACKET, 0, 0,
    7, USB_DESCIPTOR_TYPE_ENDPOINT, EP_IN, 0x02, PACKET, 0, 0
};
static uint8_t lang_desc[4] = {4, USB_DESCIPTOR_TYPE_STRING, 0x09, 0x04};
static uint8_t manufacturer_desc[2 + 2 * 32], product_desc[2 + 2 * 32], serial_desc[2 + 2 * 24];
static usbd_desc_t device_info = {sizeof(device_desc), device_desc};
static usbd_desc_t config_info = {sizeof(config_desc), config_desc};
static usbd_desc_t lang_info = {sizeof(lang_desc), lang_desc};
static usbd_desc_t manufacturer_info, product_info, serial_info;

static void string_desc(usbd_desc_t *info, uint8_t *out, size_t capacity, const char *text)
{
    size_t len = 0;
    while (text[len] != 0 && 2u + 2u * (len + 1u) <= capacity) {
        out[2u + 2u * len] = (uint8_t)text[len];
        out[3u + 2u * len] = 0u;
        ++len;
    }
    out[0] = (uint8_t)(2u + 2u * len);
    out[1] = USB_DESCIPTOR_TYPE_STRING;
    info->length = out[0];
    info->descriptor = out;
}

static usbd_desc_t *get_device(void) { return &device_info; }
static usbd_desc_t *get_config(void) { return &config_info; }
static usbd_desc_t *get_lang(void) { return &lang_info; }
static usbd_desc_t *get_manufacturer(void) { return &manufacturer_info; }
static usbd_desc_t *get_product(void) { return &product_info; }
static usbd_desc_t *get_serial(void) { return &serial_info; }
/* 没有哪个描述符引用它；qualifier 和 other speed 由协议栈的核心拒绝。 */
static usbd_desc_t *get_none(void) { return NULL; }

static usbd_desc_handler desc_handler = {
    get_device, get_none, get_config, get_none, get_lang,
    get_manufacturer, get_product, get_serial, get_none, get_none
};

static size_t free_space(size_t head, size_t tail) { return (tail + FIFO_SIZE - head - 1u) % FIFO_SIZE; }
static void reset_session(void)
{
    rh = rt = th = tt = 0; tx_busy = false; zlp_pending = false; reset_pending = true; ++epoch;
}

static usb_sts_type class_init(void *udev)
{
    usbd_core_type *dev = udev;
    usbd_ept_open(dev, EP_NOTIFY, EPT_INT_TYPE, 16);
    usbd_ept_open(dev, EP_IN, EPT_BULK_TYPE, PACKET);
    usbd_ept_open(dev, EP_OUT, EPT_BULK_TYPE, PACKET);
    reset_session(); configured = true; suspended = false; dtr = false;
    usbd_ept_recv(dev, EP_OUT, out_packet, PACKET);
    return USB_OK;
}

static usb_sts_type class_clear(void *udev)
{
    usbd_core_type *dev = udev;
    usbd_ept_close(dev, EP_NOTIFY);
    usbd_ept_close(dev, EP_IN);
    usbd_ept_close(dev, EP_OUT);
    reset_session(); configured = false; dtr = false;
    return USB_OK;
}

static usb_sts_type refuse(usbd_core_type *dev)
{
    usbd_ctrl_unsupport(dev);
    return USB_NOT_SUPPORT;
}

/* wLength == 0 时，这里返回 USB_OK，协议栈的核心就发状态阶段。 */
static usb_sts_type class_setup(void *udev, usb_setup_type *setup)
{
    usbd_core_type *dev = udev;
    static uint8_t alt_setting;
    if ((setup->bmRequestType & USB_REQ_TYPE_RESERVED) == USB_REQ_TYPE_STANDARD) {
        switch (setup->bRequest) {
        case USB_STD_REQ_GET_INTERFACE: usbd_ctrl_send(dev, &alt_setting, 1u); return USB_OK;
        case USB_STD_REQ_SET_INTERFACE:
            return setup->wValue == 0u ? USB_OK : refuse(dev);
        case USB_STD_REQ_CLEAR_FEATURE: case USB_STD_REQ_SET_FEATURE: return USB_OK;
        default: return refuse(dev);
        }
    }
    if ((setup->bmRequestType & USB_REQ_TYPE_RESERVED) != USB_REQ_TYPE_CLASS || setup->wIndex != 0u) {
        return refuse(dev);
    }
    switch (setup->bRequest) {
    case CDC_SET_CONTROL_LINE_STATE: {
        bool next = (setup->wValue & 1u) != 0u;
        if (dtr && !next) { reset_session(); }
        dtr = next;
        return USB_OK;
    }
    case CDC_SET_LINE_CODING:
        if (setup->wLength != sizeof(line_coding)) { return refuse(dev); }
        /* USB 串口的 line coding 从不改变那条由板子配置定死的总线。 */
        usbd_ctrl_recv(dev, line_coding_in, sizeof(line_coding));
        return USB_OK;
    case CDC_GET_LINE_CODING:
        usbd_ctrl_send(dev, line_coding, setup->wLength < sizeof(line_coding) ? setup->wLength
                                                                            : sizeof(line_coding));
        return USB_OK;
    default:
        return refuse(dev);
    }
}

static usb_sts_type class_ept0_done(void *udev) { (void)udev; return USB_OK; }
static usb_sts_type class_sof(void *udev) { (void)udev; return USB_OK; }

static usb_sts_type class_in(void *udev, uint8_t ept_num)
{
    if (ept_num == (EP_IN & 0x7fu)) {
        usbd_flush_tx_fifo(udev, ept_num); /* 和厂家的 CDC 类做法一样。 */
        tx_busy = false;
    }
    return USB_OK;
}

static usb_sts_type class_out(void *udev, uint8_t ept_num)
{
    usbd_core_type *dev = udev;
    if (ept_num != EP_OUT) { return USB_OK; }
    const size_t n = usbd_get_recv_len(dev, ept_num);
    if (n != 0u && configured && !suspended && !reset_pending) {
        if (n > free_space(rh, rt)) { reset_session(); }
        else {
            for (size_t i = 0; i < n; ++i) { rx_fifo[rh] = out_packet[i]; rh = (rh + 1u) % FIFO_SIZE; }
        }
    }
    usbd_ept_recv(dev, EP_OUT, out_packet, PACKET);
    return USB_OK;
}

static usb_sts_type class_event(void *udev, usbd_event_type event)
{
    (void)udev;
    switch (event) {
    case USBD_RESET_EVENT: case USBD_DISCONNECT_EVNET:
        configured = false; suspended = false; dtr = false; reset_session(); break;
    case USBD_SUSPEND_EVENT: suspended = true; reset_session(); break;
    case USBD_WAKEUP_EVENT: suspended = false; break;
    default: break;
    }
    return USB_OK;
}

static usbd_class_handler class_handler = {
    class_init, class_clear, class_setup, class_ept0_done, class_ept0_done,
    class_in, class_out, class_sof, class_event, NULL
};

static bool delay_elapsed(uint32_t start, uint32_t microseconds)
{
    return (uint32_t)(DWT->CYCCNT - start) >= microseconds * (BOARD_CPU_HZ / 1000000u);
}
/* 只有厂家库里远程唤醒那条路径用到；DWT 由 board_init() 打开。 */
void usb_delay_us(uint32_t us) { const uint32_t start = DWT->CYCCNT; while (!delay_elapsed(start, us)) { } }
void usb_delay_ms(uint32_t ms) { while (ms--) { usb_delay_us(1000u); } }

void usb_link_init(void)
{
    char serial[25];
    static const char hex[] = "0123456789ABCDEF";
    /* 芯片的唯一 ID 写成十六进制：就是 INFO 里带的那十二个字节（board_serial）。 */
    uint8_t id[BRIDGE_INFO_SERIAL_SIZE];
    board_serial(id);
    for (unsigned i = 0; i < sizeof(id); ++i) {
        serial[i * 2u] = hex[id[i] >> 4];
        serial[i * 2u + 1u] = hex[id[i] & 15u];
    }
    serial[24] = 0;
    string_desc(&manufacturer_info, manufacturer_desc, sizeof(manufacturer_desc), "Duck development");
    /* Chrome 的串口列表和上位机找口时显示的名字（以前是
     * "<BOARD_NAME> Duck Walker"）。 */
    string_desc(&product_info, product_desc, sizeof(product_desc), BOARD_USB_PRODUCT);
    string_desc(&serial_info, serial_desc, sizeof(serial_desc), serial);

    /* PA11 DM / PA12 DP 用复用功能 10、较强的驱动，和厂家例程的配法一样。
     * 48 MHz 的 USB 时钟是 PLL/3（at32_clock.c）。 */
    CRM->ahben1_bit.gpioaen = TRUE;
    GPIOA->omode &= ~((1u << 11) | (1u << 12));
    GPIOA->pull &= ~((3u << 22) | (3u << 24));
    GPIOA->odrvr = (GPIOA->odrvr & ~((3u << 22) | (3u << 24))) | (1u << 22) | (1u << 24);
    GPIOA->muxh = (GPIOA->muxh & ~((15u << 12) | (15u << 16))) | (10u << 12) | (10u << 16);
    GPIOA->cfgr = (GPIOA->cfgr & ~((3u << 22) | (3u << 24))) | (2u << 22) | (2u << 24);
    CRM->ahben2_bit.otgfs1en = TRUE;
    /* 不看 VBUS（USB_VBUS_IGNORE）：PA9 是蓝牙那个 UART1 的 TX。 */
    usbd_init(&otg, USB_FULL_SPEED_CORE_ID, USB_ID, &class_handler, &desc_handler);
}

void usb_link_poll(void)
{
    usbd_irq_handler(&otg); /* 轮询：OTGFS1 的中断在 NVIC 里一直关着。 */
    if (!configured || suspended || reset_pending || tx_busy) { return; }
    if (th == tt) {
        /* 一次传输正好在 64 字节上结束时，要用一个短包/ZLP 收尾。 */
        if (zlp_pending) {
            usbd_ept_send(&otg.dev, EP_IN, in_packet, 0);
            zlp_pending = false; tx_busy = true;
        }
        return;
    }
    size_t count = 0;
    while (tt != th && count < PACKET) { in_packet[count++] = tx_fifo[tt]; tt = (tt + 1u) % FIFO_SIZE; }
    usbd_ept_send(&otg.dev, EP_IN, in_packet, (uint16_t)count);
    tx_busy = true; zlp_pending = count == PACKET;
}

bool usb_link_read_byte(uint8_t *value)
{
    if (!configured || suspended || reset_pending || rh == rt) { return false; }
    *value = rx_fifo[rt]; rt = (rt + 1u) % FIFO_SIZE; return true;
}
size_t usb_link_tx_free(void) { return free_space(th, tt); }
bool usb_link_emit(void *user, const uint8_t *data, size_t len)
{
    (void)user;
    if (!configured || suspended || reset_pending || len > free_space(th, tt)) { return false; }
    for (size_t i = 0; i < len; ++i) { tx_fifo[th] = data[i]; th = (th + 1u) % FIFO_SIZE; }
    return true;
}
bool usb_link_take_reset(void) { bool result = reset_pending; reset_pending = false; return result; }
bool usb_link_open(void) { return configured && !suspended && dtr; }

void usb_link_disconnect(void) { usbd_disconnect(&otg.dev); }
uint32_t usb_link_epoch(void) { return epoch; }
