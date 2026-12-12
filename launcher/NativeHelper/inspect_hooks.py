#!/usr/bin/env python3
"""Disassemble the NativeHelper hook candidates in the production DNF.exe.

The input is the exact 250d78d2 build used by the production launcher.
No game file is modified; this only reads bytes and prints instructions.
"""
from pathlib import Path

import capstone
import pefile

EXE = Path(r"S:\Games\DNF\_work\build\client-v213\DNF.exe")
VAS = [
    0x06E8C273,
    0x03840A30,
    0x02523A05,
    0x021E08B0,
    0x029FFDC0,
    0x0202EBCC,
    0x04D52614,
    0x04D52E04,
    0x03816310,
    0x03313694,
    0x03312304,
]


def va_to_offset(pe, va: int) -> int:
    rva = va - pe.OPTIONAL_HEADER.ImageBase
    for section in pe.sections:
        start = section.VirtualAddress
        end = start + max(section.Misc_VirtualSize, section.SizeOfRawData)
        if start <= rva < end:
            return section.PointerToRawData + (rva - start)
    raise ValueError(f"VA 0x{va:08X} not in any section")


def main():
    pe = pefile.PE(str(EXE), fast_load=True)
    data = EXE.read_bytes()
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_32)
    md.detail = False

    for va in VAS:
        off = va_to_offset(pe, va)
        start = max(0, off - 16)
        chunk = data[start:off + 48]
        print(f"\n=== VA 0x{va:08X} file 0x{off:X} ===")
        print("bytes:", chunk.hex(" "))
        for insn in md.disasm(chunk, va - (off - start)):
            marker = ">>" if insn.address == va else "  "
            print(f"{marker} 0x{insn.address:08X}: {insn.mnemonic:<8} {insn.op_str}")
        if va in (0x06E8C273, 0x02523A05):
            continue


if __name__ == "__main__":
    main()
