#pragma once

#include <cstddef>
#include <cstdint>

namespace nh {

constexpr std::uint32_t kOpcode = 0x7F30;
constexpr std::uint32_t kProtocolVersion = 1;
constexpr std::size_t kRequestSize = 40;
constexpr std::size_t kResponseSize = 64;

enum class Action : std::uint32_t {
    Query = 0,
    Disassemble = 1,
    Sell = 2,
    Pickup = 3,
    Warehouse = 4,
    Mail = 5,
    ConfirmFirst = 6,
    ConfirmSecond = 7,
    QuickMapMove = 8,
};

enum class Result : std::uint32_t {
    Ok = 0,
    Disabled = 1,
    IdentityChanged = 2,
    Unavailable = 3,
    Incomplete = 4,
    Unsupported = 5,
    RateLimited = 6,
    NeedSecondConfirm = 7,
    PendingDrops = 8,
};

enum class InstallState : std::uint32_t {
    NotInstalled = 0,
    ProtocolReady = 1,
    HooksPending = 2,
    Installed = 3,
};

#pragma pack(push, 1)
struct Request {
    char magic[4];
    std::uint32_t version;
    std::uint32_t nonce;
    std::uint32_t action;
    std::uint32_t characterId;
    std::uint64_t generation;
    std::uint32_t sceneCursor;
    std::uint32_t argument;
    std::uint32_t reserved;
};

struct Response {
    char magic[4];
    std::uint32_t version;
    std::uint32_t nonce;
    std::uint32_t resultCode;
    std::uint32_t characterId;
    std::uint64_t generation;
    std::uint32_t sceneCursor;
    std::uint32_t supportedMask;
    std::uint32_t effectiveMask;
    std::uint32_t action;
    std::uint32_t flags;
    std::uint8_t reserved[16];
};
#pragma pack(pop)

static_assert(sizeof(Request) == kRequestSize, "request must be 40 bytes");
static_assert(sizeof(Response) == kResponseSize, "response must be 64 bytes");

bool DecodeRequest(const std::uint8_t* data, std::size_t size, Request& out);
void EncodeRequest(const Request& in, std::uint8_t* out);
void EncodeResponse(const Response& in, std::uint8_t* out);
bool IsKnownAction(std::uint32_t action);
bool ValidateRequest(const Request& request);

std::uint32_t DefaultSupportedMask();
void InitResponse(Response& response, const Request& request);

}  // namespace nh
