#include "ipc.hpp"
#include "protocol.hpp"

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

extern "C" int LLVMFuzzerTestOneInput(const uint8_t* data, size_t size) {
    using namespace oj::broker;

    // 1. Exercise incremental frame decoder with fragmented slices.
    {
        FrameDecoder decoder;
        size_t offset = 0;
        const size_t split = (size > 3) ? (data[0] % size) : size;
        if (split > 0) {
            const auto r1 = decoder.feed(data, split);
            offset += r1.bytes_consumed;
        }
        if (offset < size) {
            (void)decoder.feed(data + offset, size - offset);
        }
        (void)decoder.on_eof();
    }

    // 2. Exercise strict JSON request and response parsing + round-trip serialization.
    {
        const std::string_view raw(reinterpret_cast<const char*>(data), size);
        IpcRequest req;
        ProtocolError err;
        if (parse_and_validate_request(raw, req, err)) {
            std::string reserialized;
            ProtocolError ser_err;
            if (serialize_request(req, reserialized, ser_err)) {
                IpcRequest reparsed;
                ProtocolError reparse_err;
                (void)parse_and_validate_request(reserialized, reparsed, reparse_err);
            }
        }

        IpcResponse resp;
        if (parse_and_validate_response(raw, resp, err)) {
            std::string reserialized;
            ProtocolError ser_err;
            if (serialize_response(resp, reserialized, ser_err)) {
                IpcResponse reparsed;
                ProtocolError reparse_err;
                (void)parse_and_validate_response(reserialized, reparsed, reparse_err);
            }
        }
    }

    // 3. Exercise canonical Base64 decoding and UTF-8 validation directly.
    {
        const std::string_view b64_view(reinterpret_cast<const char*>(data), size);
        std::vector<uint8_t> decoded;
        ProtocolError err;
        if (base64_decode_strict(b64_view, 65536u, decoded, &err)) {
            const std::string reencoded = base64_encode(decoded);
            (void)reencoded;
        }
        (void)is_valid_utf8(b64_view);
        (void)is_nonempty_trimmed_utf8(b64_view);
    }

    return 0;
}
