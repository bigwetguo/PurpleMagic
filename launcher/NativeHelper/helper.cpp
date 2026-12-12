#include "helper_core.h"

#include <windows.h>

namespace {

constexpr std::uintptr_t kImageBase = 0x00400000;
constexpr std::uintptr_t kInputHook = 0x06E8C273;
constexpr std::uintptr_t kInputCave = 0x06E8C27D;
constexpr std::uintptr_t kResponseHook = 0x02523A05;
constexpr std::uintptr_t kResponseCave = 0x06E8C300;
constexpr std::uintptr_t kInputSlot = 0x06E8C2C0;
constexpr std::uintptr_t kResponseSlot = 0x06E8C2C4;

const unsigned char kInputOriginal[5] = {0xE8, 0x32, 0x15, 0x11, 0x00};
const unsigned char kResponseOriginal[7] = {0x0F, 0xB7, 0x4F, 0x01, 0x83, 0xC4, 0x10};

volatile LONG g_install_state = static_cast<LONG>(nh::InstallState::HooksPending);
volatile LONG g_input_hits = 0;
volatile LONG g_response_hits = 0;
volatile LONG g_last_opcode = 0;
volatile LONG g_last_packet = 0;
volatile LONG g_private_seen = 0;

bool SameBytes(std::uintptr_t address, const unsigned char* expected, std::size_t size) {
    const auto* actual = reinterpret_cast<const unsigned char*>(address);
    for (std::size_t i = 0; i < size; ++i) {
        if (actual[i] != expected[i]) {
            return false;
        }
    }
    return true;
}

bool Protect(std::uintptr_t address, std::size_t size, DWORD& old_protect) {
    return VirtualProtect(reinterpret_cast<void*>(address), size, PAGE_EXECUTE_READWRITE, &old_protect) != 0;
}

void Restore(std::uintptr_t address, std::size_t size, DWORD old_protect) {
    DWORD ignored = 0;
    VirtualProtect(reinterpret_cast<void*>(address), size, old_protect, &ignored);
}

void WriteRelativeJump(std::uintptr_t from, std::uintptr_t to) {
    // E9 rel32，from 处必须是 5 字节可写代码。
    auto* code = reinterpret_cast<unsigned char*>(from);
    const std::intptr_t delta = static_cast<std::intptr_t>(to) - static_cast<std::intptr_t>(from + 5);
    code[0] = 0xE9;
    *reinterpret_cast<std::int32_t*>(code + 1) = static_cast<std::int32_t>(delta);
}

std::size_t BuildTrampoline(std::uintptr_t cave, std::uintptr_t slot, std::uintptr_t resume) {
    // pushfd; pushad; call dword ptr [slot]; popad; popfd; jmp resume
    auto* code = reinterpret_cast<unsigned char*>(cave);
    std::size_t i = 0;
    code[i++] = 0x9C;              // pushfd
    code[i++] = 0x60;              // pushad
    code[i++] = 0x57;              // push edi (packet pointer)
    code[i++] = 0xFF;              // call dword ptr [slot]
    code[i++] = 0x15;
    *reinterpret_cast<std::uint32_t*>(code + i) = static_cast<std::uint32_t>(slot);
    i += 4;
    code[i++] = 0x83;              // add esp, 4
    code[i++] = 0xC4;
    code[i++] = 0x04;
    code[i++] = 0x61;              // popad
    code[i++] = 0x9D;              // popfd
    code[i++] = 0xE9;              // jmp resume
    const std::intptr_t delta = static_cast<std::intptr_t>(resume) - static_cast<std::intptr_t>(cave + i + 4);
    *reinterpret_cast<std::int32_t*>(code + i) = static_cast<std::int32_t>(delta);
    i += 4;
    return i;
}

extern "C" void __cdecl NativeHelperInputHook(std::uint32_t packet) {
    (void)packet;
    InterlockedIncrement(&g_input_hits);
}

extern "C" void __cdecl NativeHelperResponseHook(std::uint32_t packet) {
    InterlockedIncrement(&g_response_hits);
    if (packet == 0) {
        return;
    }
    // packet 指向 16 字节包头，opcode 位于 +1（u16）。
    const auto* bytes = reinterpret_cast<const std::uint8_t*>(packet);
    const auto opcode = *reinterpret_cast<const std::uint16_t*>(bytes + 1);
    InterlockedExchange(&g_last_opcode, static_cast<LONG>(opcode));
    InterlockedExchange(&g_last_packet, static_cast<LONG>(packet));
    if (opcode == 0x7F30) {
        InterlockedExchange(&g_private_seen, 1);
    }
}

}  // namespace

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperVersion() {
    return nh::kProtocolVersion;
}

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperInstallState() {
    return static_cast<std::uint32_t>(g_install_state);
}

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperInputHits() {
    return static_cast<std::uint32_t>(InterlockedCompareExchange(&g_input_hits, 0, 0));
}

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperResponseHits() {
    return static_cast<std::uint32_t>(InterlockedCompareExchange(&g_response_hits, 0, 0));
}

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperLastOpcode() {
    return static_cast<std::uint32_t>(InterlockedCompareExchange(&g_last_opcode, 0, 0));
}

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperLastPacket() {
    return static_cast<std::uint32_t>(InterlockedCompareExchange(&g_last_packet, 0, 0));
}

extern "C" __declspec(dllexport) void __cdecl NativeHelperProbeResponse(void* packet) {
    NativeHelperResponseHook(static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(packet)));
}

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperSawPrivateResponse() {
    return static_cast<std::uint32_t>(InterlockedCompareExchange(&g_private_seen, 0, 0));
}

extern "C" __declspec(dllexport) std::uint32_t __cdecl NativeHelperInstall(void* module_base) {
    if (g_install_state == static_cast<LONG>(nh::InstallState::Installed)) {
        return static_cast<std::uint32_t>(nh::InstallState::Installed);
    }
    if (module_base == nullptr) {
        module_base = GetModuleHandleW(nullptr);
    }
    if (reinterpret_cast<std::uintptr_t>(module_base) != kImageBase) {
        return static_cast<std::uint32_t>(nh::InstallState::HooksPending);
    }
    if (!SameBytes(kInputHook, kInputOriginal, sizeof(kInputOriginal)) ||
        !SameBytes(kResponseHook, kResponseOriginal, sizeof(kResponseOriginal))) {
        // 不是 250d78d2 的当前布局，拒绝写内存。
        return static_cast<std::uint32_t>(nh::InstallState::HooksPending);
    }

    DWORD old_code = 0;
    if (!Protect(kResponseHook, 0x1000, old_code)) {
        return static_cast<std::uint32_t>(nh::InstallState::HooksPending);
    }

    // 数据洞放 DLL 内函数指针；重建节本身是 RWX，仍按页保护一次。
    DWORD old_cave = 0;
    Protect(kInputCave & ~0xFFFu, 0x1000, old_cave);
    *reinterpret_cast<std::uint32_t*>(kInputSlot) = static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(&NativeHelperInputHook));
    *reinterpret_cast<std::uint32_t*>(kResponseSlot) = static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(&NativeHelperResponseHook));

    BuildTrampoline(kInputCave, kInputSlot, 0x06F9D7AA);
    BuildTrampoline(kResponseCave, kResponseSlot, 0x02523A0C);

    WriteRelativeJump(kInputHook, kInputCave);
    // 7 字节补丁：E9 rel32 + 2 个 NOP
    WriteRelativeJump(kResponseHook, kResponseCave);
    auto* response = reinterpret_cast<unsigned char*>(kResponseHook);
    response[5] = 0x90;
    response[6] = 0x90;

    FlushInstructionCache(GetCurrentProcess(), reinterpret_cast<void*>(kInputCave), 0x20);
    FlushInstructionCache(GetCurrentProcess(), reinterpret_cast<void*>(kResponseCave), 0x20);
    FlushInstructionCache(GetCurrentProcess(), reinterpret_cast<void*>(kInputHook), 0x10);
    FlushInstructionCache(GetCurrentProcess(), reinterpret_cast<void*>(kResponseHook), 0x10);

    Restore(kInputCave & ~0xFFFu, 0x1000, old_cave);
    Restore(kResponseHook, 0x1000, old_code);
    g_install_state = static_cast<LONG>(nh::InstallState::Installed);
    return static_cast<std::uint32_t>(nh::InstallState::Installed);
}

BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID reserved) {
    (void)reserved;
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(module);
    }
    return TRUE;
}
