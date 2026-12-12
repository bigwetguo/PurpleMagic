// 注入测试用 32 位目标进程：固定镜像基址 0x10000000，存活 60 秒。
// NativeHelperInstall 只接受 0x00400000，因此本目标上应返回 2（未安装）而不是崩溃。
#include <windows.h>

#include <cstdint>
#include <cstdio>

int wmain() {
    const auto base = reinterpret_cast<std::uintptr_t>(GetModuleHandleW(nullptr));
    std::printf("dummy target pid=%lu image_base=0x%08llX\n",
                static_cast<unsigned long>(GetCurrentProcessId()),
                static_cast<unsigned long long>(base));
    std::fflush(stdout);
    Sleep(60000);
    std::printf("dummy target exiting\n");
    return 0;
}
