"""High-speed UART4 / USB client and 10 Hz DRIVE controller for FLOW AIO45.

Works out-of-the-box with zero pip dependencies on Linux / macOS via POSIX
`termios` (including 1,500,000 baud on `/dev/ttyS4`), and automatically uses
`pyserial` when installed.
"""
from __future__ import annotations

from collections.abc import Callable
import fcntl
import os
from pathlib import Path
import select
import struct
import sys
import termios
import threading
import time
from typing import Protocol

from .protocol import (
    AUX_PORT,
    DISARM,
    DRIVE,
    INFO,
    MODELS,
    OK,
    SOUND,
    STATUS,
    BridgeError,
    BridgeInfo,
    BridgeStatusError,
    FrameDecoder,
    ProtocolError,
    ResponseTimeout,
    decode_aux_port,
    decode_cues,
    decode_info,
    decode_model_info,
    decode_status,
    encode_drive,
    encode_frame,
    status_of,
)

DEFAULT_UART_PORT = "/dev/ttyS4"
DEFAULT_UART_BAUD = 1_500_000


class SerialTransport(Protocol):
    def read(self, size: int) -> bytes: ...
    def write(self, data: bytes) -> int: ...
    def close(self) -> None: ...


class PosixSerialPort:
    """Zero-dependency raw 8N1 POSIX serial transport supporting 1.5 Mbaud."""

    _BAUD_ATTRS: dict[int, str] = {
        9600: "B9600",
        19200: "B19200",
        38400: "B38400",
        57600: "B57600",
        115200: "B115200",
        230400: "B230400",
        460800: "B460800",
        921600: "B921600",
        1000000: "B1000000",
        1500000: "B1500000",
    }
    _MACOS_IOSSIOSPEED = 0x80085402

    def __init__(self, port: str, baud: int = DEFAULT_UART_BAUD, timeout: float = 0.05) -> None:
        self.port = port
        self.baud = baud
        self.timeout = timeout
        flags = os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK
        self._fd: int | None = os.open(port, flags)
        try:
            self._configure(self._fd, baud)
            termios.tcflush(self._fd, termios.TCIOFLUSH)
        except Exception:
            self.close()
            raise

    @classmethod
    def _configure(cls, fd: int, baud: int) -> None:
        attrs = termios.tcgetattr(fd)
        # Raw 8N1, no flow control, local + receiver enabled
        attrs[0] = 0  # iflag
        attrs[1] = 0  # oflag
        attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL  # cflag
        attrs[3] = 0  # lflag
        attrs[6][termios.VMIN] = 0
        attrs[6][termios.VTIME] = 0

        baud_const = getattr(termios, cls._BAUD_ATTRS.get(baud, ""), None)
        if baud_const is not None:
            attrs[4] = baud_const
            attrs[5] = baud_const
            termios.tcsetattr(fd, termios.TCSANOW, attrs)
        elif sys.platform == "darwin":
            attrs[4] = termios.B115200
            attrs[5] = termios.B115200
            termios.tcsetattr(fd, termios.TCSANOW, attrs)
            fcntl.ioctl(fd, cls._MACOS_IOSSIOSPEED, struct.pack("Q", baud))
        else:
            raise ValueError(f"unsupported POSIX baud rate without pyserial: {baud}")

    def read(self, size: int = 1024) -> bytes:
        if self._fd is None:
            return b""
        ready, _, _ = select.select([self._fd], [], [], self.timeout)
        if not ready:
            return b""
        try:
            return os.read(self._fd, size)
        except BlockingIOError:
            return b""

    def write(self, data: bytes) -> int:
        if self._fd is None:
            raise BridgeError("serial port is closed")
        view = memoryview(data)
        sent = 0
        deadline = time.monotonic() + max(0.2, self.timeout * 4)
        while sent < len(view):
            _, writable, _ = select.select([], [self._fd], [], max(0.01, deadline - time.monotonic()))
            if not writable:
                break
            n = os.write(self._fd, view[sent:])
            sent += n
        return sent

    def close(self) -> None:
        if self._fd is not None:
            fd, self._fd = self._fd, None
            try:
                os.close(fd)
            except OSError:
                pass


def open_serial_port(
    port: str = DEFAULT_UART_PORT,
    baud: int = DEFAULT_UART_BAUD,
    timeout: float = 0.05,
) -> SerialTransport:
    """Open `port` via `pyserial` when installed, otherwise `PosixSerialPort`."""
    try:
        import serial  # type: ignore[import-not-found]

        return serial.Serial(port=port, baudrate=baud, timeout=timeout, write_timeout=0.2)
    except ImportError:
        return PosixSerialPort(port=port, baud=baud, timeout=timeout)


def find_aio45_port(prefer: str = DEFAULT_UART_PORT) -> str:
    """Locate the AIO45 UART4 link (`/dev/ttyS4`) or a USB CDC port."""
    if Path(prefer).exists():
        return prefer
    for candidate in sorted(Path("/dev").glob("ttyACM*")) + sorted(Path("/dev").glob("cu.usbmodem*")):
        return str(candidate)
    return prefer


class Aio45Client:
    """Thread-safe FLOW AIO45 OX binary protocol client."""

    def __init__(
        self,
        transport: SerialTransport | None = None,
        *,
        port: str = DEFAULT_UART_PORT,
        baud: int = DEFAULT_UART_BAUD,
        timeout: float = 0.35,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.port_name = port
        self.baud = baud
        self.transport = transport if transport is not None else open_serial_port(port, baud)
        self.timeout = timeout
        self.clock = clock
        self.decoder = FrameDecoder()
        self._seq = 0
        self._closed = False
        self._lock = threading.RLock()

    def __enter__(self) -> Aio45Client:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._closed = True
                self.transport.close()

    def request(self, opcode: int, payload: bytes = b"") -> bytes:
        with self._lock:
            if self._closed:
                raise BridgeError("Aio45Client is closed")
            self._seq = (self._seq + 1) & 0xFFFF
            seq = self._seq
            wire = encode_frame(opcode, seq, payload)
            if self.transport.write(wire) != len(wire):
                raise BridgeError("incomplete UART/USB write to AIO45")
            deadline = self.clock() + self.timeout
            while self.clock() < deadline:
                frame = self.decoder.pop()
                if frame is None:
                    chunk = self.transport.read(1024)
                    if chunk:
                        self.decoder.feed(chunk)
                    continue
                if frame.seq != seq:
                    continue
                if frame.opcode != (opcode | 0x80):
                    raise ProtocolError(f"unexpected reply opcode 0x{frame.opcode:02x}")
                if not frame.payload:
                    raise ProtocolError("empty reply payload missing status byte")
                st = frame.payload[0]
                if st == OK:
                    return frame.payload[1:]
                if len(frame.payload) < 2 or status_of(frame.payload[1]) != st:
                    raise ProtocolError("malformed failure reply from AIO45")
                raise BridgeStatusError(st, frame.payload[1], frame.payload[2:])
            raise ResponseTimeout(f"AIO45 did not reply within {self.timeout:.2f} s on {self.port_name}")

    def info(self) -> BridgeInfo:
        return decode_info(self.request(INFO))

    def status(self) -> dict:
        return decode_status(self.request(STATUS))

    def disarm(self) -> None:
        """Broadcast immediate servo torque-off (`DISARM`)."""
        self.request(DISARM)

    def model_info(self, slot: int) -> dict:
        if not 0 <= slot < 15:
            raise ValueError("slot must be 0..14")
        return decode_model_info(self.request(MODELS, bytes([0, slot])))

    def installed_models(self, status_snapshot: dict | None = None) -> dict[int, dict]:
        """Return `{slot: model_info}` for all non-empty slots."""
        st = status_snapshot if status_snapshot is not None else self.status()
        out: dict[int, dict] = {}
        for slot, code in enumerate(st["model_status"]):
            if code != 0:
                info = self.model_info(slot)
                if info["slot_state"] == 1:
                    out[slot] = info
        return out

    def aux_port(self) -> dict:
        return decode_aux_port(self.request(AUX_PORT))

    def read_sound_cues(self) -> dict | None:
        """Read SOUND 0x04 if SOUND is enabled; returns None when UART7 is in computer mode."""
        try:
            return decode_cues(self.request(SOUND, b"\x04"))
        except BridgeStatusError as exc:
            if exc.name == "ABSENT":
                return None
            raise

    def drive_once(
        self,
        *,
        stand: bool = True,
        mouth: bool = False,
        slot: int = 0,
        forward: int = 0,
        left: int = 0,
        turn: int = 0,
    ) -> dict:
        """Send one DRIVE packet and return the decoded STATUS reply."""
        payload = encode_drive(
            stand=stand,
            mouth=mouth,
            slot=slot,
            forward=forward,
            left=left,
            turn=turn,
        )
        return decode_status(self.request(DRIVE, payload))


class DriveSession:
    """10 Hz background DRIVE controller (`protocol.md` 6.17).

    Handles the firmware's safety rule that requires one `stand=False` priming
    frame before `stand=True` takes effect after boot, stop, or >1 s idle, and
    keeps refreshing the command every `period_s` (default 0.10 s) so the 250 ms
    command zeroing and 1.0 s torque-off watchdog never trip unintentionally.
    """

    def __init__(
        self,
        client: Aio45Client,
        *,
        period_s: float = 0.10,
        on_status: Callable[[dict], None] | None = None,
    ) -> None:
        self.client = client
        self.period_s = period_s
        self.on_status = on_status
        self._lock = threading.Lock()
        self._stand = False
        self._mouth = False
        self._slot = 0
        self._forward = 0
        self._left = 0
        self._turn = 0
        self._primed = False
        self._latest_status: dict | None = None
        self._stop_evt = threading.Event()
        self._thread: threading.Thread | None = None

    @property
    def latest_status(self) -> dict | None:
        return self._latest_status

    def start(self) -> DriveSession:
        if self._thread is not None and self._thread.is_alive():
            return self
        self._stop_evt.clear()
        self._primed = False
        self._thread = threading.Thread(target=self._loop, name="oxduck-drive", daemon=True)
        self._thread.start()
        return self

    def stop(self, *, release_torque: bool = True) -> None:
        self._stop_evt.set()
        if self._thread is not None:
            self._thread.join(timeout=1.0)
            self._thread = None
        if release_torque:
            try:
                self.client.drive_once(stand=False)
            except BridgeError:
                pass

    def __enter__(self) -> DriveSession:
        return self.start()

    def __exit__(self, *_: object) -> None:
        self.stop(release_torque=True)

    def stand_up(self) -> None:
        with self._lock:
            self._stand = True

    def sit_limp(self) -> None:
        with self._lock:
            self._stand = False
            self._forward = 0
            self._left = 0
            self._turn = 0
            self._mouth = False
            self._slot = 0

    def set_velocity(self, forward: int = 0, left: int = 0, turn: int = 0) -> None:
        with self._lock:
            self._forward = max(-100, min(100, int(forward)))
            self._left = max(-100, min(100, int(left)))
            self._turn = max(-100, min(100, int(turn)))

    def set_mouth(self, open_mouth: bool) -> None:
        with self._lock:
            self._mouth = bool(open_mouth)

    def trigger_slot(self, slot: int) -> None:
        if not 0 <= slot < 15:
            raise ValueError("slot must be 0..14")
        with self._lock:
            self._slot = slot

    def _loop(self) -> None:
        while not self._stop_evt.is_set():
            t0 = time.monotonic()
            with self._lock:
                if self._stand and not self._primed:
                    stand, mouth, slot, fwd, left, turn = False, False, 0, 0, 0, 0
                    self._primed = True
                else:
                    stand = self._stand
                    mouth = self._mouth
                    slot = self._slot
                    fwd, left, turn = self._forward, self._left, self._turn
                    if not stand:
                        self._primed = True
            try:
                st = self.client.drive_once(
                    stand=stand,
                    mouth=mouth,
                    slot=slot,
                    forward=fwd,
                    left=left,
                    turn=turn,
                )
                self._latest_status = st
                if self.on_status is not None:
                    self.on_status(st)
            except BridgeError:
                self._primed = False
            elapsed = time.monotonic() - t0
            self._stop_evt.wait(max(0.01, self.period_s - elapsed))
