#include "helper_core.h"

#include <cstdio>
#include <cstring>

namespace {

int g_failures = 0;

void Check(bool condition, const char* name) {
    if (!condition) {
        std::printf("FAIL %s\n", name);
        ++g_failures;
    } else {
        std::printf("ok   %s\n", name);
    }
}

nh::Request BaseRequest() {
    nh::Request request{};
    std::memcpy(request.magic, "HLQ1", 4);
    request.version = nh::kProtocolVersion;
    request.nonce = 7;
    request.action = static_cast<std::uint32_t>(nh::Action::Disassemble);
    request.characterId = 42;
    request.generation = 9;
    request.sceneCursor = 3;
    request.argument = 0;
    request.reserved = 0;
    return request;
}

void TestRequestLayout() {
    Check(sizeof(nh::Request) == 40, "request size 40");
    Check(sizeof(nh::Response) == 64, "response size 64");
}

void TestDecodeValid() {
    nh::Request request = BaseRequest();
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(nh::DecodeRequest(raw, sizeof(raw), decoded), "decode valid request");
    Check(decoded.nonce == 7 && decoded.action == 1, "decoded fields");
}

void TestRejectBadMagic() {
    nh::Request request = BaseRequest();
    std::memcpy(request.magic, "BAD!", 4);
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(!nh::DecodeRequest(raw, sizeof(raw), decoded), "reject bad magic");
}

void TestRejectVersion() {
    nh::Request request = BaseRequest();
    request.version = 2;
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(!nh::DecodeRequest(raw, sizeof(raw), decoded), "reject bad version");
}

void TestRejectNonce() {
    nh::Request request = BaseRequest();
    request.nonce = 0;
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(!nh::DecodeRequest(raw, sizeof(raw), decoded), "reject zero nonce");
}

void TestRejectAction() {
    nh::Request request = BaseRequest();
    request.action = 9;
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(!nh::DecodeRequest(raw, sizeof(raw), decoded), "reject unknown action");
}

void TestRejectReserved() {
    nh::Request request = BaseRequest();
    request.reserved = 1;
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(!nh::DecodeRequest(raw, sizeof(raw), decoded), "reject reserved");
}

void TestQueryMustBeZero() {
    nh::Request request = BaseRequest();
    request.action = static_cast<std::uint32_t>(nh::Action::Query);
    request.characterId = 1;
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(!nh::DecodeRequest(raw, sizeof(raw), decoded), "query requires zero identity");

    request.characterId = 0;
    request.generation = 0;
    request.sceneCursor = 0;
    std::memcpy(raw, &request, sizeof(raw));
    Check(nh::DecodeRequest(raw, sizeof(raw), decoded), "query zero identity accepted");
}

void TestQuickMoveArgument() {
    nh::Request request = BaseRequest();
    request.action = static_cast<std::uint32_t>(nh::Action::QuickMapMove);
    request.argument = 3;
    std::uint8_t raw[nh::kRequestSize];
    std::memcpy(raw, &request, sizeof(raw));
    nh::Request decoded{};
    Check(nh::DecodeRequest(raw, sizeof(raw), decoded), "quick move arg 3 accepted");

    request.argument = 4;
    std::memcpy(raw, &request, sizeof(raw));
    Check(!nh::DecodeRequest(raw, sizeof(raw), decoded), "quick move arg 4 rejected");
}

void TestWireGoldenVector() {
    nh::Request request{};
    std::memcpy(request.magic, "HLQ1", 4);
    request.version = nh::kProtocolVersion;
    request.nonce = 0x01020304;
    request.action = static_cast<std::uint32_t>(nh::Action::Pickup);
    request.characterId = 0x11223344;
    request.generation = 0x1122334455667788ULL;
    request.sceneCursor = 0x0A0B0C0D;

    const std::uint8_t expected[40] = {
        0x48, 0x4c, 0x51, 0x31, 0x01, 0x00, 0x00, 0x00,
        0x04, 0x03, 0x02, 0x01, 0x03, 0x00, 0x00, 0x00,
        0x44, 0x33, 0x22, 0x11, 0x88, 0x77, 0x66, 0x55,
        0x44, 0x33, 0x22, 0x11, 0x0d, 0x0c, 0x0b, 0x0a,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    };
    std::uint8_t actual[40];
    nh::EncodeRequest(request, actual);
    Check(std::memcmp(actual, expected, sizeof(expected)) == 0, "wire golden request");
}

void TestResponseEncode() {
    nh::Request request = BaseRequest();
    nh::Response response{};
    nh::InitResponse(response, request);
    response.resultCode = static_cast<std::uint32_t>(nh::Result::Ok);
    response.characterId = 42;
    response.generation = 9;
    response.sceneCursor = 3;
    response.effectiveMask = 0x1FF;

    std::uint8_t raw[nh::kResponseSize];
    nh::EncodeResponse(response, raw);
    nh::Response decoded{};
    std::memcpy(&decoded, raw, sizeof(decoded));

    Check(std::memcmp(decoded.magic, "HLS1", 4) == 0, "response magic");
    Check(decoded.version == 1 && decoded.nonce == 7, "response version/nonce");
    Check(decoded.action == 1 && decoded.characterId == 42, "response action/character");
    Check(decoded.supportedMask == 0x1FFu, "response supported mask");
    Check(decoded.reserved[0] == 0 && decoded.reserved[15] == 0, "response reserved zero");
}

}  // namespace

int main() {
    TestRequestLayout();
    TestDecodeValid();
    TestRejectBadMagic();
    TestRejectVersion();
    TestRejectNonce();
    TestRejectAction();
    TestRejectReserved();
    TestQueryMustBeZero();
    TestQuickMoveArgument();
    TestWireGoldenVector();
    TestResponseEncode();
    if (g_failures != 0) {
        std::printf("%d failure(s)\n", g_failures);
        return 1;
    }
    std::printf("all native helper core tests passed\n");
    return 0;
}
