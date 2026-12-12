// NativeInjector：32 位辅助注入器。
//
// 用法：NativeInjector.exe <pid> <dll_path>
// 职责：把 NativeHelper.dll 注入目标 32 位进程，并调用其 NativeHelperInstall(module_base)。
// 退出码：0 安装成功；2 安装器拒绝或未安装；3 注入失败；1 参数/环境错误。

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace {

constexpr DWORD kExitSuccess = 0;
constexpr DWORD kExitUsage = 1;
constexpr DWORD kExitRejected = 2;
constexpr DWORD kExitFailure = 3;
constexpr DWORD kRemoteTimeoutMs = 30000;
constexpr std::size_t kMaxPathChars = 4096;

using ThreadStart = DWORD(WINAPI*)(LPVOID);

void Out(const std::wstring& text) {
    const int bytes = WideCharToMultiByte(CP_UTF8, 0, text.c_str(), static_cast<int>(text.size()),
                                          nullptr, 0, nullptr, nullptr);
    if (bytes > 0) {
        std::string utf8(static_cast<std::size_t>(bytes), '\0');
        WideCharToMultiByte(CP_UTF8, 0, text.c_str(), static_cast<int>(text.size()),
                            utf8.data(), bytes, nullptr, nullptr);
        std::fwrite(utf8.data(), 1, utf8.size(), stdout);
    }
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

std::wstring Hex(std::uintptr_t value) {
    wchar_t buffer[32] = {};
    swprintf_s(buffer, L"0x%08llX", static_cast<unsigned long long>(value));
    return buffer;
}

std::wstring Win32Message(DWORD code) {
    wchar_t* raw = nullptr;
    const DWORD length = FormatMessageW(
        FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        nullptr, code, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT),
        reinterpret_cast<wchar_t*>(&raw), 0, nullptr);
    std::wstring text = length > 0 && raw != nullptr ? std::wstring(raw, length) : std::wstring();
    if (raw != nullptr) {
        LocalFree(raw);
    }
    while (!text.empty() && (text.back() == L'\r' || text.back() == L'\n' || text.back() == L' ')) {
        text.pop_back();
    }
    if (text.empty()) {
        text = L"未知错误";
    }
    wchar_t code_text[32] = {};
    swprintf_s(code_text, L"0x%08lX", code);
    return std::wstring(code_text) + L" " + text;
}

bool ReadWholeFile(const std::wstring& path, std::vector<std::uint8_t>& out, std::wstring& error) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                              OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        error = L"读取本地 DLL 失败：" + Win32Message(GetLastError());
        return false;
    }
    LARGE_INTEGER size = {};
    if (!GetFileSizeEx(file, &size) || size.QuadPart <= 0 || size.QuadPart > 64LL * 1024 * 1024) {
        error = L"DLL 文件大小无效或超过 64MB。";
        CloseHandle(file);
        return false;
    }
    out.resize(static_cast<std::size_t>(size.QuadPart));
    std::size_t done = 0;
    while (done < out.size()) {
        DWORD chunk = 0;
        const DWORD want = static_cast<DWORD>(out.size() - done);
        if (!ReadFile(file, out.data() + done, want, &chunk, nullptr) || chunk == 0) {
            error = L"读取 DLL 内容失败：" + Win32Message(GetLastError());
            CloseHandle(file);
            return false;
        }
        done += chunk;
    }
    CloseHandle(file);
    return true;
}

bool RvaToOffset(const IMAGE_NT_HEADERS32& nt, const std::vector<std::uint8_t>& image, DWORD rva,
                 DWORD& offset) {
    const IMAGE_SECTION_HEADER* section = IMAGE_FIRST_SECTION(&nt);
    for (WORD i = 0; i < nt.FileHeader.NumberOfSections; ++i) {
        const DWORD span = section[i].Misc.VirtualSize > section[i].SizeOfRawData
                               ? section[i].Misc.VirtualSize
                               : section[i].SizeOfRawData;
        if (rva >= section[i].VirtualAddress && rva < section[i].VirtualAddress + span) {
            const std::uint64_t file_offset = static_cast<std::uint64_t>(rva) -
                                              section[i].VirtualAddress +
                                              section[i].PointerToRawData;
            if (file_offset >= image.size()) {
                return false;
            }
            offset = static_cast<DWORD>(file_offset);
            return true;
        }
    }
    return false;
}

// 在本地 DLL 映像里查找导出函数相对模块基址的 RVA。
bool FindExportRva(const std::vector<std::uint8_t>& image, const char* name, DWORD& rva,
                   std::wstring& error) {
    if (image.size() < sizeof(IMAGE_DOS_HEADER)) {
        error = L"DLL 文件过小，不是有效 PE。";
        return false;
    }
    const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(image.data());
    if (dos->e_magic != IMAGE_DOS_SIGNATURE || dos->e_lfanew <= 0 ||
        static_cast<std::size_t>(dos->e_lfanew) + sizeof(IMAGE_NT_HEADERS32) > image.size()) {
        error = L"DOS 头无效。";
        return false;
    }
    const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS32*>(image.data() + dos->e_lfanew);
    if (nt->Signature != IMAGE_NT_SIGNATURE || nt->OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR32_MAGIC) {
        error = L"DLL 不是 PE32 映像。";
        return false;
    }
    if (nt->FileHeader.Machine != IMAGE_FILE_MACHINE_I386) {
        error = L"DLL 不是 x86 机器类型。";
        return false;
    }
    const IMAGE_DATA_DIRECTORY& directory =
        nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT];
    if (directory.VirtualAddress == 0 || directory.Size == 0) {
        error = L"DLL 没有导出表。";
        return false;
    }
    DWORD export_offset = 0;
    if (!RvaToOffset(*nt, image, directory.VirtualAddress, export_offset) ||
        export_offset + sizeof(IMAGE_EXPORT_DIRECTORY) > image.size()) {
        error = L"导出表 RVA 无法映射到文件偏移。";
        return false;
    }
    const auto* exports = reinterpret_cast<const IMAGE_EXPORT_DIRECTORY*>(image.data() + export_offset);

    DWORD names_offset = 0;
    DWORD ordinals_offset = 0;
    DWORD functions_offset = 0;
    if (!RvaToOffset(*nt, image, exports->AddressOfNames, names_offset) ||
        !RvaToOffset(*nt, image, exports->AddressOfNameOrdinals, ordinals_offset) ||
        !RvaToOffset(*nt, image, exports->AddressOfFunctions, functions_offset)) {
        error = L"导出表子表 RVA 无法映射。";
        return false;
    }

    for (DWORD i = 0; i < exports->NumberOfNames; ++i) {
        const std::size_t name_slot = static_cast<std::size_t>(names_offset) + i * sizeof(DWORD);
        const std::size_t ordinal_slot = static_cast<std::size_t>(ordinals_offset) + i * sizeof(WORD);
        if (name_slot + sizeof(DWORD) > image.size() || ordinal_slot + sizeof(WORD) > image.size()) {
            error = L"导出名表越界。";
            return false;
        }
        const DWORD name_rva = *reinterpret_cast<const DWORD*>(image.data() + name_slot);
        DWORD name_offset = 0;
        if (!RvaToOffset(*nt, image, name_rva, name_offset) ||
            name_offset + std::strlen(name) + 1 > image.size()) {
            continue;
        }
        if (std::strcmp(reinterpret_cast<const char*>(image.data() + name_offset), name) != 0) {
            continue;
        }
        const WORD ordinal = *reinterpret_cast<const WORD*>(image.data() + ordinal_slot);
        if (ordinal >= exports->NumberOfFunctions) {
            error = L"导出序号越界。";
            return false;
        }
        const std::size_t function_slot = static_cast<std::size_t>(functions_offset) +
                                          static_cast<std::size_t>(ordinal) * sizeof(DWORD);
        if (function_slot + sizeof(DWORD) > image.size()) {
            error = L"导出地址表越界。";
            return false;
        }
        const DWORD function_rva = *reinterpret_cast<const DWORD*>(image.data() + function_slot);
        if (function_rva == 0) {
            return false;
        }
        if (function_rva >= directory.VirtualAddress &&
            function_rva < directory.VirtualAddress + directory.Size) {
            error = L"导出是转发导出，不支持。";
            return false;
        }
        rva = function_rva;
        return true;
    }
    error = L"未找到导出函数。";
    return false;
}

bool FindRemoteModuleBase(DWORD pid, const wchar_t* module_name, std::uintptr_t& base,
                          std::wstring& error) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
    if (snapshot == INVALID_HANDLE_VALUE) {
        error = L"枚举目标模块失败：" + Win32Message(GetLastError());
        return false;
    }
    MODULEENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    bool found = false;
    if (Module32FirstW(snapshot, &entry)) {
        do {
            if (_wcsicmp(entry.szModule, module_name) == 0) {
                base = reinterpret_cast<std::uintptr_t>(entry.modBaseAddr);
                found = true;
                break;
            }
        } while (Module32NextW(snapshot, &entry));
    }
    CloseHandle(snapshot);
    if (!found) {
        error = std::wstring(L"目标进程未加载 ") + module_name + L"。";
    }
    return found;
}

bool RunRemoteThread(HANDLE process, std::uintptr_t start, void* parameter, const wchar_t* stage,
                     DWORD& exit_code, std::wstring& error) {
    HANDLE thread = CreateRemoteThread(process, nullptr, 0, reinterpret_cast<ThreadStart>(start),
                                       parameter, 0, nullptr);
    if (thread == nullptr) {
        error = std::wstring(L"CreateRemoteThread(") + stage + L") 失败：" +
                Win32Message(GetLastError());
        return false;
    }
    const DWORD wait = WaitForSingleObject(thread, kRemoteTimeoutMs);
    if (wait != WAIT_OBJECT_0) {
        error = std::wstring(L"等待 ") + stage + L" 线程超时或失败。";
        CloseHandle(thread);
        return false;
    }
    if (!GetExitCodeThread(thread, &exit_code)) {
        error = std::wstring(L"读取 ") + stage + L" 线程退出码失败：" + Win32Message(GetLastError());
        CloseHandle(thread);
        return false;
    }
    CloseHandle(thread);
    return true;
}

bool TargetIs32Bit(HANDLE process, DWORD pid, std::wstring& error) {
    BOOL wow64 = FALSE;
    if (!IsWow64Process(process, &wow64)) {
        error = L"IsWow64Process 失败：" + Win32Message(GetLastError());
        return false;
    }
    if (wow64) {
        return true;
    }
    SYSTEM_INFO info = {};
    GetNativeSystemInfo(&info);
    if (info.wProcessorArchitecture == PROCESSOR_ARCHITECTURE_AMD64 ||
        info.wProcessorArchitecture == PROCESSOR_ARCHITECTURE_ARM64) {
        error = L"目标进程 " + std::to_wstring(pid) + L" 不是 32 位（WOW64）进程，拒绝注入。";
        return false;
    }
    return true;
}

bool ParsePid(const wchar_t* text, DWORD& pid) {
    wchar_t* end = nullptr;
    const unsigned long value = wcstoul(text, &end, 10);
    if (end == text || *end != L'\0' || value == 0 || value > 0xFFFFFFFFul) {
        return false;
    }
    pid = static_cast<DWORD>(value);
    return true;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    SetConsoleOutputCP(CP_UTF8);

    if (argc == 2 && (_wcsicmp(argv[1], L"--help") == 0 || _wcsicmp(argv[1], L"-h") == 0)) {
        Out(L"用法: NativeInjector.exe <pid> <dll_path>");
        Out(L"退出码: 0 安装成功; 2 安装器拒绝/未安装; 3 注入失败; 1 参数或环境错误");
        return kExitSuccess;
    }
    if (argc != 3) {
        Out(L"用法: NativeInjector.exe <pid> <dll_path>");
        return kExitUsage;
    }

    DWORD pid = 0;
    if (!ParsePid(argv[1], pid)) {
        Out(L"参数错误：pid 必须是十进制正整数。");
        return kExitUsage;
    }

    wchar_t full_path[kMaxPathChars] = {};
    const DWORD path_length = GetFullPathNameW(argv[2], kMaxPathChars, full_path, nullptr);
    if (path_length == 0 || path_length >= kMaxPathChars) {
        Out(L"参数错误：DLL 路径无效或过长。");
        return kExitUsage;
    }
    const std::wstring dll_path(full_path);
    if (GetFileAttributesW(dll_path.c_str()) == INVALID_FILE_ATTRIBUTES) {
        Out(L"DLL 不存在：" + dll_path);
        return kExitUsage;
    }

    Out(L"[1/6] 读取本地 DLL：" + dll_path);
    std::vector<std::uint8_t> image;
    std::wstring error;
    if (!ReadWholeFile(dll_path, image, error)) {
        Out(error);
        return kExitFailure;
    }
    DWORD install_rva = 0;
    if (!FindExportRva(image, "NativeHelperInstall", install_rva, error)) {
        Out(L"解析 NativeHelperInstall 失败：" + error);
        return kExitFailure;
    }
    Out(L"[2/6] NativeHelperInstall RVA = " + Hex(install_rva));

    HANDLE process = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION |
                                     PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ,
                                 FALSE, pid);
    if (process == nullptr) {
        Out(L"OpenProcess(" + std::to_wstring(pid) + L") 失败：" + Win32Message(GetLastError()));
        return kExitFailure;
    }

    DWORD exit_code = 0;
    DWORD install_result = 0;
    bool install_called = false;
    void* remote_path = nullptr;
    std::uintptr_t remote_base = 0;

    do {
        if (!TargetIs32Bit(process, pid, error)) {
            Out(error);
            break;
        }

        const std::size_t path_bytes = (dll_path.size() + 1) * sizeof(wchar_t);
        remote_path = VirtualAllocEx(process, nullptr, path_bytes, MEM_COMMIT | MEM_RESERVE,
                                     PAGE_READWRITE);
        if (remote_path == nullptr) {
            Out(L"VirtualAllocEx 失败：" + Win32Message(GetLastError()));
            break;
        }
        SIZE_T written = 0;
        if (!WriteProcessMemory(process, remote_path, dll_path.c_str(), path_bytes, &written) ||
            written != path_bytes) {
            Out(L"WriteProcessMemory 失败：" + Win32Message(GetLastError()));
            break;
        }
        Out(L"[3/6] 已写入远程 DLL 路径（" + std::to_wstring(path_bytes) + L" 字节）");

        std::uintptr_t remote_kernel32 = 0;
        if (!FindRemoteModuleBase(pid, L"kernel32.dll", remote_kernel32, error)) {
            Out(error);
            break;
        }
        HMODULE local_kernel32 = GetModuleHandleW(L"kernel32.dll");
        if (local_kernel32 == nullptr) {
            Out(L"GetModuleHandleW(kernel32) 失败：" + Win32Message(GetLastError()));
            break;
        }
        const auto local_load = reinterpret_cast<std::uintptr_t>(
            GetProcAddress(local_kernel32, "LoadLibraryW"));
        if (local_load == 0) {
            Out(L"GetProcAddress(LoadLibraryW) 失败：" + Win32Message(GetLastError()));
            break;
        }
        const std::uintptr_t remote_load =
            remote_kernel32 + (local_load - reinterpret_cast<std::uintptr_t>(local_kernel32));
        Out(L"[4/6] 远程 LoadLibraryW = " + Hex(remote_load) + L"（kernel32 " +
            Hex(remote_kernel32) + L"）");

        if (!RunRemoteThread(process, remote_load, remote_path, L"LoadLibraryW", exit_code, error)) {
            Out(error);
            break;
        }
        if (exit_code == 0) {
            Out(L"远程 LoadLibraryW 返回 NULL：目标进程加载 DLL 失败（路径或依赖问题）。");
            break;
        }
        remote_base = static_cast<std::uintptr_t>(exit_code);
        Out(L"[5/6] 远程模块基址 = " + Hex(remote_base));

        if (!RunRemoteThread(process, remote_base + install_rva,
                             reinterpret_cast<void*>(remote_base), L"NativeHelperInstall",
                             install_result, error)) {
            Out(error);
            break;
        }
        install_called = true;
        Out(L"[6/6] NativeHelperInstall 返回 " + std::to_wstring(install_result));
    } while (false);

    if (remote_path != nullptr) {
        VirtualFreeEx(process, remote_path, 0, MEM_RELEASE);
    }
    CloseHandle(process);

    if (install_called && install_result == 3) {
        Out(L"结果：安装成功（NativeHelperInstall=3）。");
        return kExitSuccess;
    }
    if (install_called && (install_result == 2 || install_result == 0)) {
        Out(L"结果：安装器拒绝写入（镜像基址不是 0x00400000 或原字节不匹配），未安装。");
        return kExitRejected;
    }
    if (install_called) {
        Out(L"结果：安装器返回未知状态 " + std::to_wstring(install_result) + L"。");
        return kExitRejected;
    }
    Out(L"结果：注入失败。");
    return kExitFailure;
}
