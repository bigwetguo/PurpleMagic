using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace Dnf90.Launcher;

/// <summary>启动器到 32 位注入器的调用结果。ExitCode 为 NativeInjector.exe 的真实退出码。</summary>
internal sealed record NativeHelperInjection(int ExitCode, string Detail)
{
    internal bool Succeeded => ExitCode == 0;
}

/// <summary>
/// 通过 32 位 NativeInjector.exe 把 NativeHelper.dll 注入已启动的游戏进程。
/// 默认关闭：只有环境变量 DNFBRIDGE_NATIVE_HELPER=1 时才执行。
/// </summary>
internal static class NativeHelperInjector
{
    internal const string EnableVariable = "DNFBRIDGE_NATIVE_HELPER";
    internal const string InjectorName = "NativeInjector.exe";
    internal const string LibraryName = "NativeHelper.dll";
    private const int TimeoutMilliseconds = 15000;
    private const int LogLimit = 8192;
    private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
    private static readonly object LogLock = new();

    internal static bool Enabled => Environment.GetEnvironmentVariable(EnableVariable) == "1";

    /// <summary>调用注入器；从不抛出，失败原因写入 stateRoot/native-helper.log。</summary>
    internal static async Task<NativeHelperInjection> Inject(int processId, string appDirectory, string stateRoot)
    {
        var injector = Path.Combine(appDirectory, InjectorName);
        var library = Path.Combine(appDirectory, LibraryName);
        if (!File.Exists(injector)) return Log(stateRoot, processId, -1, "缺少注入器：" + injector);
        if (!File.Exists(library)) return Log(stateRoot, processId, -1, "缺少辅助 DLL：" + library);

        var start = new ProcessStartInfo(injector)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = appDirectory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        start.ArgumentList.Add(processId.ToString(CultureInfo.InvariantCulture));
        start.ArgumentList.Add(library);

        try
        {
            using var child = Process.Start(start);
            if (child is null) return Log(stateRoot, processId, -1, "注入器创建失败。");
            var output = child.StandardOutput.ReadToEndAsync();
            var error = child.StandardError.ReadToEndAsync();
            using var timeout = new CancellationTokenSource(TimeoutMilliseconds);
            try
            {
                await child.WaitForExitAsync(timeout.Token);
            }
            catch (OperationCanceledException)
            {
                try { child.Kill(true); } catch (InvalidOperationException) { }
                var partial = await Combine(output, error);
                return Log(stateRoot, processId, -1, "注入超时（15 秒）。" + partial);
            }
            var detail = await Combine(output, error);
            return Log(stateRoot, processId, child.ExitCode, detail);
        }
        catch (Exception exception) when (exception is not OutOfMemoryException)
        {
            return Log(stateRoot, processId, -1, "注入器调用失败：" + exception.GetType().Name + " " + exception.Message);
        }
    }

    private static async Task<string> Combine(Task<string> output, Task<string> error)
    {
        var text = (await output).Trim();
        var failure = (await error).Trim();
        return failure.Length == 0 ? text : text + " " + failure;
    }

    private static NativeHelperInjection Log(string stateRoot, int processId, int exitCode, string detail)
    {
        var outcome = string.Create(CultureInfo.InvariantCulture,
            $"{DateTime.UtcNow:yyyy-MM-ddTHH:mm:ss.fffZ} pid={processId} exit={exitCode} {detail}");
        if (outcome.Length > LogLimit) outcome = outcome[..LogLimit];
        try
        {
            lock (LogLock)
            {
                Directory.CreateDirectory(stateRoot);
                File.AppendAllText(Path.Combine(stateRoot, "native-helper.log"), outcome + Environment.NewLine, Utf8NoBom);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            // 日志不可写时保持登录流程不变。
        }
        return new NativeHelperInjection(exitCode, detail);
    }
}
