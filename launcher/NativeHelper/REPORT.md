# NativeHelper 注入链路 REPORT

日期：2026-11-17　范围：`_work/PurpleMagic/launcher`（未部署、未改游戏 EXE、未写真实游戏内存）

## 1. 结论

- 已交付 32 位 `NativeInjector.exe` 源码与构建脚本，构建成功（PE32 x86）。
- 已用 32 位 dummy 目标实测：注入后目标进程存活，`NativeHelperInstall` 返回 2，注入器退出码 2（符合预期，不是崩溃）。
- 启动器已接入 C# 调用封装，**默认关闭**（`DNFBRIDGE_NATIVE_HELPER=1` 才启用），只在非反作弊的 `direct_child` 启动路径尝试。
- `Engine` / `EngineTests`（standard 与 `AntiCheat=true`）编译通过，0 警告 0 错误；AOT 发布验证内容文件落在 `DNF90.Core.exe` 同目录。
- 未对真实 `DNF.exe` 注入；真实游戏内的 hook 行为仍需实机验证。

## 2. 文件

| 文件 | 说明 |
|---|---|
| `NativeHelper/injector/native_injector.cpp` | 注入器主体：PE 导出解析、远程 `LoadLibraryW`、远程调用安装器 |
| `NativeHelper/injector/dummy_target.cpp` | 测试目标：`/BASE:0x10000000 /DYNAMICBASE:NO`，`Sleep(60000)` |
| `NativeHelper/injector/build.ps1` / `build.cmd` | 用 VS2022 BuildTools x86 工具链构建两个 EXE |
| `NativeHelper/injector/NativeInjector.exe` | 构建产物（x86，137216 字节） |
| `NativeHelper/injector/dummy_target.exe` | 测试产物（x86，基址 0x10000000，不分发） |
| `Engine/NativeHelperInjector.cs` | C# 调用封装：15 秒超时、参数校验、UTF-8 输出、写 `native-helper.log` |
| `Engine/LauncherEngine.cs:389-392` | 登录流程接入点（`direct_child` + 开关） |
| `Engine/Launcher.Engine.csproj` | `NativeHelper.dll` / `NativeInjector.exe` 作为 Content 复制到输出与发布目录 |
| `EngineTests/Program.cs:39-45` | 可选验证入口 `--native-helper-inject <pid> <appdir> <stateroot>` |

## 3. 构建命令

```bat
launcher\NativeHelper\injector\build.cmd
```

脚本内部：`cl /MT /O2 /W4`（x86）→ `NativeInjector.exe`；`/link /MACHINE:X86 /BASE:0x10000000 /DYNAMICBASE:NO /FIXED` → `dummy_target.exe`。

真实构建输出（`dumpbin /headers`）：

```
--- NativeInjector.exe
  14C machine (x86)
  400000 image base (00400000 to 00425FFF)
  3 subsystem (Windows CUI)
  Dynamic base
--- dummy_target.exe
  14C machine (x86)
  10000000 image base (10000000 to 1001DFFF)
  3 subsystem (Windows CUI)        <- 无 Dynamic base，ASLR 已关闭
```

启动器编译：

```bat
dotnet build launcher/Engine/Launcher.Engine.csproj -c Release
dotnet build launcher/Engine/Launcher.Engine.csproj -c Release -p:AntiCheat=true
dotnet build launcher/EngineTests/Launcher.EngineTests.csproj -c Release
```

结果：三个命令均 `0 个警告 0 个错误`。

## 4. dummy 注入实测（真实输出）

目标：`dummy_target.exe` 打印 `dummy target pid=8460 image_base=0x10000000`，存活 60 秒。

```
> NativeInjector.exe 8460 NativeHelper.dll
[1/6] 读取本地 DLL：S:\Games\DNF\_work\PurpleMagic\launcher\NativeHelper\NativeHelper.dll
[2/6] NativeHelperInstall RVA = 0x00001080
[3/6] 已写入远程 DLL 路径（140 字节）
[4/6] 远程 LoadLibraryW = 0x7583D870（kernel32 0x75820000）
[5/6] 远程模块基址 = 0x60CD0000
[6/6] NativeHelperInstall 返回 2
结果：安装器拒绝写入（镜像基址不是 0x00400000 或原字节不匹配），未安装。
injector_exit=2
```

- RVA `0x1080` 与 `dumpbin /exports NativeHelper.dll` 的 `NativeHelperInstall` 一致，PE 导出解析正确。
- 注入后 `tasklist /FI "PID eq 8460"` 仍显示 `dummy_target.exe 8460 Console`，目标进程存活。
- 返回 2 的原因：dummy 映像基址是 `0x10000000`，`NativeHelperInstall` 只接受 `0x00400000`。

错误路径实测：

```
> NativeInjector.exe 999999 NativeHelper.dll
OpenProcess(999999) 失败：0x00000057 参数错误。
exit=3

> NativeInjector.exe 8460 NativeHelper.dll      (路径不存在)
DLL 不存在：...\injector\NativeHelper.dll
exit=1
```

C# 封装实测（`EngineTests --native-helper-inject 8644 <app> <state>`）：

```
native-helper exit=2 success=False
[1/6] ... [6/6] NativeHelperInstall 返回 2
```

同时写入 `<stateRoot>/native-helper.log`：

```
2026-11-16T17:29:21.822Z pid=8644 exit=2 [1/6] 读取本地 DLL：...\NativeHelper.dll
...
[6/6] NativeHelperInstall 返回 2
结果：安装器拒绝写入（镜像基址不是 0x00400000 或原字节不匹配），未安装。
```

## 5. 启动器接入

- 接入点：`Engine/LauncherEngine.cs:389-392`，在 `Process.Start` 成功、8 秒存活检查通过之后调用。
- 条件：`handoffMode == "direct_child" && NativeHelperInjector.Enabled`。`#if ANTICHEAT` 下由 `guard.Launch` 启动的进程是 `anticheat_guard_child`，不会走该分支；未修改任何反作弊代码或配置。
- 开关：环境变量 `DNFBRIDGE_NATIVE_HELPER=1`；未设置或其他值都保持关闭。默认关闭意味着生产启动行为与现在一致。
- 依赖位置：`AppContext.BaseDirectory` 下的 `NativeInjector.exe` 与 `NativeHelper.dll`（安装布局即 `app/`），无工作区绝对路径。
- 失败处理：任何失败只写 `stateRoot/native-helper.log`（`%LocalAppData%\DNF90Launcher`），不抛异常、不阻断登录、不改 UI 文案。
- 超时：15 秒；超时会 `Kill(true)` 注入器进程并记录。

## 6. 内容文件验证

- `dotnet build`：`Engine/bin/Release/net8.0/` 下出现 `NativeInjector.exe`、`NativeHelper.dll`。
- `dotnet publish -r win-x64`（NativeAOT）：发布目录 `DNF90.Core.exe` 同目录同样出现两个文件，与安装布局一致。
- `Launcher.Engine.csproj` 对缺失的 `NativeInjector.exe` 只发 MSBuild Warning，不阻塞构建；此时注入开关不可用（日志记录“缺少注入器”）。

## 7. 未完成 / 风险

1. **未对真实 `DNF.exe` 注入**。真实进程基线是 `0x00400000` 且原字节匹配时才可能返回 3；这一步需要实机登录验证，未在本次执行。
2. 注入时机在进程启动 8 秒后（等客户端初始化）。如果客户端早期就收发协议包，前 8 秒的包不会被 hook 覆盖；是否提前需实机确认。
3. 以非管理员运行时，若游戏以更高权限启动，`OpenProcess` 会失败（退出码 3，日志记录 `OpenProcess ... 拒绝访问`），不会重试或提权。
4. 未做 64 位目标拒绝的实机用例；代码用 `IsWow64Process` + `GetNativeSystemInfo` 在注入前拦截。
5. AOT 发布在本机需要显式提供 `LIB`/`INCLUDE`（Windows SDK 10.0.26100 x64），否则 `link.exe` 报 `LNK1181: 无法打开输入文件“advapi32.lib”`；这是本机环境问题，与本次改动无关。
6. `dummy_target.exe` 仅用于验证，未纳入发布内容（csproj 只复制 `NativeInjector.exe` 与 `NativeHelper.dll`）。
