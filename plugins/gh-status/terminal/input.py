#!/usr/bin/env -S uv run --no-project --python >=3.14
"""Relay native Windows console input to the local Node dashboard."""

import ctypes as c
import json
import msvcrt
import os
import struct
import sys
import time
from ctypes import wintypes as w

WAIT_TIMEOUT, CTRL_C, MOUSE_EVENT, WINDOW_SIZE, WHEEL = 258, 3, 2, 4, 4


class Record(c.Structure):
    """A Windows INPUT_RECORD with a 16-byte event union."""

    _fields_ = [("kind", w.WORD), ("pad", w.WORD), ("body", c.c_byte * 16)]


kernel = c.WinDLL("kernel32", use_last_error=True)
handle = w.HANDLE(msvcrt.get_osfhandle(sys.stdin.fileno()))
mode = w.DWORD()
if not kernel.GetConsoleMode(handle, c.byref(mode)):
    raise c.WinError(c.get_last_error())
# Mouse and resize events, no line buffering, echo, quick edit or VT input.
if not kernel.SetConsoleMode(handle, (mode.value | 0x98) & ~0x247):
    raise c.WinError(c.get_last_error())
record, count = Record(), w.DWORD()
pressed = False


def send(*args: object) -> None:
    """Emit one JSON event."""
    sys.stdout.write(json.dumps(args) + "\n")
    sys.stdout.flush()


try:
    kernel.OpenProcess.restype = w.HANDLE
    parent = w.HANDLE(kernel.OpenProcess(0x100000, 0, int(sys.argv[1])))
    if not parent:
        raise c.WinError(c.get_last_error())
    console = w.HANDLE(msvcrt.get_osfhandle(os.open("CONOUT$", os.O_RDWR)))

    def dimensions() -> tuple[int, int]:
        """Read the visible window size, independent of scrollback."""
        info = (c.c_short * 11)()
        if not kernel.GetConsoleScreenBufferInfo(console, c.byref(info)):
            raise c.WinError(c.get_last_error())
        return info[7] - info[5] + 1, info[8] - info[6] + 1

    size = dimensions()
    send("ready", *size)
    check_at = 0
    while kernel.WaitForSingleObject(parent, 0) == WAIT_TIMEOUT:
        if time.monotonic() >= check_at:
            current = dimensions()
            if current != size:
                size = current
                send("resize", *size)
            check_at = time.monotonic() + 0.5
        if kernel.WaitForSingleObject(handle, 200) != 0:
            continue
        if not kernel.ReadConsoleInputW(handle, c.byref(record), 1, c.byref(count)):
            break
        if record.kind == 1:
            down, _, key, _, char, state = struct.unpack("<IHHHHI", record.body)
            if down:
                send("key", key, chr(char), state)
                if char == CTRL_C:
                    break
        elif record.kind == MOUSE_EVENT:
            x, y, buttons, _, flags = struct.unpack("<hhIII", record.body)
            if flags == WHEEL:
                send("scroll", 3 if buttons & 0x80000000 else -3)
            elif flags == 0:
                if buttons & 1 and not pressed:
                    send("click", x, y)
                pressed = bool(buttons & 1)
        elif record.kind == WINDOW_SIZE:
            check_at = 0
finally:
    kernel.SetConsoleMode(handle, mode)
