#!/usr/bin/env python3
"""Verify NativeHelper.dll is PE32 x86 and exports the expected symbols."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DLL = ROOT / "NativeHelper.dll"
DUMPBIN = Path(r"C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx86\x86\dumpbin.exe")


def run(*args):
    return subprocess.run(args, capture_output=True, text=True, check=False)


def main():
    if not DLL.exists():
        print(f"missing {DLL}")
        return 1
    headers = run(str(DUMPBIN), "/headers", str(DLL)).stdout
    exports = run(str(DUMPBIN), "/exports", str(DLL)).stdout
    checks = {
        "machine x86": "machine (x86)" in headers.lower() or "14C" in headers,
        "dll": "DLL" in headers,
        "version export": "NativeHelperVersion" in exports,
        "install export": "NativeHelperInstall" in exports,
        "state export": "NativeHelperInstallState" in exports,
        "input hit export": "NativeHelperInputHits" in exports,
        "response hit export": "NativeHelperResponseHits" in exports,
        "last opcode export": "NativeHelperLastOpcode" in exports,
        "last packet export": "NativeHelperLastPacket" in exports,
        "private response export": "NativeHelperSawPrivateResponse" in exports,
        "probe export": "NativeHelperProbeResponse" in exports,
    }
    for name, ok in checks.items():
        print(("ok   " if ok else "FAIL ") + name)
    if not all(checks.values()):
        print(headers[-2000:])
        print(exports[-2000:])
        return 1
    print("native helper verification passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
