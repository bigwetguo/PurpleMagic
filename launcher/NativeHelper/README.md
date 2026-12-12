# NativeHelper 原生辅助模块

状态：**协议层 + 补丁安装器已实现并可编译；尚未注入游戏进程**。

## 当前内容

| 文件 | 作用 |
|---|---|
| `helper_core.h` / `helper_core.cpp` | 40 字节请求与 64 字节响应的编解码、字段校验、action 白名单 |
| `helper.cpp` | PE32 x86 DLL 入口与导出；安装器校验原字节后写 trampoline；响应 hook 读取包 opcode |
| `test_core.cpp` | 协议层单元测试，覆盖 magic/version/nonce/action/reserved/argument 与响应编码 |
| `build.cmd` | 使用 Visual Studio 2022 Build Tools 的 x86 工具链构建 |
| `verify_native.py` | 用 `dumpbin` 校验产物是 PE32 x86、导出符号齐全 |
| `inspect_hooks.py` | 按 VA 映射到文件偏移，反汇编挂接点上下文（只读） |
| `hook_plan.py` | 生成 5/7 字节补丁、代码洞与 trampoline 字节，dry-run 校验（不写 EXE） |

## 构建

```bat
build.cmd
```

工具链：`C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools`，MSVC 14.44，Windows SDK 10.0.26100。

## 明确边界

- `NativeHelperInstall` 已实现补丁安装：校验原字节 → `VirtualProtect` → 写 trampoline/跳转 → `FlushInstructionCache`；原字节不匹配时返回 `2`（`HooksPending`）并拒绝写入。
- 当前 hook 函数做命中计数并记录响应包 opcode/指针；不解析业务包、不发请求。先在受控进程内验证注入与补丁，再实现业务。
- 客户端挂接点（聊天记录、仓库回执等）仍需逐点核对原指令后再实现。
- `0x06E8C273` 已核对：是 `.rebuild` 节的 5 字节 `call 0x06F9D7AA`，trampoline 最终 `jmp 0x03840A30`。
- `0x02523A05` 已核对：`edi` 为包指针、`edi+0x100` 为响应体、`[edi+1]` 为 opcode；该点需 7 字节 trampoline。
- 服务端 opcode `0x7F30` 的 handler 尚未接入；协议层可先独立测试。
