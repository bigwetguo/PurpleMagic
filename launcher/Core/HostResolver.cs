using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;

namespace ServerS5A3;

/// <summary>
/// Resolves a configured entry host to a concrete IPv4 address.
/// Game traffic and channel-directory rows only ever contain IP literals, so any
/// domain name in the player profile must be resolved before it is compared or handed
/// to the native client. A literal IP is returned unchanged.
/// </summary>
public static class HostResolver
{
    private static readonly Regex DomainPattern =
        new(@"^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$", RegexOptions.Compiled);

    /// <summary>Returns the IPv4 literal for <paramref name="host"/>, resolving domains.</summary>
    /// <exception cref="InvalidDataException">The host is malformed or cannot be resolved.</exception>
    public static IPAddress ToAddress(string host)
    {
        if (string.IsNullOrWhiteSpace(host)) throw new InvalidDataException("登录凭据或游戏入口无效。");
        var trimmed = host.Trim();
        if (IPAddress.TryParse(trimmed, out var literal))
        {
            if (literal.AddressFamily != AddressFamily.InterNetwork)
                throw new InvalidDataException("游戏入口必须是 IPv4 地址。");
            return literal;
        }
        if (!DomainPattern.IsMatch(trimmed)) throw new InvalidDataException("登录凭据或游戏入口无效。");
        try
        {
            var addresses = Dns.GetHostAddresses(trimmed);
            var v4 = addresses.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork);
            if (v4 is null) throw new InvalidDataException("游戏入口域名没有可用的 IPv4 地址。");
            return v4;
        }
        catch (Exception e) when (e is SocketException or ArgumentException)
        {
            throw new InvalidDataException("游戏入口域名无法解析。", e);
        }
    }

    /// <summary>Convenience overload returning the address as a string.</summary>
    public static string ToHost(string host) => ToAddress(host).ToString();
}
