#include <windows.h>

#include <cstdint>
#include <cstdio>

using VersionFn = std::uint32_t(__cdecl*)();
using InstallFn = std::uint32_t(__cdecl*)(void*);
using StateFn = std::uint32_t(__cdecl*)();
using ProbeFn = void(__cdecl*)(void*);
using U32Fn = std::uint32_t(__cdecl*)();

int main() {
    HMODULE dll = LoadLibraryA("NativeHelper.dll");
    if (dll == nullptr) {
        std::printf("FAIL load NativeHelper.dll\n");
        return 1;
    }
    auto version = reinterpret_cast<VersionFn>(GetProcAddress(dll, "NativeHelperVersion"));
    auto install = reinterpret_cast<InstallFn>(GetProcAddress(dll, "NativeHelperInstall"));
    auto state = reinterpret_cast<StateFn>(GetProcAddress(dll, "NativeHelperInstallState"));
    auto probe = reinterpret_cast<ProbeFn>(GetProcAddress(dll, "NativeHelperProbeResponse"));
    auto lastOpcode = reinterpret_cast<U32Fn>(GetProcAddress(dll, "NativeHelperLastOpcode"));
    auto sawPrivate = reinterpret_cast<U32Fn>(GetProcAddress(dll, "NativeHelperSawPrivateResponse"));
    if (version == nullptr || install == nullptr || state == nullptr ||
        probe == nullptr || lastOpcode == nullptr || sawPrivate == nullptr) {
        std::printf("FAIL missing export\n");
        return 1;
    }
    if (version() != 1) {
        std::printf("FAIL version=%u\n", version());
        return 1;
    }
    // 非 0x00400000 的镜像基址必须被拒绝，且不能写任何内存。
    const std::uint32_t wrong = install(reinterpret_cast<void*>(0x12340000));
    if (wrong != 2) {
        std::printf("FAIL wrong-base install=%u\n", wrong);
        return 1;
    }
    if (state() != 2) {
        std::printf("FAIL state=%u\n", state());
        return 1;
    }
    unsigned char packet[16] = {0};
    *reinterpret_cast<std::uint16_t*>(packet + 1) = 0x7F30;
    probe(packet);
    if (lastOpcode() != 0x7F30 || sawPrivate() != 1) {
        std::printf("FAIL probe opcode=%u private=%u\n", lastOpcode(), sawPrivate());
        return 1;
    }
    std::printf("ok   version=1\n");
    std::printf("ok   wrong base rejected without writes\n");
    std::printf("ok   state=HooksPending\n");
    std::printf("ok   packet probe sees 0x7F30\n");
    std::printf("native helper install safety tests passed\n");
    return 0;
}
