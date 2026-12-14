"""RK3566 BlueZ GATT Peripheral (`0xABF0`) for Chrome Web Bluetooth control & Wi-Fi setup.

Exposes service `0000abf0-0000-1000-8000-00805f9b34fb` (`Oxbot Duck RK3566`) with:
  - `0xABF1` (write / write-without-response): `OX` binary frame ingress -> `UartMultiplexer`
  - `0xABF2` (notify): `OX` binary frame replies (chunked to <= 120 bytes)
  - `0xABF5` (read / write / write-without-response / notify): UTF-8 JSON RPC to `CompanionApi`
    (query LAN IP, ToF distance grid, CPU/NPU thermal health, audio test, and Wi-Fi provisioning!)
"""
import asyncio
import json
import sys
from typing import Any

from .protocol import FrameDecoder

SERVICE_UUID = "0000abf0-0000-1000-8000-00805f9b34fb"
OX_WRITE_UUID = "0000abf1-0000-1000-8000-00805f9b34fb"
OX_NOTIFY_UUID = "0000abf2-0000-1000-8000-00805f9b34fb"
COMPANION_RPC_UUID = "0000abf5-0000-1000-8000-00805f9b34fb"

APP_PATH = "/com/oxbot/duck/rk3566"
ADV_PATH = "/com/oxbot/duck/rk3566/adv0"
SVC_PATH = "/com/oxbot/duck/rk3566/service0"

BLE_NOTIFY_CHUNK = 120


async def start_ble_companion_service(
    api: Any,
    *,
    local_name: str = "Oxbot Duck RK3566",
):
    """Register the `0xABF0` GATT service & BLE advertisement on BlueZ (`hci0`) if `dbus_next` is available."""
    try:
        from dbus_next import BusType, Variant
        from dbus_next.aio import MessageBus
        from dbus_next.constants import PropertyAccess
        from dbus_next.service import ServiceInterface, dbus_property, method
    except ImportError:
        print("[BLE] dbus_next 未安装，跳过 RK3566 蓝牙网关（仅运行局域网网关）", file=sys.stderr)
        return None

    class GattService(ServiceInterface):
        def __init__(self) -> None:
            super().__init__("org.bluez.GattService1")

        @dbus_property(access=PropertyAccess.READ)
        def UUID(self) -> "s":  # type: ignore[name-defined]  # noqa: F821
            return SERVICE_UUID

        @dbus_property(access=PropertyAccess.READ)
        def Primary(self) -> "b":  # type: ignore[name-defined]  # noqa: F821
            return True

    class OxNotifyChar(ServiceInterface):
        def __init__(self) -> None:
            super().__init__("org.bluez.GattCharacteristic1")
            self.notifying = False
            self._value = b""

        @dbus_property(access=PropertyAccess.READ)
        def UUID(self) -> "s":  # type: ignore[name-defined]  # noqa: F821
            return OX_NOTIFY_UUID

        @dbus_property(access=PropertyAccess.READ)
        def Service(self) -> "o":  # type: ignore[name-defined]  # noqa: F821
            return SVC_PATH

        @dbus_property(access=PropertyAccess.READ)
        def Flags(self) -> "as":  # type: ignore[name-defined]  # noqa: F821
            return ["notify"]

        @dbus_property(access=PropertyAccess.READ)
        def Value(self) -> "ay":  # type: ignore[name-defined]  # noqa: F821
            return self._value

        @method()
        def StartNotify(self):
            self.notifying = True

        @method()
        def StopNotify(self):
            self.notifying = False

        def push_bytes(self, data: bytes) -> None:
            if not self.notifying:
                return
            for i in range(0, len(data), BLE_NOTIFY_CHUNK):
                part = data[i : i + BLE_NOTIFY_CHUNK]
                self._value = part
                self.emit_properties_changed({"Value": part})

    class OxWriteChar(ServiceInterface):
        def __init__(self, notify_char: OxNotifyChar) -> None:
            super().__init__("org.bluez.GattCharacteristic1")
            self._notify = notify_char
            self._decoder = FrameDecoder()

        @dbus_property(access=PropertyAccess.READ)
        def UUID(self) -> "s":  # type: ignore[name-defined]  # noqa: F821
            return OX_WRITE_UUID

        @dbus_property(access=PropertyAccess.READ)
        def Service(self) -> "o":  # type: ignore[name-defined]  # noqa: F821
            return SVC_PATH

        @dbus_property(access=PropertyAccess.READ)
        def Flags(self) -> "as":  # type: ignore[name-defined]  # noqa: F821
            return ["write", "write-without-response"]

        @method()
        async def WriteValue(self, value: "ay", options: "a{sv}"):  # type: ignore[name-defined]  # noqa: F821
            self._decoder.feed(bytes(value))
            loop = asyncio.get_running_loop()
            while (frm := self._decoder.pop()) is not None:
                reply = await loop.run_in_executor(
                    None,
                    api.mux.handle_raw_frame,
                    frm.opcode,
                    frm.seq,
                    frm.payload,
                )
                if reply is not None:
                    self._notify.push_bytes(reply)

    class CompanionRpcChar(ServiceInterface):
        """Chunked newline-delimited UTF-8 JSON RPC (`0xABF5`) for RK3566 sensors & Wi-Fi."""

        def __init__(self) -> None:
            super().__init__("org.bluez.GattCharacteristic1")
            self.notifying = False
            self._rx_buf = bytearray()
            self._last_json = b"{}"

        @dbus_property(access=PropertyAccess.READ)
        def UUID(self) -> "s":  # type: ignore[name-defined]  # noqa: F821
            return COMPANION_RPC_UUID

        @dbus_property(access=PropertyAccess.READ)
        def Service(self) -> "o":  # type: ignore[name-defined]  # noqa: F821
            return SVC_PATH

        @dbus_property(access=PropertyAccess.READ)
        def Flags(self) -> "as":  # type: ignore[name-defined]  # noqa: F821
            return ["read", "write", "write-without-response", "notify"]

        @dbus_property(access=PropertyAccess.READ)
        def Value(self) -> "ay":  # type: ignore[name-defined]  # noqa: F821
            return self._last_json

        @method()
        async def ReadValue(self, options: "a{sv}") -> "ay":  # type: ignore[name-defined]  # noqa: F821
            # Direct read returns compact identity + LAN IP summary (< 180 bytes)
            loop = asyncio.get_running_loop()
            h = await loop.run_in_executor(None, api.health)
            compact = json.dumps(
                {
                    "companion": "rk3566",
                    "hostname": h["system"]["hostname"],
                    "ips": h["system"]["ips"],
                    "wifi_ssid": h["system"]["wifi_ssid"],
                    "http_port": h["system"]["http_port"],
                    "temp_c": h["system"]["temp_c"],
                },
                ensure_ascii=False,
            ).encode("utf-8")
            return compact

        @method()
        def StartNotify(self):
            self.notifying = True

        @method()
        def StopNotify(self):
            self.notifying = False

        @method()
        async def WriteValue(self, value: "ay", options: "a{sv}"):  # type: ignore[name-defined]  # noqa: F821
            self._rx_buf.extend(bytes(value))
            if len(self._rx_buf) > 16384:
                self._rx_buf.clear()
                return
            while b"\n" in self._rx_buf:
                idx = self._rx_buf.index(b"\n")
                raw_line = bytes(self._rx_buf[:idx])
                del self._rx_buf[: idx + 1]
                if not raw_line.strip():
                    continue
                loop = asyncio.get_running_loop()
                req_id = None
                try:
                    req = json.loads(raw_line.decode("utf-8"))
                    req_id = req.get("id")
                    res = await loop.run_in_executor(None, api.dispatch_rpc, req)
                except Exception as exc:
                    res = {"ok": False, "error": str(exc)}
                if req_id is not None:
                    res["id"] = req_id
                wire = (json.dumps(res, ensure_ascii=False) + "\n").encode("utf-8")
                self._last_json = wire[:512]
                if self.notifying:
                    for i in range(0, len(wire), BLE_NOTIFY_CHUNK):
                        part = wire[i : i + BLE_NOTIFY_CHUNK]
                        self.emit_properties_changed({"Value": part})

    class Advertisement(ServiceInterface):
        def __init__(self) -> None:
            super().__init__("org.bluez.LEAdvertisement1")
            self._tx_power = 8

        @dbus_property(access=PropertyAccess.READ)
        def Type(self) -> "s":  # type: ignore[name-defined]  # noqa: F821
            return "peripheral"

        @dbus_property(access=PropertyAccess.READ)
        def ServiceUUIDs(self) -> "as":  # type: ignore[name-defined]  # noqa: F821
            return ["abf0"]

        @dbus_property(access=PropertyAccess.READ)
        def LocalName(self) -> "s":  # type: ignore[name-defined]  # noqa: F821
            return local_name

        @dbus_property(access=PropertyAccess.READ)
        def Discoverable(self) -> "b":  # type: ignore[name-defined]  # noqa: F821
            return True

        @dbus_property(access=PropertyAccess.READ)
        def MinInterval(self) -> "u":  # type: ignore[name-defined]  # noqa: F821
            return 100

        @dbus_property(access=PropertyAccess.READ)
        def MaxInterval(self) -> "u":  # type: ignore[name-defined]  # noqa: F821
            return 200

        @dbus_property()
        def TxPower(self) -> "n":  # type: ignore[name-defined]  # noqa: F821
            return self._tx_power

        @TxPower.setter
        def TxPower(self, val: "n"):  # type: ignore[name-defined]  # noqa: F821
            self._tx_power = int(val)

        @method()
        def Release(self):
            pass

    try:
        bus = await MessageBus(bus_type=BusType.SYSTEM).connect()
        # Locate BlueZ adapter (`hci0`)
        intro = await bus.introspect("org.bluez", "/")
        root = bus.get_proxy_object("org.bluez", "/", intro)
        om = root.get_interface("org.freedesktop.DBus.ObjectManager")
        managed = await om.call_get_managed_objects()
        adapter_path = None
        for path, ifaces in managed.items():
            if "org.bluez.GattManager1" in ifaces and "org.bluez.LEAdvertisingManager1" in ifaces:
                adapter_path = path
                break
        if not adapter_path:
            bus.disconnect()
            return None

        svc = GattService()
        c_notify = OxNotifyChar()
        c_write = OxWriteChar(c_notify)
        c_rpc = CompanionRpcChar()
        adv = Advertisement()

        bus.export(SVC_PATH, svc)
        bus.export(f"{SVC_PATH}/char0", c_write)
        bus.export(f"{SVC_PATH}/char1", c_notify)
        bus.export(f"{SVC_PATH}/char2", c_rpc)
        bus.export(ADV_PATH, adv)
        # Exporting under APP_PATH gives BlueZ an automatic ObjectManager at APP_PATH in dbus-next!

        ad_intro = await bus.introspect("org.bluez", adapter_path)
        ad_obj = bus.get_proxy_object("org.bluez", adapter_path, ad_intro)
        props = ad_obj.get_interface("org.freedesktop.DBus.Properties")
        await props.call_set("org.bluez.Adapter1", "Powered", Variant("b", True))
        await props.call_set("org.bluez.Adapter1", "Alias", Variant("s", local_name))

        gatt_mgr = ad_obj.get_interface("org.bluez.GattManager1")
        adv_mgr = ad_obj.get_interface("org.bluez.LEAdvertisingManager1")
        await gatt_mgr.call_register_application(APP_PATH, {})
        try:
            await adv_mgr.call_register_advertisement(ADV_PATH, {})
        except Exception:
            # Recover if HCI controller still holds an orphaned adv instance after bluetoothd restart
            await props.call_set("org.bluez.Adapter1", "Powered", Variant("b", False))
            await asyncio.sleep(0.4)
            await props.call_set("org.bluez.Adapter1", "Powered", Variant("b", True))
            await asyncio.sleep(0.4)
            await props.call_set("org.bluez.Adapter1", "Alias", Variant("s", local_name))
            await adv_mgr.call_register_advertisement(ADV_PATH, {})

        api.ble_active = True
        api.ble_name = local_name
        print(f"[BLE] 已启动 RK3566 Web Bluetooth 网关：{local_name} (UUID {SERVICE_UUID})")
        return bus
    except Exception as exc:
        print(f"[BLE] 启动 RK3566 蓝牙网关失败（局域网网关仍正常运行）：{exc}", file=sys.stderr)
        return None
