"""Zero-dependency RFC-6762 / RFC-6763 mDNS responder & one-shot LAN/USB discovery for Oxbot Duck RK3566.

1. Responds to `<hostname>.local.` (`A` query) so `http://<hostname>.local:8080` works out of the box
   even on minimal Armbian/Debian images without `avahi-daemon`.
2. Advertises & answers `_oxbot_duck._tcp.local.` (`PTR` + `SRV` + `TXT` + `A`), including RFC-6762 §5.1
   direct unicast replies to ephemeral-port one-shot queries (used by `/api/radxa/discover` and Vite dev server).
"""
from __future__ import annotations

import json
import socket
import struct
import threading
import time
import urllib.request
from typing import Callable

MDNS_GROUP = "224.0.0.251"
MDNS_PORT = 5353
SERVICE_TYPE = "_oxbot_duck._tcp.local."

TYPE_A = 1
TYPE_PTR = 12
TYPE_TXT = 16
TYPE_SRV = 33
TYPE_ANY = 255
CLASS_IN = 1
CLASS_FLUSH = 0x8001


def encode_dns_name(name: str) -> bytes:
    parts = [p for p in name.strip(".").split(".") if p]
    out = bytearray()
    for part in parts:
        raw = part.encode("utf-8")[:63]
        out.append(len(raw))
        out.extend(raw)
    out.append(0)
    return bytes(out)


def decode_dns_name(buf: bytes, offset: int) -> tuple[str, int]:
    labels: list[str] = []
    pos = offset
    jumped = False
    next_offset = offset
    hops = 0
    n = len(buf)
    while pos < n and hops < 32:
        hops += 1
        length = buf[pos]
        if length == 0:
            if not jumped:
                next_offset = pos + 1
            break
        if (length & 0xC0) == 0xC0:
            if pos + 1 >= n:
                return "", n
            ptr = ((length & 0x3F) << 8) | buf[pos + 1]
            if not jumped:
                next_offset = pos + 2
                jumped = True
            pos = ptr
            continue
        pos += 1
        if pos + length > n:
            return "", n
        labels.append(buf[pos : pos + length].decode("utf-8", errors="replace"))
        pos += length
        if not jumped:
            next_offset = pos
    return ".".join(labels) + ".", next_offset


def _encode_rr(name: str, rtype: int, rclass: int, ttl: int, rdata: bytes) -> bytes:
    return encode_dns_name(name) + struct.pack("!HHIH", rtype, rclass, ttl, len(rdata)) + rdata


def encode_txt_rdata(kv: dict[str, str]) -> bytes:
    out = bytearray()
    for k, v in kv.items():
        entry = f"{k}={v}".encode("utf-8")[:255]
        out.append(len(entry))
        out.extend(entry)
    return bytes(out) or b"\x00"


def decode_txt_rdata(rdata: bytes) -> dict[str, str]:
    res: dict[str, str] = {}
    pos = 0
    n = len(rdata)
    while pos < n:
        ln = rdata[pos]
        pos += 1
        if ln == 0 or pos + ln > n:
            break
        item = rdata[pos : pos + ln].decode("utf-8", errors="replace")
        pos += ln
        if "=" in item:
            k, v = item.split("=", 1)
            res[k] = v
    return res


def build_mdns_response(
    *,
    txid: int = 0,
    hostname: str,
    ips: list[str],
    port: int = 8080,
    serial_tail: str = "",
    ttl: int = 120,
) -> bytes:
    clean_host = hostname.split(".")[0].strip() or "oxduck-rk3566"
    host_fqdn = f"{clean_host}.local."
    instance_fqdn = f"{clean_host}.{SERVICE_TYPE}"
    valid_ips = [ip for ip in ips if ip and not ip.startswith("127.")] or ["127.0.0.1"]

    txt_map = {
        "companion": "rk3566",
        "host": clean_host,
        "mdns": f"{clean_host}.local",
        "port": str(port),
        "ip": valid_ips[0],
    }
    if serial_tail:
        txt_map["serial"] = serial_tail

    answers: list[bytes] = [
        _encode_rr(SERVICE_TYPE, TYPE_PTR, CLASS_IN, ttl, encode_dns_name(instance_fqdn)),
        _encode_rr(
            instance_fqdn,
            TYPE_SRV,
            CLASS_FLUSH,
            ttl,
            struct.pack("!HHH", 0, 0, port) + encode_dns_name(host_fqdn),
        ),
        _encode_rr(instance_fqdn, TYPE_TXT, CLASS_FLUSH, ttl, encode_txt_rdata(txt_map)),
    ]
    for ip in valid_ips:
        try:
            answers.append(_encode_rr(host_fqdn, TYPE_A, CLASS_FLUSH, ttl, socket.inet_aton(ip)))
        except OSError:
            continue

    header = struct.pack("!HHHHHH", txid & 0xFFFF, 0x8400, 0, len(answers), 0, 0)
    return header + b"".join(answers)


def build_ptr_query(service_type: str = SERVICE_TYPE, txid: int = 0) -> bytes:
    header = struct.pack("!HHHHHH", txid & 0xFFFF, 0x0000, 1, 0, 0, 0)
    # QU bit (0x8000 | CLASS_IN) requests immediate unicast reply in addition to multicast
    question = encode_dns_name(service_type) + struct.pack("!HH", TYPE_PTR, 0x8001)
    return header + question


def parse_mdns_packet_for_queries(buf: bytes) -> tuple[int, list[tuple[str, int, bool]]] | None:
    if len(buf) < 12:
        return None
    txid, flags, qdcount, _, _, _ = struct.unpack("!HHHHHH", buf[:12])
    if flags & 0x8000 or qdcount == 0:
        return None
    pos = 12
    questions: list[tuple[str, int, bool]] = []
    for _ in range(min(qdcount, 32)):
        qname, pos = decode_dns_name(buf, pos)
        if not qname or pos + 4 > len(buf):
            break
        qtype, qclass = struct.unpack("!HH", buf[pos : pos + 4])
        pos += 4
        unicast_ok = bool(qclass & 0x8000)
        questions.append((qname.lower(), qtype, unicast_ok))
    return txid, questions


def parse_mdns_response_devices(buf: bytes, source_ip: str = "") -> list[dict]:
    if len(buf) < 12:
        return []
    _, flags, qdcount, ancount, nscount, arcount = struct.unpack("!HHHHHH", buf[:12])
    if not (flags & 0x8000):
        return []
    pos = 12
    for _ in range(qdcount):
        _, pos = decode_dns_name(buf, pos)
        pos += 4
        if pos > len(buf):
            return []

    total_rr = min(64, ancount + nscount + arcount)
    srv_map: dict[str, tuple[str, int]] = {}
    txt_map: dict[str, dict[str, str]] = {}
    a_map: dict[str, list[str]] = {}
    oxduck_instances: set[str] = set()

    for _ in range(total_rr):
        if pos >= len(buf):
            break
        name, pos = decode_dns_name(buf, pos)
        if not name or pos + 10 > len(buf):
            break
        rtype, _, _, rdlen = struct.unpack("!HHIH", buf[pos : pos + 10])
        pos += 10
        if pos + rdlen > len(buf):
            break
        rdata = buf[pos : pos + rdlen]
        pos += rdlen
        lname = name.lower()

        if rtype == TYPE_PTR and lname == SERVICE_TYPE:
            inst, _ = decode_dns_name(buf, pos - rdlen)
            if inst:
                oxduck_instances.add(inst.lower())
        elif rtype == TYPE_SRV and rdlen > 6:
            _, _, port = struct.unpack("!HHH", rdata[:6])
            target, _ = decode_dns_name(buf, pos - rdlen + 6)
            srv_map[lname] = (target.lower(), port)
            if lname.endswith("." + SERVICE_TYPE):
                oxduck_instances.add(lname)
        elif rtype == TYPE_TXT:
            txt_map[lname] = decode_txt_rdata(rdata)
            if lname.endswith("." + SERVICE_TYPE):
                oxduck_instances.add(lname)
        elif rtype == TYPE_A and rdlen == 4:
            ip = socket.inet_ntoa(rdata)
            a_map.setdefault(lname, [])
            if ip not in a_map[lname]:
                a_map[lname].append(ip)

    devices: list[dict] = []
    for inst in oxduck_instances:
        txt = txt_map.get(inst, {})
        target_fqdn, port = srv_map.get(inst, ("", int(txt.get("port", "8080") or "8080")))
        ips = list(a_map.get(target_fqdn, []))
        if txt.get("ip") and txt["ip"] not in ips:
            ips.insert(0, txt["ip"])
        if source_ip and source_ip not in ("127.0.0.1", "0.0.0.0") and source_ip not in ips:
            ips.insert(0, source_ip)
        host = txt.get("host") or inst.split(".")[0]
        mdns_host = txt.get("mdns") or f"{host}.local"
        primary_ip = ips[0] if ips else mdns_host
        devices.append(
            {
                "hostname": host,
                "mdns_host": mdns_host,
                "ip": primary_ip,
                "ips": ips,
                "port": port,
                "endpoint": f"{primary_ip}:{port}",
                "mdns_endpoint": f"{mdns_host}:{port}",
                "serial": txt.get("serial", ""),
                "source": "mdns",
            }
        )
    return devices


class MdnsResponder:
    """Lightweight background mDNS responder for `<hostname>.local.` and `_oxbot_duck._tcp.local.`."""

    def __init__(
        self,
        *,
        info_provider: Callable[[], tuple[str, list[str], int, str]],
    ) -> None:
        self._info_provider = info_provider
        self._stop_ev = threading.Event()
        self._thread: threading.Thread | None = None
        self._sock: socket.socket | None = None
        self._joined_ips: set[str] = set()

    def _sync_multicast_memberships(self, sock: socket.socket, ips: list[str]) -> bool:
        added_new = False
        for iface_ip in ["0.0.0.0", *ips]:
            if not iface_ip or iface_ip.startswith("127.") or iface_ip in self._joined_ips:
                continue
            try:
                mreq = socket.inet_aton(MDNS_GROUP) + socket.inet_aton(iface_ip)
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
                self._joined_ips.add(iface_ip)
                if iface_ip != "0.0.0.0":
                    added_new = True
            except OSError:
                continue
        return added_new

    def start(self) -> bool:
        if self._thread is not None and self._thread.is_alive():
            return True
        self._joined_ips.clear()
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                try:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                except OSError:
                    pass
            sock.bind(("", MDNS_PORT))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)
            _, ips, _, _ = self._info_provider()
            self._sync_multicast_memberships(sock, ips)
            if not self._joined_ips:
                sock.close()
                return False
            sock.settimeout(1.0)
            self._sock = sock
        except OSError:
            return False

        self._stop_ev.clear()
        self._thread = threading.Thread(target=self._run, name="ox_mdns", daemon=True)
        self._thread.start()
        return True

    def stop(self) -> None:
        self._stop_ev.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=1.5)
        self._thread = None

    def _run(self) -> None:
        sock = self._sock
        if sock is None:
            return
        last_announce = 0.0
        while not self._stop_ev.is_set():
            _, live_ips, _, _ = self._info_provider()
            if self._sync_multicast_memberships(sock, live_ips):
                last_announce = 0.0
            now = time.monotonic()
            if now - last_announce >= 45.0:
                last_announce = now
                self._announce(sock)
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                break

            parsed = parse_mdns_packet_for_queries(data)
            if parsed is None:
                continue
            txid, questions = parsed
            hostname, ips, port, serial_tail = self._info_provider()
            clean_host = (hostname.split(".")[0].strip() or "oxduck-rk3566").lower()
            host_fqdn = f"{clean_host}.local."
            inst_fqdn = f"{clean_host}.{SERVICE_TYPE}"

            matched = False
            want_unicast = addr[1] != MDNS_PORT
            for qname, qtype, unicast_bit in questions:
                if qname == SERVICE_TYPE and qtype in (TYPE_PTR, TYPE_ANY):
                    matched = True
                    want_unicast = want_unicast or unicast_bit
                elif qname == inst_fqdn and qtype in (TYPE_SRV, TYPE_TXT, TYPE_ANY):
                    matched = True
                    want_unicast = want_unicast or unicast_bit
                elif qname == host_fqdn and qtype in (TYPE_A, TYPE_ANY):
                    matched = True
                    want_unicast = want_unicast or unicast_bit

            if not matched:
                continue
            pkt = build_mdns_response(
                txid=txid if addr[1] != MDNS_PORT else 0,
                hostname=hostname,
                ips=ips,
                port=port,
                serial_tail=serial_tail,
            )
            if want_unicast:
                try:
                    sock.sendto(pkt, addr)
                except OSError:
                    pass
            if addr[1] == MDNS_PORT:
                try:
                    sock.sendto(pkt, (MDNS_GROUP, MDNS_PORT))
                except OSError:
                    pass

    def _announce(self, sock: socket.socket) -> None:
        try:
            hostname, ips, port, serial_tail = self._info_provider()
            pkt = build_mdns_response(txid=0, hostname=hostname, ips=ips, port=port, serial_tail=serial_tail)
            sock.sendto(pkt, (MDNS_GROUP, MDNS_PORT))
        except OSError:
            pass


def _probe_direct_http(endpoint: str, timeout: float = 0.35) -> dict | None:
    try:
        with urllib.request.urlopen(f"http://{endpoint}/api/radxa/health", timeout=timeout) as resp:
            if resp.status != 200:
                return None
            body = json.loads(resp.read().decode("utf-8"))
            sys_info = body.get("result", {}).get("system", {})
            if sys_info.get("companion") != "rk3566":
                return None
            host, port_s = (endpoint.split(":", 1) + ["8080"])[:2]
            hostname = sys_info.get("hostname") or host
            return {
                "hostname": hostname,
                "mdns_host": f"{hostname}.local",
                "ip": host,
                "ips": sys_info.get("ips") or [host],
                "port": int(port_s),
                "endpoint": endpoint,
                "mdns_endpoint": f"{hostname}.local:{port_s}",
                "serial": "",
                "source": "usb-direct" if host.startswith("10.55.") else "http",
            }
    except Exception:
        return None


def discover_companions(
    *,
    timeout: float = 0.5,
    self_entry: dict | None = None,
    probe_usb_direct: bool = True,
) -> list[dict]:
    """Discover all Oxbot Duck RK3566 gateways on LAN (via mDNS) and USB-C direct (`10.55.0.1:8080`)."""
    found_by_key: dict[str, dict] = {}
    if self_entry is not None:
        key = self_entry.get("hostname") or self_entry.get("endpoint", "self")
        found_by_key[key] = {**self_entry, "self": True}

    usb_result: list[dict] = []
    usb_thread: threading.Thread | None = None
    if probe_usb_direct:
        def _usb_job() -> None:
            got = _probe_direct_http("10.55.0.1:8080")
            if got:
                usb_result.append(got)

        usb_thread = threading.Thread(target=_usb_job, daemon=True)
        usb_thread.start()

    sock: socket.socket | None = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)
        sock.bind(("", 0))
        query = build_ptr_query(SERVICE_TYPE, txid=0x4F58)
        try:
            sock.sendto(query, (MDNS_GROUP, MDNS_PORT))
        except OSError:
            pass
        deadline = time.monotonic() + timeout
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            sock.settimeout(min(0.15, rem))
            try:
                pkt, addr = sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                break
            for dev in parse_mdns_response_devices(pkt, source_ip=addr[0]):
                key = dev["hostname"]
                if key in found_by_key:
                    if found_by_key[key].get("self"):
                        continue
                found_by_key[key] = {**dev, "self": False}
    except OSError:
        pass
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    if usb_thread is not None:
        usb_thread.join(timeout=0.4)
        for dev in usb_result:
            key = dev["hostname"]
            if key not in found_by_key:
                found_by_key[key] = {**dev, "self": False}

    return sorted(found_by_key.values(), key=lambda d: (not d.get("self", False), d.get("hostname", "")))
