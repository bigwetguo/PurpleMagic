#include "helper_core.h"

#include <cstring>

namespace nh {
namespace {

bool MagicEquals(const char (&value)[4], const char* expected) {
    return std::memcmp(value, expected, 4) == 0;
}

}  // namespace

bool IsKnownAction(std::uint32_t action) {
    return action <= static_cast<std::uint32_t>(Action::QuickMapMove);
}

bool ValidateRequest(const Request& request) {
    if (!MagicEquals(request.magic, "HLQ1")) {
        return false;
    }
    if (request.version != kProtocolVersion) {
        return false;
    }
    if (request.nonce == 0) {
        return false;
    }
    if (!IsKnownAction(request.action)) {
        return false;
    }
    if (request.reserved != 0) {
        return false;
    }
    if (request.action == static_cast<std::uint32_t>(Action::Query)) {
        return request.characterId == 0 && request.generation == 0 &&
               request.sceneCursor == 0 && request.argument == 0;
    }
    if (request.action == static_cast<std::uint32_t>(Action::QuickMapMove)) {
        return request.argument <= 3;
    }
    return request.argument == 0;
}

bool DecodeRequest(const std::uint8_t* data, std::size_t size, Request& out) {
    if (data == nullptr || size != kRequestSize) {
        return false;
    }
    std::memcpy(&out, data, sizeof(out));
    return ValidateRequest(out);
}

void EncodeRequest(const Request& in, std::uint8_t* out) {
    if (out == nullptr) {
        return;
    }
    std::memcpy(out, &in, sizeof(in));
}

void EncodeResponse(const Response& in, std::uint8_t* out) {
    if (out == nullptr) {
        return;
    }
    std::memcpy(out, &in, sizeof(in));
}

std::uint32_t DefaultSupportedMask() {
    // bit0..bit8 对应 action 0..8，能力查询返回完整协议能力；
    // effectiveMask 由服务端按账号/场景另行下发。
    return 0x1FFu;
}

void InitResponse(Response& response, const Request& request) {
    std::memset(&response, 0, sizeof(response));
    std::memcpy(response.magic, "HLS1", 4);
    response.version = kProtocolVersion;
    response.nonce = request.nonce;
    response.action = request.action;
    response.supportedMask = DefaultSupportedMask();
}

}  // namespace nh
