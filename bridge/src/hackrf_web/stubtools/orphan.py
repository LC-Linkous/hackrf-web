"""On Windows: end a stand-in whose launcher was ended without it.

The launcher is a .bat, so hackrfpy's child is cmd.exe, with Python under it (and with a
virtual environment, a small starter in between). Windows does not end children with their
parent: without this, a tone whose cmd.exe is killed would hold the simulated board for
minutes. The real tools are one program and don't need it.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import sys
import threading


def follow_launcher() -> None:
    """Exit as soon as the cmd.exe that started this has gone. Elsewhere: nothing."""
    if sys.platform != "win32" or not os.environ.get("HACKRF_WEB_STUB_DIR"):
        return
    threading.Thread(target=_follow, name="launcher", daemon=True).start()


if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    _QUERY, _SYNCHRONIZE, _NO_SUCH_PROCESS = 0x1000, 0x100000, 87

    class _Basic(ctypes.Structure):                 # PROCESS_BASIC_INFORMATION
        _fields_ = [("a", ctypes.c_void_p), ("b", ctypes.c_void_p), ("c", ctypes.c_void_p * 2),
                    ("pid", ctypes.c_void_p), ("parent", ctypes.c_void_p)]

    def _follow() -> None:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        ntdll = ctypes.WinDLL("ntdll")
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD,
                                                   wintypes.LPWSTR,
                                                   ctypes.POINTER(wintypes.DWORD)]
        ntdll.NtQueryInformationProcess.argtypes = [
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.ULONG, ctypes.c_void_p]
        pid = os.getppid()
        for _ in range(4):                          # the starter, then cmd.exe
            process = k32.OpenProcess(_QUERY | _SYNCHRONIZE, False, pid)
            if not process:
                if ctypes.get_last_error() == _NO_SUCH_PROCESS:
                    os._exit(1)                     # it has gone already
                return
            size = wintypes.DWORD(1024)
            name = ctypes.create_unicode_buffer(size.value)
            k32.QueryFullProcessImageNameW(process, 0, name, ctypes.byref(size))
            if name.value.lower().endswith("\\cmd.exe"):
                k32.WaitForSingleObject(process, 0xFFFFFFFF)
                os._exit(1)
            about = _Basic()
            if ntdll.NtQueryInformationProcess(process, 0, ctypes.byref(about),
                                               ctypes.sizeof(about), None):
                return
            pid = about.parent or 0
else:
    def _follow() -> None:
        pass
