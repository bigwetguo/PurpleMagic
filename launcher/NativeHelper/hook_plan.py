#!/usr/bin/env python3
"""Build a dry-run hook plan for NativeHelper. Read-only: never writes DNF.exe."""
from pathlib import Path
import struct

import capstone
import pefile

EXE = Path(r"S:\Games\DNF\_work\build\client-v213\DNF.exe")
IMAGE_BASE = 0x00400000

HOOKS = [
    {
        "name": "input_post_process",
        "va": 0x06E8C273,
        "expect": bytes.fromhex("E8 32 15 11 00"),
        "cave": 0x06E8C27D,
        "slot": 0x06E8C2C0,
        "resume": 0x06F9D7AA,
        "patch_len": 5,
    },
    {
        "name": "private_response",
        "va": 0x02523A05,
        "expect": bytes.fromhex("0F B7 4F 01 83 C4 10"),
        "cave": 0x06E8C300,
        "slot": 0x06E8C2C4,
        "resume": 0x02523A0C,
        "patch_len": 7,
    },
]


def va_to_offset(pe, va: int) -> int:
    rva = va - IMAGE_BASE
    for section in pe.sections:
        start = section.VirtualAddress
        end = start + max(section.Misc_VirtualSize, section.SizeOfRawData)
        if start <= rva < end:
            return section.PointerToRawData + (rva - start)
    raise ValueError(f"VA 0x{va:08X} not mapped")


def rel32(src_next: int, dst: int) -> bytes:
    delta = dst - src_next
    if not -(1 << 31) <= delta < (1 << 31):
        raise ValueError(f"relative jump out of range: {delta}")
    return struct.pack("<i", delta)


def trampoline(hook, cave_va: int) -> bytes:
    # pushfd; pushad; push edi; call dword ptr [slot]; add esp,4; popad; popfd; jmp resume
    code = b"\x9C\x60\x57\xFF\x15" + struct.pack("<I", hook["slot"]) + b"\x83\xC4\x04\x61\x9D\xE9"
    code += rel32(cave_va + len(code) + 4, hook["resume"])
    return code


def main():
    pe = pefile.PE(str(EXE), fast_load=True)
    data = EXE.read_bytes()
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_32)

    for hook in HOOKS:
        off = va_to_offset(pe, hook["va"])
        actual = data[off:off + len(hook["expect"])]
        if actual != hook["expect"]:
            raise SystemExit(f"{hook['name']}: bytes changed: {actual.hex(' ')}")
        cave_off = va_to_offset(pe, hook["cave"])
        if any(data[cave_off:cave_off + 64]):
            raise SystemExit(f"{hook['name']}: cave not zero-filled at 0x{hook['cave']:08X}")

        patch = b"\xE9" + rel32(hook["va"] + 5, hook["cave"])
        if hook["patch_len"] > 5:
            patch += b"\x90" * (hook["patch_len"] - 5)
        code = trampoline(hook, hook["cave"])

        print(f"\n=== {hook['name']} ===")
        print(f"hook   0x{hook['va']:08X}  file 0x{off:X}")
        print(f"patch  {patch.hex(' '):<24} ({len(patch)} bytes)")
        print(f"cave   0x{hook['cave']:08X}  file 0x{cave_off:X}")
        print(f"resume 0x{hook['resume']:08X}")
        print("trampoline:")
        for insn in md.disasm(code, hook["cave"]):
            print(f"  0x{insn.address:08X}: {insn.mnemonic:<8} {insn.op_str}")
        print("dry-run only; no bytes written")


if __name__ == "__main__":
    main()
