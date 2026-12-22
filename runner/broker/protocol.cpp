#include "protocol.hpp"

#include "third_party/nlohmann/json.hpp"

#include <algorithm>
#include <array>
#include <cstring>
#include <limits>
#include <utility>

namespace oj::broker {

namespace {

using Json = nlohmann::json;

bool set_err(ProtocolError* err, ProtocolErrorCode code, std::string msg) {
    if (err) {
        err->code = code;
        err->message = std::move(msg);
    }
    return false;
}

bool set_err(ProtocolError& err, ProtocolErrorCode code, std::string msg) {
    err.code = code;
    err.message = std::move(msg);
    return false;
}

bool is_valid_identifier(std::string_view sv) noexcept {
    if (sv.empty() || sv.size() > kMaxIdentifierLength) {
        return false;
    }
    for (unsigned char ch : sv) {
        const bool ok =
            (ch >= 'A' && ch <= 'Z') ||
            (ch >= 'a' && ch <= 'z') ||
            (ch >= '0' && ch <= '9') ||
            ch == '_' ||
            ch == '-' ||
            ch == '.' ||
            ch == ':';
        if (!ok) {
            return false;
        }
    }
    return true;
}

bool is_supported_language(std::string_view lang) noexcept {
    return lang == "c" || lang == "cpp" || lang == "python" || lang == "java" || lang == "javascript";
}

bool is_valid_query_status(std::string_view s) noexcept {
    return s == "unknown" || s == "active" || s == "completed" || s == "rejected" || s == "cleanup_failed";
}

/**
 * Custom SAX parser rejecting:
 * - payloads exceeding max_bytes
 * - non-object root values and any JSON arrays
 * - duplicate keys at any object level
 * - keys exceeding kMaxJsonKeyBytes (64 UTF-8 bytes)
 * - total values + containers exceeding kMaxJsonNodesPerFrame (128)
 * - JSON container depth > kMaxJsonNestingDepth (4, where root object = depth 1)
 * - floating-point numbers or integers exceeding 64-bit bounds
 * - invalid UTF-8 and trailing data
 * Never echoes arbitrary untrusted JSON keys or parser text in error messages.
 */
class StrictJsonSax : public Json::json_sax_t {
public:
    ProtocolError error;
    Json root;

    bool null() override {
        return push_scalar(Json(nullptr));
    }

    bool boolean(bool val) override {
        return push_scalar(Json(val));
    }

    bool number_integer(number_integer_t val) override {
        return push_scalar(Json(val));
    }

    bool number_unsigned(number_unsigned_t val) override {
        return push_scalar(Json(val));
    }

    bool number_float(number_float_t /*val*/, const string_t& /*s*/) override {
        return fail(
            ProtocolErrorCode::InvalidFieldType,
            "Floating-point and oversized numeric literals are not permitted");
    }

    bool string(string_t& val) override {
        if (!is_valid_utf8(val)) {
            return fail(ProtocolErrorCode::InvalidUtf8, "JSON string contains invalid UTF-8");
        }
        return push_scalar(Json(val));
    }

    bool binary(binary_t& /*val*/) override {
        return fail(ProtocolErrorCode::InvalidFieldType, "Binary JSON values are not permitted");
    }

    bool start_object(std::size_t /*elements*/) override {
        if (root_completed_) {
            return fail(ProtocolErrorCode::TrailingData, "Unexpected trailing JSON object");
        }
        if (node_count_ >= kMaxJsonNodesPerFrame) {
            return fail(
                ProtocolErrorCode::ExcessiveNesting,
                "JSON structure exceeds maximum 128 values and containers per frame");
        }
        if (stack_.size() >= kMaxJsonNestingDepth) {
            return fail(
                ProtocolErrorCode::ExcessiveNesting,
                "JSON container nesting exceeds maximum depth of 4 (root object = 1)");
        }
        ++node_count_;
        if (stack_.empty()) {
            root = Json::object();
            stack_.push_back({&root, false, ""});
            return true;
        }
        auto& top = stack_.back();
        if (top.node->is_object()) {
            if (!top.has_pending_key) {
                return fail(ProtocolErrorCode::InvalidJson, "Expected object key before nested object");
            }
            auto [it, inserted] = top.node->emplace(std::move(top.pending_key), Json::object());
            top.has_pending_key = false;
            top.pending_key.clear();
            if (!inserted) {
                return fail(ProtocolErrorCode::DuplicateJsonKey, "Duplicate JSON key");
            }
            stack_.push_back({&(*it), false, ""});
            return true;
        }
        return fail(ProtocolErrorCode::InvalidJson, "Invalid JSON container state");
    }

    bool key(string_t& val) override {
        if (stack_.empty() || !stack_.back().node->is_object()) {
            return fail(ProtocolErrorCode::InvalidJson, "Object key outside object");
        }
        if (val.size() > kMaxJsonKeyBytes) {
            return fail(ProtocolErrorCode::InvalidIdentifier, "JSON object key exceeds 64 UTF-8 bytes");
        }
        if (!is_valid_utf8(val)) {
            return fail(ProtocolErrorCode::InvalidUtf8, "JSON key contains invalid UTF-8");
        }
        auto& top = stack_.back();
        if (top.has_pending_key || top.node->contains(val)) {
            return fail(ProtocolErrorCode::DuplicateJsonKey, "Duplicate JSON key");
        }
        top.pending_key = std::move(val);
        top.has_pending_key = true;
        return true;
    }

    bool end_object() override {
        if (stack_.empty() || !stack_.back().node->is_object() || stack_.back().has_pending_key) {
            return fail(ProtocolErrorCode::InvalidJson, "Mismatched end_object");
        }
        stack_.pop_back();
        if (stack_.empty()) {
            root_completed_ = true;
        }
        return true;
    }

    bool start_array(std::size_t /*elements*/) override {
        return fail(ProtocolErrorCode::InvalidFieldType, "JSON arrays are not permitted in IPC payloads");
    }

    bool end_array() override {
        return fail(ProtocolErrorCode::InvalidFieldType, "JSON arrays are not permitted in IPC payloads");
    }

    bool parse_error(
        std::size_t /*position*/,
        const std::string& /*last_token*/,
        const Json::exception& /*ex*/) override {
        if (error.code == ProtocolErrorCode::None) {
            error.code = ProtocolErrorCode::InvalidJson;
            error.message = "Malformed JSON payload";
        }
        return false;
    }

    bool finalized_ok() const noexcept {
        return error.code == ProtocolErrorCode::None && root_completed_ && stack_.empty() && root.is_object();
    }

private:
    struct Frame {
        Json* node = nullptr;
        bool has_pending_key = false;
        std::string pending_key;
    };

    bool fail(ProtocolErrorCode code, std::string msg) {
        if (error.code == ProtocolErrorCode::None) {
            error.code = code;
            error.message = std::move(msg);
        }
        return false;
    }

    bool push_scalar(Json val) {
        if (root_completed_) {
            return fail(ProtocolErrorCode::TrailingData, "Unexpected trailing JSON value");
        }
        if (stack_.empty()) {
            return fail(ProtocolErrorCode::NotJsonObject, "Top-level JSON payload must be an object");
        }
        if (node_count_ >= kMaxJsonNodesPerFrame) {
            return fail(
                ProtocolErrorCode::ExcessiveNesting,
                "JSON structure exceeds maximum 128 values and containers per frame");
        }
        ++node_count_;
        auto& top = stack_.back();
        if (top.node->is_object()) {
            if (!top.has_pending_key) {
                return fail(ProtocolErrorCode::InvalidJson, "Expected object key before value");
            }
            auto [it, inserted] = top.node->emplace(std::move(top.pending_key), std::move(val));
            (void)it;
            top.has_pending_key = false;
            top.pending_key.clear();
            if (!inserted) {
                return fail(ProtocolErrorCode::DuplicateJsonKey, "Duplicate JSON key");
            }
            return true;
        }
        return fail(ProtocolErrorCode::InvalidJson, "Invalid JSON container state");
    }

    std::vector<Frame> stack_;
    size_t node_count_ = 0;
    bool root_completed_ = false;
};

bool parse_strict_json_object_impl(
    std::string_view payload,
    Json& out,
    ProtocolError& err,
    size_t max_bytes) {
    if (payload.empty()) {
        return set_err(err, ProtocolErrorCode::InvalidJson, "Empty JSON payload");
    }
    if (payload.size() > max_bytes) {
        return set_err(err, ProtocolErrorCode::OversizedPayloadField, "JSON payload exceeds maximum allowed size");
    }
    if (!is_valid_utf8(payload)) {
        return set_err(err, ProtocolErrorCode::InvalidUtf8, "Payload contains invalid UTF-8 bytes");
    }

    StrictJsonSax sax;
    const bool ok = Json::sax_parse(payload.begin(), payload.end(), &sax, Json::input_format_t::json, true);
    if (!ok || !sax.finalized_ok()) {
        if (sax.error.code != ProtocolErrorCode::None) {
            err = std::move(sax.error);
        } else {
            set_err(err, ProtocolErrorCode::InvalidJson, "Malformed JSON payload");
        }
        return false;
    }
    out = std::move(sax.root);
    return true;
}

bool check_allowed_keys(
    const Json& obj,
    std::initializer_list<const char*> allowed,
    ProtocolError& err,
    const char* context) {
    for (auto it = obj.begin(); it != obj.end(); ++it) {
        bool found = false;
        for (const char* k : allowed) {
            if (it.key() == k) {
                found = true;
                break;
            }
        }
        if (!found) {
            return set_err(
                err,
                ProtocolErrorCode::UnknownField,
                std::string("Unknown field in ") + context);
        }
    }
    return true;
}

bool extract_uint64_range(
    const Json& obj,
    const char* key,
    uint64_t min_val,
    uint64_t max_val,
    uint64_t& out,
    ProtocolError& err) {
    if (!obj.contains(key)) {
        return set_err(err, ProtocolErrorCode::MissingRequiredField, std::string("Missing field: ") + key);
    }
    const Json& v = obj.at(key);
    if (!v.is_number_integer()) {
        return set_err(err, ProtocolErrorCode::InvalidFieldType, std::string("Field must be an integer: ") + key);
    }
    uint64_t parsed = 0;
    if (v.is_number_unsigned()) {
        parsed = v.get<uint64_t>();
    } else {
        const int64_t sv = v.get<int64_t>();
        if (sv < 0) {
            return set_err(err, ProtocolErrorCode::OutOfRangeInteger, std::string("Integer out of range: ") + key);
        }
        parsed = static_cast<uint64_t>(sv);
    }
    if (parsed > kMaxSafeJsInteger || parsed < min_val || parsed > max_val) {
        return set_err(err, ProtocolErrorCode::OutOfRangeInteger, std::string("Integer out of range: ") + key);
    }
    out = parsed;
    return true;
}

bool extract_int64_range(
    const Json& obj,
    const char* key,
    int64_t min_val,
    int64_t max_val,
    int64_t& out,
    ProtocolError& err) {
    if (!obj.contains(key)) {
        return set_err(err, ProtocolErrorCode::MissingRequiredField, std::string("Missing field: ") + key);
    }
    const Json& v = obj.at(key);
    if (!v.is_number_integer()) {
        return set_err(err, ProtocolErrorCode::InvalidFieldType, std::string("Field must be an integer: ") + key);
    }
    int64_t parsed = 0;
    if (v.is_number_unsigned()) {
        const uint64_t uv = v.get<uint64_t>();
        if (uv > kMaxSafeJsInteger) {
            return set_err(err, ProtocolErrorCode::OutOfRangeInteger, std::string("Integer out of range: ") + key);
        }
        parsed = static_cast<int64_t>(uv);
    } else {
        parsed = v.get<int64_t>();
    }
    if (parsed < -static_cast<int64_t>(kMaxSafeJsInteger) ||
        parsed > static_cast<int64_t>(kMaxSafeJsInteger) ||
        parsed < min_val ||
        parsed > max_val) {
        return set_err(err, ProtocolErrorCode::OutOfRangeInteger, std::string("Integer out of range: ") + key);
    }
    out = parsed;
    return true;
}

bool extract_required_string(const Json& obj, const char* key, std::string& out, ProtocolError& err) {
    if (!obj.contains(key)) {
        return set_err(err, ProtocolErrorCode::MissingRequiredField, std::string("Missing field: ") + key);
    }
    const Json& v = obj.at(key);
    if (!v.is_string()) {
        return set_err(err, ProtocolErrorCode::InvalidFieldType, std::string("Field must be a string: ") + key);
    }
    out = v.get<std::string>();
    if (!is_valid_utf8(out)) {
        return set_err(err, ProtocolErrorCode::InvalidUtf8, std::string("Invalid UTF-8 in field: ") + key);
    }
    return true;
}

bool extract_required_bool(const Json& obj, const char* key, bool& out, ProtocolError& err) {
    if (!obj.contains(key)) {
        return set_err(err, ProtocolErrorCode::MissingRequiredField, std::string("Missing field: ") + key);
    }
    const Json& v = obj.at(key);
    if (!v.is_boolean()) {
        return set_err(err, ProtocolErrorCode::InvalidFieldType, std::string("Field must be a boolean: ") + key);
    }
    out = v.get<bool>();
    return true;
}

bool parse_caller_limits_obj(const Json& limits_val, CallerLimits& out, ProtocolError& err) {
    if (!limits_val.is_object()) {
        return set_err(err, ProtocolErrorCode::InvalidFieldType, "limits must be a JSON object");
    }
    if (!check_allowed_keys(limits_val, {"deadline_ms", "memory_bytes"}, err, "limits")) {
        return false;
    }
    if (limits_val.contains("deadline_ms")) {
        uint64_t val = 0;
        if (!extract_uint64_range(limits_val, "deadline_ms", 1, kMaxDeadlineOverrideMs, val, err)) {
            return false;
        }
        out.deadline_ms = static_cast<uint32_t>(val);
    }
    if (limits_val.contains("memory_bytes")) {
        uint64_t val = 0;
        if (!extract_uint64_range(limits_val, "memory_bytes", 1, kMaxMemoryOverrideBytes, val, err)) {
            return false;
        }
        out.memory_bytes = val;
    }
    return true;
}

constexpr int kBase64DecodeTable[256] = {
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,-1,-1,63,
    52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-1,-1,-1,
    -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,
    15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,-1,
    -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
    41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
};

constexpr char kBase64Alphabet[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

bool validate_request_struct(const IpcRequest& req, ProtocolError& err) {
    if (req.protocol_version != kProtocolVersion) {
        return set_err(err, ProtocolErrorCode::UnsupportedProtocolVersion, "Unsupported protocol_version");
    }
    if (!is_valid_identifier(req.request_id)) {
        return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid request_id (1..64 ASCII chars)");
    }
    if (!is_valid_identifier(req.session_id)) {
        return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid session_id (1..64 ASCII chars)");
    }
    if (req.seq == 0 || req.seq > kMaxSafeJsInteger) {
        return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "seq must be in [1, 2^53 - 1]");
    }

    switch (req.op) {
        case IpcOp::GetStatus:
            if (req.query_request_id.has_value() && !is_valid_identifier(*req.query_request_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid query_request_id");
            }
            return true;

        case IpcOp::BeginJob: {
            if (!req.job_id.empty()) {
                return set_err(err, ProtocolErrorCode::UnknownField, "job_id is broker-owned and forbidden in begin_job");
            }
            if (!is_supported_language(req.language)) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Unsupported language");
            }
            std::vector<uint8_t> decoded;
            if (!base64_decode_strict(req.source_base64, kMaxSourceDecodedBytes, decoded, &err)) {
                return false;
            }
            if (decoded.empty()) {
                return set_err(err, ProtocolErrorCode::EmptySourceCode, "source_code must not be empty");
            }
            std::string_view src_view(reinterpret_cast<const char*>(decoded.data()), decoded.size());
            if (!is_valid_utf8(src_view)) {
                return set_err(err, ProtocolErrorCode::InvalidUtf8, "source_code must be valid UTF-8");
            }
            if (!is_nonempty_trimmed_utf8(src_view)) {
                return set_err(err, ProtocolErrorCode::EmptySourceCode, "source_code must not be whitespace-only");
            }
            if (req.limits.has_value()) {
                if (req.limits->deadline_ms.has_value() &&
                    (*req.limits->deadline_ms == 0 || *req.limits->deadline_ms > kMaxDeadlineOverrideMs)) {
                    return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "limits.deadline_ms out of range");
                }
                if (req.limits->memory_bytes.has_value() &&
                    (*req.limits->memory_bytes == 0 || *req.limits->memory_bytes > kMaxMemoryOverrideBytes)) {
                    return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "limits.memory_bytes out of range");
                }
            }
            return true;
        }

        case IpcOp::RunPhase: {
            if (!is_valid_broker_job_id(req.job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid broker job_id");
            }
            if (req.limits.has_value()) {
                return set_err(err, ProtocolErrorCode::UnknownField, "limits are not permitted in run_phase");
            }
            if (req.phase == RunPhaseKind::Compile) {
                if (req.phase_index.has_value()) {
                    return set_err(err, ProtocolErrorCode::UnknownField, "phase_index is not permitted for compile phase");
                }
                if (!req.stdin_base64.empty()) {
                    return set_err(err, ProtocolErrorCode::UnknownField, "stdin_base64 is not permitted for compile phase");
                }
            } else {
                if (!req.phase_index.has_value()) {
                    return set_err(err, ProtocolErrorCode::MissingRequiredField, "phase_index is required for execute phase");
                }
                if (*req.phase_index > kMaxExecutionPhaseIndex) {
                    return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "phase_index must be in [0, 99]");
                }
                std::vector<uint8_t> decoded;
                if (!base64_decode_strict(req.stdin_base64, kMaxStdinDecodedBytes, decoded, &err)) {
                    return false;
                }
            }
            if (req.max_output_bytes.has_value() &&
                (*req.max_output_bytes == 0 || *req.max_output_bytes > kMaxOutputDecodedBytes)) {
                return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "max_output_bytes out of range");
            }
            return true;
        }

        case IpcOp::CancelJob:
            if (!is_valid_broker_job_id(req.job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid broker job_id");
            }
            if (req.reason.has_value()) {
                if (req.reason->empty() || req.reason->size() > 256u ||
                    req.reason->find('\0') != std::string::npos || !is_valid_utf8(*req.reason)) {
                    return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid cancel reason");
                }
            }
            return true;

        case IpcOp::FinishJob:
            if (!is_valid_broker_job_id(req.job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid broker job_id");
            }
            return true;
    }
    return set_err(err, ProtocolErrorCode::UnsupportedOperation, "Unsupported operation");
}

bool validate_response_struct(
    const IpcResponse& resp,
    ProtocolError& err,
    std::optional<uint32_t> requested_max_output_bytes) {
    if (resp.protocol_version != kProtocolVersion) {
        return set_err(err, ProtocolErrorCode::UnsupportedProtocolVersion, "Unsupported protocol_version");
    }
    if (!is_valid_identifier(resp.request_id)) {
        return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid request_id (1..64 ASCII chars)");
    }
    if (!is_valid_identifier(resp.session_id)) {
        return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid session_id (1..64 ASCII chars)");
    }
    if (resp.ok) {
        if (resp.seq == 0 || resp.seq > kMaxSafeJsInteger) {
            return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "seq must be in [1, 2^53 - 1]");
        }
        if (resp.error.has_value()) {
            return set_err(err, ProtocolErrorCode::UnknownField, "error is not allowed when ok is true");
        }
    } else {
        if (resp.seq > kMaxSafeJsInteger) {
            return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "seq out of safe range");
        }
        if (!resp.error.has_value()) {
            return set_err(err, ProtocolErrorCode::MissingRequiredField, "error object is required when ok is false");
        }
        if (!is_allowed_error_code(resp.error->code)) {
            return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Disallowed or invalid error.code");
        }
        if (resp.error->message.empty() || resp.error->message.size() > kMaxErrorMessageLength ||
            !is_valid_utf8(resp.error->message)) {
            return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid error.message");
        }
        return true;
    }

    switch (resp.op) {
        case IpcOp::GetStatus:
            if (resp.active_job_id.has_value() && !is_valid_broker_job_id(*resp.active_job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid active_job_id");
            }
            if (resp.control_connections > kMaxProductionIpcConnections) {
                return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "control_connections out of range");
            }
            if (resp.last_mutating_seq > kMaxSafeJsInteger) {
                return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "last_mutating_seq out of safe range");
            }
            if (resp.query_request_status.has_value() && !is_valid_query_status(*resp.query_request_status)) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid query_request_status");
            }
            return true;

        case IpcOp::BeginJob:
            if (!is_valid_broker_job_id(resp.job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid broker job_id");
            }
            if (resp.state != BrokerState::JobAdmitted) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "begin_job state must be JOB_ADMITTED");
            }
            return true;

        case IpcOp::RunPhase: {
            if (!is_valid_broker_job_id(resp.job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid broker job_id");
            }
            if (resp.phase == RunPhaseKind::Compile) {
                if (resp.phase_index.has_value()) {
                    return set_err(err, ProtocolErrorCode::UnknownField, "phase_index not allowed for compile response");
                }
            } else {
                if (!resp.phase_index.has_value() || *resp.phase_index > kMaxExecutionPhaseIndex) {
                    return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "Invalid or missing phase_index");
                }
            }
            if (!is_allowed_result_status(resp.status)) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid phase result status");
            }
            if (resp.exit_code.has_value() && (*resp.exit_code < 0 || *resp.exit_code > 255)) {
                return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "exit_code must be in [0, 255]");
            }
            if (resp.signal.has_value() && !is_allowed_signal_name(*resp.signal)) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Disallowed or invalid signal identifier");
            }
            // Mutual consistency of exit_code and signal
            if (resp.exit_code.has_value() && resp.signal.has_value()) {
                return set_err(
                    err,
                    ProtocolErrorCode::InvalidFieldType,
                    "exit_code and signal are mutually exclusive");
            }
            if (!resp.exit_code.has_value() && !resp.signal.has_value() && resp.status != "InternalError") {
                return set_err(
                    err,
                    ProtocolErrorCode::InvalidFieldType,
                    "Either exit_code or signal must be present unless status is InternalError");
            }
            if (resp.status == "Success" && (!resp.exit_code.has_value() || *resp.exit_code != 0 || resp.signal.has_value())) {
                return set_err(
                    err,
                    ProtocolErrorCode::InvalidFieldType,
                    "Success status requires exit_code == 0 and signal == null");
            }

            const size_t output_cap = requested_max_output_bytes.has_value()
                ? std::min<size_t>(*requested_max_output_bytes, kMaxOutputDecodedBytes)
                : kMaxOutputDecodedBytes;

            std::vector<uint8_t> out_bytes;
            std::vector<uint8_t> err_bytes;
            if (!base64_decode_strict(resp.stdout_base64, kMaxOutputDecodedBytes, out_bytes, &err)) {
                return false;
            }
            if (!base64_decode_strict(resp.stderr_base64, kMaxOutputDecodedBytes, err_bytes, &err)) {
                return false;
            }
            const size_t combined = out_bytes.size() + err_bytes.size();
            if (combined > kMaxOutputDecodedBytes || combined > output_cap) {
                return set_err(
                    err,
                    ProtocolErrorCode::OversizedPayloadField,
                    "Combined stdout and stderr exceeds allowed output limit");
            }
            if (resp.output_bytes != combined) {
                return set_err(
                    err,
                    ProtocolErrorCode::OutOfRangeInteger,
                    "output_bytes must equal decoded stdout + stderr byte length");
            }
            if (resp.duration_ms > kMaxSafeJsInteger) {
                return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "duration_ms out of safe range");
            }
            if (resp.memory_peak_bytes.has_value() && *resp.memory_peak_bytes > kMaxSafeJsInteger) {
                return set_err(err, ProtocolErrorCode::OutOfRangeInteger, "memory_peak_bytes out of safe range");
            }
            if (resp.phase_error.has_value()) {
                if (!is_allowed_error_code(resp.phase_error->code)) {
                    return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Disallowed phase_error.code");
                }
                if (resp.phase_error->message.empty() ||
                    resp.phase_error->message.size() > kMaxErrorMessageLength ||
                    !is_valid_utf8(resp.phase_error->message)) {
                    return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid phase_error.message");
                }
            }
            return true;
        }

        case IpcOp::CancelJob:
            if (!is_valid_broker_job_id(resp.job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid broker job_id");
            }
            return true;

        case IpcOp::FinishJob:
            if (!is_valid_broker_job_id(resp.job_id)) {
                return set_err(err, ProtocolErrorCode::InvalidIdentifier, "Invalid broker job_id");
            }
            return true;
    }
    return set_err(err, ProtocolErrorCode::UnsupportedOperation, "Unsupported operation");
}

}  // namespace

const char* to_string(IpcOp op) noexcept {
    switch (op) {
        case IpcOp::GetStatus: return "get_status";
        case IpcOp::BeginJob: return "begin_job";
        case IpcOp::RunPhase: return "run_phase";
        case IpcOp::CancelJob: return "cancel_job";
        case IpcOp::FinishJob: return "finish_job";
    }
    return "unknown";
}

std::optional<IpcOp> parse_ipc_op(std::string_view raw) noexcept {
    if (raw == "get_status") return IpcOp::GetStatus;
    if (raw == "begin_job") return IpcOp::BeginJob;
    if (raw == "run_phase") return IpcOp::RunPhase;
    if (raw == "cancel_job") return IpcOp::CancelJob;
    if (raw == "finish_job") return IpcOp::FinishJob;
    return std::nullopt;
}

const char* to_string(RunPhaseKind phase) noexcept {
    switch (phase) {
        case RunPhaseKind::Compile: return "compile";
        case RunPhaseKind::Execute: return "execute";
    }
    return "unknown";
}

std::optional<RunPhaseKind> parse_run_phase_kind(std::string_view raw) noexcept {
    if (raw == "compile") return RunPhaseKind::Compile;
    if (raw == "execute") return RunPhaseKind::Execute;
    return std::nullopt;
}

const char* to_string(ProtocolErrorCode code) noexcept {
    switch (code) {
        case ProtocolErrorCode::None: return "NONE";
        case ProtocolErrorCode::InvalidJson: return "ERR_INVALID_JSON";
        case ProtocolErrorCode::DuplicateJsonKey: return "ERR_DUPLICATE_JSON_KEY";
        case ProtocolErrorCode::ExcessiveNesting: return "ERR_EXCESSIVE_NESTING";
        case ProtocolErrorCode::TrailingData: return "ERR_TRAILING_DATA";
        case ProtocolErrorCode::NotJsonObject: return "ERR_NOT_JSON_OBJECT";
        case ProtocolErrorCode::UnsupportedProtocolVersion: return "ERR_UNSUPPORTED_PROTOCOL_VERSION";
        case ProtocolErrorCode::UnsupportedOperation: return "ERR_UNSUPPORTED_OPERATION";
        case ProtocolErrorCode::UnknownField: return "ERR_UNKNOWN_FIELD";
        case ProtocolErrorCode::MissingRequiredField: return "ERR_MISSING_REQUIRED_FIELD";
        case ProtocolErrorCode::InvalidFieldType: return "ERR_INVALID_FIELD_TYPE";
        case ProtocolErrorCode::InvalidUtf8: return "ERR_INVALID_UTF8";
        case ProtocolErrorCode::OutOfRangeInteger: return "ERR_OUT_OF_RANGE_INTEGER";
        case ProtocolErrorCode::InvalidIdentifier: return "ERR_INVALID_IDENTIFIER";
        case ProtocolErrorCode::InvalidBase64: return "ERR_INVALID_BASE64";
        case ProtocolErrorCode::OversizedPayloadField: return "ERR_OVERSIZED_PAYLOAD_FIELD";
        case ProtocolErrorCode::EmptySourceCode: return "ERR_EMPTY_SOURCE_CODE";
        case ProtocolErrorCode::SessionMismatch: return "ERR_SESSION_MISMATCH";
        case ProtocolErrorCode::StaleSequence: return "ERR_STALE_SEQUENCE";
        case ProtocolErrorCode::DuplicateRequestId: return "ERR_DUPLICATE_REQUEST_ID";
        case ProtocolErrorCode::UnauthorizedChannel: return "ERR_UNAUTHORIZED_CHANNEL";
        case ProtocolErrorCode::OwnershipLost: return "ERR_OWNERSHIP_LOST";
        case ProtocolErrorCode::StaleJob: return "ERR_STALE_JOB";
        case ProtocolErrorCode::JobAlreadyActive: return "ERR_JOB_ALREADY_ACTIVE";
        case ProtocolErrorCode::JobTerminating: return "ERR_JOB_TERMINATING";
    }
    return "ERR_UNKNOWN";
}

bool is_allowed_result_status(std::string_view s) noexcept {
    return s == "Success" ||
           s == "CompileError" ||
           s == "CompilationTimeout" ||
           s == "CompilationResourceLimitExceeded" ||
           s == "TimeLimitExceeded" ||
           s == "MemoryLimitExceeded" ||
           s == "OutputLimitExceeded" ||
           s == "RuntimeError" ||
           s == "InternalError";
}

bool is_allowed_signal_name(std::string_view s) noexcept {
    if (s.empty() || s.size() > kMaxSignalNameLength) {
        return false;
    }
    return s == "SIGHUP" ||
           s == "SIGINT" ||
           s == "SIGQUIT" ||
           s == "SIGILL" ||
           s == "SIGTRAP" ||
           s == "SIGABRT" ||
           s == "SIGBUS" ||
           s == "SIGFPE" ||
           s == "SIGKILL" ||
           s == "SIGUSR1" ||
           s == "SIGSEGV" ||
           s == "SIGUSR2" ||
           s == "SIGPIPE" ||
           s == "SIGALRM" ||
           s == "SIGTERM" ||
           s == "SIGXCPU" ||
           s == "SIGXFSZ" ||
           s == "SIGSYS";
}

bool is_allowed_error_code(std::string_view s) noexcept {
    if (s.empty() || s.size() > kMaxErrorCodeLength) {
        return false;
    }
    return s == "ERR_INVALID_JSON" ||
           s == "ERR_DUPLICATE_JSON_KEY" ||
           s == "ERR_EXCESSIVE_NESTING" ||
           s == "ERR_TRAILING_DATA" ||
           s == "ERR_NOT_JSON_OBJECT" ||
           s == "ERR_UNSUPPORTED_PROTOCOL_VERSION" ||
           s == "ERR_UNSUPPORTED_OPERATION" ||
           s == "ERR_UNKNOWN_FIELD" ||
           s == "ERR_MISSING_REQUIRED_FIELD" ||
           s == "ERR_INVALID_FIELD_TYPE" ||
           s == "ERR_INVALID_UTF8" ||
           s == "ERR_OUT_OF_RANGE_INTEGER" ||
           s == "ERR_INVALID_IDENTIFIER" ||
           s == "ERR_INVALID_BASE64" ||
           s == "ERR_OVERSIZED_PAYLOAD_FIELD" ||
           s == "ERR_EMPTY_SOURCE_CODE" ||
           s == "ERR_ZERO_LENGTH_FRAME" ||
           s == "ERR_OVERSIZED_FRAME" ||
           s == "ERR_SESSION_MISMATCH" ||
           s == "ERR_STALE_SEQUENCE" ||
           s == "ERR_DUPLICATE_REQUEST_ID" ||
           s == "ERR_UNAUTHORIZED_CHANNEL" ||
           s == "ERR_OWNERSHIP_LOST" ||
           s == "ERR_STALE_JOB" ||
           s == "ERR_JOB_ALREADY_ACTIVE" ||
           s == "ERR_RANDOMNESS_FAILURE" ||
           s == "ERR_CLEANUP_FAILED" ||
           s == "ERR_SHUTTING_DOWN" ||
           s == "ERR_INVALID_JOB_ID" ||
           s == "ERR_UNSUPPORTED_LANGUAGE" ||
           s == "ERR_LANGUAGE_COMPILE_MISMATCH" ||
           s == "ERR_INTERPRETED_CANNOT_COMPILE" ||
           s == "ERR_INVALID_TRANSITION" ||
           s == "ERR_PHASE_IN_PROGRESS" ||
           s == "ERR_COMPILE_FAILED" ||
           s == "ERR_JOB_TERMINATING" ||
           s == "ERR_JOB_CANCELLED" ||
           s == "ERR_COMPILE_REQUIRED" ||
           s == "ERR_PHASE_INDEX_OUT_OF_RANGE" ||
           s == "ERR_NON_SEQUENTIAL_PHASE_INDEX" ||
           s == "ERR_PHASE_INDEX_MISMATCH" ||
           s == "ERR_STALE_OR_UNKNOWN_JOB" ||
           s == "ERR_ARTIFACT_VERIFICATION_FAILED" ||
           s == "ERR_DURABILITY_FAILED" ||
           s == "ERR_UNCERTAIN_DURABILITY" ||
           s == "NSJAIL_INTERNAL_FAILURE" ||
           s == "CGROUP_TELEMETRY_FAILED" ||
           s == "CGROUP_LIMIT_VERIFY_FAILED" ||
           s == "CGROUP_LIMIT_INIT_FAILED" ||
           s == "CGROUP_LIMIT_FILE_MISSING" ||
           s == "CGROUP_LIMIT_UNREADABLE" ||
           s == "CGROUP_LIMIT_MALFORMED" ||
           s == "CGROUP_LIMIT_WRITE_FAILED" ||
           s == "CGROUP_SERVICE_LIMITS_MISMATCH" ||
           s == "CGROUP_PROFILE_CONFLICT" ||
           s == "CGROUP_AZURE_SMALL_REQUIRES_EC2" ||
           s == "CGROUP_PARENT_TELEMETRY_MISSING" ||
           s == "CGROUP_PARENT_TELEMETRY_UNREADABLE" ||
           s == "CGROUP_PARENT_TELEMETRY_MALFORMED" ||
           s == "AGGREGATE_CGROUP_OOM" ||
           s == "DAEMON_CGROUP_OOM" ||
           s == "MISSING_BUILD_ARTIFACT" ||
           s == "JOB_DEADLINE_EXCEEDED" ||
           s == "CLIENT_ABORTED" ||
           s == "INTERNAL_ERROR";
}

bool is_valid_utf8(std::string_view sv) noexcept {
    const auto* bytes = reinterpret_cast<const uint8_t*>(sv.data());
    const size_t n = sv.size();
    size_t i = 0;
    while (i < n) {
        const uint8_t b0 = bytes[i];
        if (b0 <= 0x7Fu) {
            ++i;
            continue;
        }
        if (b0 >= 0xC2u && b0 <= 0xDFu) {
            if (i + 1 >= n) return false;
            const uint8_t b1 = bytes[i + 1];
            if ((b1 & 0xC0u) != 0x80u) return false;
            i += 2;
            continue;
        }
        if (b0 >= 0xE0u && b0 <= 0xEFu) {
            if (i + 2 >= n) return false;
            const uint8_t b1 = bytes[i + 1];
            const uint8_t b2 = bytes[i + 2];
            if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u) return false;
            if (b0 == 0xE0u && b1 < 0xA0u) return false;  // Overlong
            if (b0 == 0xEDu && b1 >= 0xA0u) return false; // UTF-16 surrogates U+D800..U+DFFF
            i += 3;
            continue;
        }
        if (b0 >= 0xF0u && b0 <= 0xF4u) {
            if (i + 3 >= n) return false;
            const uint8_t b1 = bytes[i + 1];
            const uint8_t b2 = bytes[i + 2];
            const uint8_t b3 = bytes[i + 3];
            if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u) {
                return false;
            }
            if (b0 == 0xF0u && b1 < 0x90u) return false;  // Overlong
            if (b0 == 0xF4u && b1 > 0x8Fu) return false;  // > U+10FFFF
            i += 4;
            continue;
        }
        return false;
    }
    return true;
}

bool is_nonempty_trimmed_utf8(std::string_view sv) noexcept {
    if (!is_valid_utf8(sv) || sv.empty()) {
        return false;
    }
    const auto* bytes = reinterpret_cast<const uint8_t*>(sv.data());
    const size_t n = sv.size();
    size_t i = 0;
    while (i < n) {
        const uint8_t b0 = bytes[i];
        if (b0 <= 0x7Fu) {
            if (b0 != ' ' && b0 != '\t' && b0 != '\n' && b0 != '\r' && b0 != '\v' && b0 != '\f') {
                return true;
            }
            ++i;
            continue;
        }
        uint32_t cp = 0;
        size_t len = 0;
        if (b0 <= 0xDFu) {
            cp = ((b0 & 0x1Fu) << 6) | (bytes[i + 1] & 0x3Fu);
            len = 2;
        } else if (b0 <= 0xEFu) {
            cp = ((b0 & 0x0Fu) << 12) | ((bytes[i + 1] & 0x3Fu) << 6) | (bytes[i + 2] & 0x3Fu);
            len = 3;
        } else {
            cp = ((b0 & 0x07u) << 18) | ((bytes[i + 1] & 0x3Fu) << 12) |
                 ((bytes[i + 2] & 0x3Fu) << 6) | (bytes[i + 3] & 0x3Fu);
            len = 4;
        }
        const bool is_unicode_ws =
            cp == 0x00A0u || cp == 0x1680u ||
            (cp >= 0x2000u && cp <= 0x200Au) ||
            cp == 0x2028u || cp == 0x2029u ||
            cp == 0x202Fu || cp == 0x205Fu ||
            cp == 0x3000u || cp == 0xFEFFu;
        if (!is_unicode_ws) {
            return true;
        }
        i += len;
    }
    return false;
}

std::string base64_encode(const uint8_t* data, size_t len) {
    if (len == 0 || data == nullptr) {
        return {};
    }
    const size_t out_len = ((len + 2u) / 3u) * 4u;
    std::string out;
    out.resize(out_len);

    size_t in_idx = 0;
    size_t out_idx = 0;
    while (in_idx + 3u <= len) {
        const uint32_t triple =
            (static_cast<uint32_t>(data[in_idx]) << 16) |
            (static_cast<uint32_t>(data[in_idx + 1u]) << 8) |
            static_cast<uint32_t>(data[in_idx + 2u]);
        out[out_idx++] = kBase64Alphabet[(triple >> 18) & 0x3Fu];
        out[out_idx++] = kBase64Alphabet[(triple >> 12) & 0x3Fu];
        out[out_idx++] = kBase64Alphabet[(triple >> 6) & 0x3Fu];
        out[out_idx++] = kBase64Alphabet[triple & 0x3Fu];
        in_idx += 3u;
    }

    const size_t rem = len - in_idx;
    if (rem == 1u) {
        const uint32_t v = static_cast<uint32_t>(data[in_idx]) << 16;
        out[out_idx++] = kBase64Alphabet[(v >> 18) & 0x3Fu];
        out[out_idx++] = kBase64Alphabet[(v >> 12) & 0x3Fu];
        out[out_idx++] = '=';
        out[out_idx++] = '=';
    } else if (rem == 2u) {
        const uint32_t v =
            (static_cast<uint32_t>(data[in_idx]) << 16) |
            (static_cast<uint32_t>(data[in_idx + 1u]) << 8);
        out[out_idx++] = kBase64Alphabet[(v >> 18) & 0x3Fu];
        out[out_idx++] = kBase64Alphabet[(v >> 12) & 0x3Fu];
        out[out_idx++] = kBase64Alphabet[(v >> 6) & 0x3Fu];
        out[out_idx++] = '=';
    }
    return out;
}

bool base64_decode_strict(
    std::string_view encoded,
    size_t max_decoded_bytes,
    std::vector<uint8_t>& out,
    ProtocolError* err) {
    out.clear();
    if (encoded.empty()) {
        return true;
    }
    if (encoded.size() % 4u != 0) {
        return set_err(err, ProtocolErrorCode::InvalidBase64, "Base64 length must be a multiple of 4");
    }

    const size_t max_encoded_len = ((max_decoded_bytes + 2u) / 3u) * 4u;
    if (encoded.size() > max_encoded_len) {
        return set_err(err, ProtocolErrorCode::OversizedPayloadField, "Base64 string exceeds maximum allowed length");
    }

    const size_t len = encoded.size();
    size_t padding = 0;
    if (encoded[len - 1u] == '=') {
        padding += 1u;
        if (encoded[len - 2u] == '=') {
            padding += 1u;
        }
    }

    const size_t decoded_len = (len / 4u) * 3u - padding;
    if (decoded_len > max_decoded_bytes) {
        return set_err(err, ProtocolErrorCode::OversizedPayloadField, "Decoded Base64 exceeds byte limit");
    }

    out.resize(decoded_len);
    size_t out_idx = 0;
    const size_t num_quads = len / 4u;

    for (size_t q = 0; q < num_quads; ++q) {
        const size_t base = q * 4u;
        const bool is_last = (q + 1u == num_quads);
        const uint8_t c0 = static_cast<uint8_t>(encoded[base]);
        const uint8_t c1 = static_cast<uint8_t>(encoded[base + 1u]);
        const uint8_t c2 = static_cast<uint8_t>(encoded[base + 2u]);
        const uint8_t c3 = static_cast<uint8_t>(encoded[base + 3u]);

        const int v0 = kBase64DecodeTable[c0];
        const int v1 = kBase64DecodeTable[c1];
        if (v0 < 0 || v1 < 0) {
            out.clear();
            return set_err(err, ProtocolErrorCode::InvalidBase64, "Invalid Base64 character");
        }

        if (!is_last || padding == 0) {
            const int v2 = kBase64DecodeTable[c2];
            const int v3 = kBase64DecodeTable[c3];
            if (v2 < 0 || v3 < 0) {
                out.clear();
                return set_err(err, ProtocolErrorCode::InvalidBase64, "Invalid Base64 character or misplaced padding");
            }
            const uint32_t triple =
                (static_cast<uint32_t>(v0) << 18) |
                (static_cast<uint32_t>(v1) << 12) |
                (static_cast<uint32_t>(v2) << 6) |
                static_cast<uint32_t>(v3);
            out[out_idx++] = static_cast<uint8_t>((triple >> 16) & 0xFFu);
            out[out_idx++] = static_cast<uint8_t>((triple >> 8) & 0xFFu);
            out[out_idx++] = static_cast<uint8_t>(triple & 0xFFu);
        } else if (padding == 1u) {
            const int v2 = kBase64DecodeTable[c2];
            if (v2 < 0 || c3 != '=') {
                out.clear();
                return set_err(err, ProtocolErrorCode::InvalidBase64, "Malformed Base64 padding");
            }
            if ((v2 & 0x03) != 0) {
                out.clear();
                return set_err(err, ProtocolErrorCode::InvalidBase64, "Noncanonical Base64 unused trailing bits");
            }
            const uint32_t triple =
                (static_cast<uint32_t>(v0) << 18) |
                (static_cast<uint32_t>(v1) << 12) |
                (static_cast<uint32_t>(v2) << 6);
            out[out_idx++] = static_cast<uint8_t>((triple >> 16) & 0xFFu);
            out[out_idx++] = static_cast<uint8_t>((triple >> 8) & 0xFFu);
        } else {
            if (c2 != '=' || c3 != '=') {
                out.clear();
                return set_err(err, ProtocolErrorCode::InvalidBase64, "Malformed Base64 padding");
            }
            if ((v1 & 0x0F) != 0) {
                out.clear();
                return set_err(err, ProtocolErrorCode::InvalidBase64, "Noncanonical Base64 unused trailing bits");
            }
            const uint32_t triple =
                (static_cast<uint32_t>(v0) << 18) |
                (static_cast<uint32_t>(v1) << 12);
            out[out_idx++] = static_cast<uint8_t>((triple >> 16) & 0xFFu);
        }
    }

    return true;
}

bool parse_strict_json_object(
    std::string_view payload,
    nlohmann::json& out,
    ProtocolError& err,
    size_t max_bytes) {
    return parse_strict_json_object_impl(payload, out, err, max_bytes);
}

bool parse_and_validate_request(
    std::string_view json_payload,
    IpcRequest& out,
    ProtocolError& err) {
    out = IpcRequest{};
    err = ProtocolError{};

    Json root;
    if (!parse_strict_json_object(json_payload, root, err, kMaxFramePayloadBytes)) {
        return false;
    }

    uint64_t version = 0;
    if (!extract_uint64_range(root, "protocol_version", 0, kMaxSafeJsInteger, version, err)) {
        return false;
    }
    if (version != kProtocolVersion) {
        return set_err(err, ProtocolErrorCode::UnsupportedProtocolVersion, "Unsupported protocol_version");
    }
    out.protocol_version = static_cast<uint32_t>(version);

    std::string op_str;
    if (!extract_required_string(root, "op", op_str, err)) {
        return false;
    }
    const auto parsed_op = parse_ipc_op(op_str);
    if (!parsed_op.has_value()) {
        return set_err(err, ProtocolErrorCode::UnsupportedOperation, "Unsupported IPC operation");
    }
    out.op = *parsed_op;

    if (!extract_required_string(root, "request_id", out.request_id, err) ||
        !extract_required_string(root, "session_id", out.session_id, err) ||
        !extract_uint64_range(root, "seq", 1, kMaxSafeJsInteger, out.seq, err)) {
        return false;
    }

    switch (out.op) {
        case IpcOp::GetStatus:
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "query_request_id"},
                    err,
                    "get_status request")) {
                return false;
            }
            if (root.contains("query_request_id")) {
                std::string qid;
                if (!extract_required_string(root, "query_request_id", qid, err)) {
                    return false;
                }
                out.query_request_id = std::move(qid);
            }
            break;

        case IpcOp::BeginJob:
            // job_id is strictly broker-owned and omitted from begin_job request allowlist.
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "language", "source_base64", "limits"},
                    err,
                    "begin_job request")) {
                return false;
            }
            if (!extract_required_string(root, "language", out.language, err) ||
                !extract_required_string(root, "source_base64", out.source_base64, err)) {
                return false;
            }
            if (root.contains("limits")) {
                CallerLimits limits;
                if (!parse_caller_limits_obj(root.at("limits"), limits, err)) {
                    return false;
                }
                out.limits = limits;
            }
            break;

        case IpcOp::RunPhase: {
            // Phase-level limits are forbidden; execution overrides are admitted once in begin_job.
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "job_id", "phase", "phase_index", "stdin_base64", "max_output_bytes"},
                    err,
                    "run_phase request")) {
                return false;
            }
            std::string phase_str;
            if (!extract_required_string(root, "job_id", out.job_id, err) ||
                !extract_required_string(root, "phase", phase_str, err)) {
                return false;
            }
            const auto parsed_phase = parse_run_phase_kind(phase_str);
            if (!parsed_phase.has_value()) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid run_phase phase");
            }
            out.phase = *parsed_phase;

            if (root.contains("phase_index")) {
                uint64_t idx = 0;
                if (!extract_uint64_range(root, "phase_index", 0, kMaxExecutionPhaseIndex, idx, err)) {
                    return false;
                }
                out.phase_index = static_cast<uint32_t>(idx);
            }
            if (root.contains("stdin_base64")) {
                if (!extract_required_string(root, "stdin_base64", out.stdin_base64, err)) {
                    return false;
                }
            }
            if (root.contains("max_output_bytes")) {
                uint64_t mob = 0;
                if (!extract_uint64_range(root, "max_output_bytes", 1, kMaxOutputDecodedBytes, mob, err)) {
                    return false;
                }
                out.max_output_bytes = static_cast<uint32_t>(mob);
            }
            break;
        }

        case IpcOp::CancelJob:
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "job_id", "reason"},
                    err,
                    "cancel_job request")) {
                return false;
            }
            if (!extract_required_string(root, "job_id", out.job_id, err)) {
                return false;
            }
            if (root.contains("reason")) {
                std::string r;
                if (!extract_required_string(root, "reason", r, err)) {
                    return false;
                }
                out.reason = std::move(r);
            }
            break;

        case IpcOp::FinishJob:
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "job_id"},
                    err,
                    "finish_job request")) {
                return false;
            }
            if (!extract_required_string(root, "job_id", out.job_id, err)) {
                return false;
            }
            break;
    }

    if (!validate_request_struct(out, err)) {
        return false;
    }

    if (out.op == IpcOp::BeginJob) {
        std::vector<uint8_t> decoded;
        if (!base64_decode_strict(out.source_base64, kMaxSourceDecodedBytes, decoded, &err)) {
            return false;
        }
        out.decoded_source.assign(reinterpret_cast<const char*>(decoded.data()), decoded.size());
    } else if (out.op == IpcOp::RunPhase && out.phase == RunPhaseKind::Execute) {
        if (!base64_decode_strict(out.stdin_base64, kMaxStdinDecodedBytes, out.decoded_stdin, &err)) {
            return false;
        }
    }

    return true;
}

bool serialize_request(const IpcRequest& req, std::string& out_json, ProtocolError& err) {
    out_json.clear();
    err = ProtocolError{};
    if (!validate_request_struct(req, err)) {
        return false;
    }

    Json root = Json::object();
    root["protocol_version"] = req.protocol_version;
    root["op"] = to_string(req.op);
    root["request_id"] = req.request_id;
    root["session_id"] = req.session_id;
    root["seq"] = req.seq;

    auto attach_limits = [&](const std::optional<CallerLimits>& limits) {
        if (!limits.has_value()) return;
        Json lobj = Json::object();
        if (limits->deadline_ms.has_value()) lobj["deadline_ms"] = *limits->deadline_ms;
        if (limits->memory_bytes.has_value()) lobj["memory_bytes"] = *limits->memory_bytes;
        root["limits"] = std::move(lobj);
    };

    switch (req.op) {
        case IpcOp::GetStatus:
            if (req.query_request_id.has_value()) {
                root["query_request_id"] = *req.query_request_id;
            }
            break;
        case IpcOp::BeginJob:
            root["language"] = req.language;
            root["source_base64"] = req.source_base64;
            attach_limits(req.limits);
            break;
        case IpcOp::RunPhase:
            root["job_id"] = req.job_id;
            root["phase"] = to_string(req.phase);
            if (req.phase == RunPhaseKind::Execute) {
                root["phase_index"] = *req.phase_index;
                if (!req.stdin_base64.empty()) {
                    root["stdin_base64"] = req.stdin_base64;
                }
            }
            if (req.max_output_bytes.has_value()) {
                root["max_output_bytes"] = *req.max_output_bytes;
            }
            break;
        case IpcOp::CancelJob:
            root["job_id"] = req.job_id;
            if (req.reason.has_value()) {
                root["reason"] = *req.reason;
            }
            break;
        case IpcOp::FinishJob:
            root["job_id"] = req.job_id;
            break;
    }

    out_json = root.dump(-1, ' ', false, Json::error_handler_t::strict);
    return true;
}

bool parse_and_validate_response(
    std::string_view json_payload,
    IpcResponse& out,
    ProtocolError& err,
    std::optional<uint32_t> requested_max_output_bytes) {
    out = IpcResponse{};
    err = ProtocolError{};

    Json root;
    if (!parse_strict_json_object(json_payload, root, err, kMaxFramePayloadBytes)) {
        return false;
    }

    uint64_t version = 0;
    if (!extract_uint64_range(root, "protocol_version", 0, kMaxSafeJsInteger, version, err)) {
        return false;
    }
    if (version != kProtocolVersion) {
        return set_err(err, ProtocolErrorCode::UnsupportedProtocolVersion, "Unsupported protocol_version");
    }
    out.protocol_version = static_cast<uint32_t>(version);

    std::string op_str;
    if (!extract_required_string(root, "op", op_str, err)) {
        return false;
    }
    const auto parsed_op = parse_ipc_op(op_str);
    if (!parsed_op.has_value()) {
        return set_err(err, ProtocolErrorCode::UnsupportedOperation, "Unsupported IPC operation");
    }
    out.op = *parsed_op;

    if (!extract_required_string(root, "request_id", out.request_id, err) ||
        !extract_required_string(root, "session_id", out.session_id, err) ||
        !extract_required_bool(root, "ok", out.ok, err)) {
        return false;
    }

    const uint64_t min_seq = out.ok ? 1 : 0;
    if (!extract_uint64_range(root, "seq", min_seq, kMaxSafeJsInteger, out.seq, err)) {
        return false;
    }

    if (!out.ok) {
        if (!check_allowed_keys(
                root,
                {"protocol_version", "op", "request_id", "session_id", "seq", "ok", "error"},
                err,
                "error response")) {
            return false;
        }
        if (!root.contains("error") || !root.at("error").is_object()) {
            return set_err(err, ProtocolErrorCode::MissingRequiredField, "error object is required");
        }
        const Json& eobj = root.at("error");
        if (!check_allowed_keys(eobj, {"code", "message", "retryable"}, err, "error")) {
            return false;
        }
        IpcErrorPayload ep;
        if (!extract_required_string(eobj, "code", ep.code, err) ||
            !extract_required_string(eobj, "message", ep.message, err)) {
            return false;
        }
        if (eobj.contains("retryable")) {
            bool retryable = false;
            if (!extract_required_bool(eobj, "retryable", retryable, err)) {
                return false;
            }
            ep.retryable = retryable;
        }
        out.error = std::move(ep);
        return validate_response_struct(out, err, requested_max_output_bytes);
    }

    switch (out.op) {
        case IpcOp::GetStatus: {
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "ok", "state", "ready", "cleanup_failed", "active_job_id", "execution_owner_connected", "control_connections", "last_mutating_seq", "query_request_status"},
                    err,
                    "get_status response")) {
                return false;
            }
            std::string state_str;
            if (!extract_required_string(root, "state", state_str, err)) {
                return false;
            }
            const auto parsed_state = parse_broker_state(state_str);
            if (!parsed_state.has_value()) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid broker state");
            }
            out.state = *parsed_state;
            if (!extract_required_bool(root, "ready", out.ready, err) ||
                !extract_required_bool(root, "cleanup_failed", out.cleanup_failed, err) ||
                !extract_required_bool(root, "execution_owner_connected", out.execution_owner_connected, err)) {
                return false;
            }
            if (!root.contains("active_job_id")) {
                return set_err(err, ProtocolErrorCode::MissingRequiredField, "Missing field: active_job_id");
            }
            if (!root.at("active_job_id").is_null()) {
                std::string jid;
                if (!extract_required_string(root, "active_job_id", jid, err)) {
                    return false;
                }
                out.active_job_id = std::move(jid);
            }
            uint64_t ctrl_count = 0;
            if (!extract_uint64_range(root, "control_connections", 0, kMaxProductionIpcConnections, ctrl_count, err)) {
                return false;
            }
            out.control_connections = static_cast<uint32_t>(ctrl_count);
            if (!extract_uint64_range(root, "last_mutating_seq", 0, kMaxSafeJsInteger, out.last_mutating_seq, err)) {
                return false;
            }
            if (root.contains("query_request_status")) {
                std::string qrs;
                if (!extract_required_string(root, "query_request_status", qrs, err)) {
                    return false;
                }
                out.query_request_status = std::move(qrs);
            }
            break;
        }

        case IpcOp::BeginJob: {
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "ok", "job_id", "state", "requires_compile"},
                    err,
                    "begin_job response")) {
                return false;
            }
            std::string state_str;
            if (!extract_required_string(root, "job_id", out.job_id, err) ||
                !extract_required_string(root, "state", state_str, err) ||
                !extract_required_bool(root, "requires_compile", out.requires_compile, err)) {
                return false;
            }
            const auto parsed_state = parse_broker_state(state_str);
            if (!parsed_state.has_value()) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid broker state");
            }
            out.state = *parsed_state;
            break;
        }

        case IpcOp::RunPhase: {
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "ok", "job_id", "phase", "phase_index", "state", "status", "exit_code", "signal", "stdout_base64", "stderr_base64", "output_bytes", "output_truncated", "timed_out", "oom_killed", "duration_ms", "memory_peak_bytes", "artifact_verified", "phase_error"},
                    err,
                    "run_phase response")) {
                return false;
            }
            std::string phase_str;
            std::string state_str;
            if (!extract_required_string(root, "job_id", out.job_id, err) ||
                !extract_required_string(root, "phase", phase_str, err) ||
                !extract_required_string(root, "state", state_str, err) ||
                !extract_required_string(root, "status", out.status, err) ||
                !extract_required_string(root, "stdout_base64", out.stdout_base64, err) ||
                !extract_required_string(root, "stderr_base64", out.stderr_base64, err)) {
                return false;
            }
            const auto parsed_phase = parse_run_phase_kind(phase_str);
            if (!parsed_phase.has_value()) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid phase");
            }
            out.phase = *parsed_phase;

            const auto parsed_state = parse_broker_state(state_str);
            if (!parsed_state.has_value()) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid state");
            }
            out.state = *parsed_state;

            if (root.contains("phase_index")) {
                uint64_t idx = 0;
                if (!extract_uint64_range(root, "phase_index", 0, kMaxExecutionPhaseIndex, idx, err)) {
                    return false;
                }
                out.phase_index = static_cast<uint32_t>(idx);
            }

            if (!root.contains("exit_code")) {
                return set_err(err, ProtocolErrorCode::MissingRequiredField, "Missing field: exit_code");
            }
            if (!root.at("exit_code").is_null()) {
                int64_t ec = 0;
                if (!extract_int64_range(root, "exit_code", 0, 255, ec, err)) {
                    return false;
                }
                out.exit_code = static_cast<int32_t>(ec);
            }

            if (!root.contains("signal")) {
                return set_err(err, ProtocolErrorCode::MissingRequiredField, "Missing field: signal");
            }
            if (!root.at("signal").is_null()) {
                std::string sig;
                if (!extract_required_string(root, "signal", sig, err)) {
                    return false;
                }
                out.signal = std::move(sig);
            }

            uint64_t ob = 0;
            if (!extract_uint64_range(root, "output_bytes", 0, kMaxOutputDecodedBytes, ob, err)) {
                return false;
            }
            out.output_bytes = static_cast<uint32_t>(ob);

            if (!extract_required_bool(root, "output_truncated", out.output_truncated, err) ||
                !extract_required_bool(root, "timed_out", out.timed_out, err)) {
                return false;
            }

            if (!root.contains("oom_killed")) {
                return set_err(err, ProtocolErrorCode::MissingRequiredField, "Missing field: oom_killed");
            }
            if (!root.at("oom_killed").is_null()) {
                bool okilled = false;
                if (!extract_required_bool(root, "oom_killed", okilled, err)) {
                    return false;
                }
                out.oom_killed = okilled;
            }

            if (!extract_uint64_range(root, "duration_ms", 0, kMaxSafeJsInteger, out.duration_ms, err)) {
                return false;
            }

            if (!root.contains("memory_peak_bytes")) {
                return set_err(err, ProtocolErrorCode::MissingRequiredField, "Missing field: memory_peak_bytes");
            }
            if (!root.at("memory_peak_bytes").is_null()) {
                uint64_t mpb = 0;
                if (!extract_uint64_range(root, "memory_peak_bytes", 0, kMaxSafeJsInteger, mpb, err)) {
                    return false;
                }
                out.memory_peak_bytes = mpb;
            }

            if (root.contains("artifact_verified")) {
                bool av = false;
                if (!extract_required_bool(root, "artifact_verified", av, err)) {
                    return false;
                }
                out.artifact_verified = av;
            }

            if (root.contains("phase_error") && !root.at("phase_error").is_null()) {
                const Json& pe = root.at("phase_error");
                if (!pe.is_object()) {
                    return set_err(err, ProtocolErrorCode::InvalidFieldType, "phase_error must be an object or null");
                }
                if (!check_allowed_keys(pe, {"code", "message"}, err, "phase_error")) {
                    return false;
                }
                IpcPhaseError perr;
                if (!extract_required_string(pe, "code", perr.code, err) ||
                    !extract_required_string(pe, "message", perr.message, err)) {
                    return false;
                }
                out.phase_error = std::move(perr);
            }
            break;
        }

        case IpcOp::CancelJob: {
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "ok", "job_id", "state", "cancelled"},
                    err,
                    "cancel_job response")) {
                return false;
            }
            std::string state_str;
            if (!extract_required_string(root, "job_id", out.job_id, err) ||
                !extract_required_string(root, "state", state_str, err) ||
                !extract_required_bool(root, "cancelled", out.cancelled, err)) {
                return false;
            }
            const auto parsed_state = parse_broker_state(state_str);
            if (!parsed_state.has_value()) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid state");
            }
            out.state = *parsed_state;
            break;
        }

        case IpcOp::FinishJob: {
            if (!check_allowed_keys(
                    root,
                    {"protocol_version", "op", "request_id", "session_id", "seq", "ok", "job_id", "state", "cleaned_up"},
                    err,
                    "finish_job response")) {
                return false;
            }
            std::string state_str;
            if (!extract_required_string(root, "job_id", out.job_id, err) ||
                !extract_required_string(root, "state", state_str, err) ||
                !extract_required_bool(root, "cleaned_up", out.cleaned_up, err)) {
                return false;
            }
            const auto parsed_state = parse_broker_state(state_str);
            if (!parsed_state.has_value()) {
                return set_err(err, ProtocolErrorCode::InvalidFieldType, "Invalid state");
            }
            out.state = *parsed_state;
            break;
        }
    }

    if (!validate_response_struct(out, err, requested_max_output_bytes)) {
        return false;
    }

    if (out.ok && out.op == IpcOp::RunPhase) {
        if (!base64_decode_strict(out.stdout_base64, kMaxOutputDecodedBytes, out.decoded_stdout, &err) ||
            !base64_decode_strict(out.stderr_base64, kMaxOutputDecodedBytes, out.decoded_stderr, &err)) {
            return false;
        }
    }

    return true;
}

bool serialize_response(const IpcResponse& resp, std::string& out_json, ProtocolError& err) {
    out_json.clear();
    err = ProtocolError{};
    if (!validate_response_struct(resp, err, std::nullopt)) {
        return false;
    }

    Json root = Json::object();
    root["protocol_version"] = resp.protocol_version;
    root["op"] = to_string(resp.op);
    root["request_id"] = resp.request_id;
    root["session_id"] = resp.session_id;
    root["seq"] = resp.seq;
    root["ok"] = resp.ok;

    if (!resp.ok) {
        Json eobj = Json::object();
        eobj["code"] = resp.error->code;
        eobj["message"] = resp.error->message;
        if (resp.error->retryable.has_value()) {
            eobj["retryable"] = *resp.error->retryable;
        }
        root["error"] = std::move(eobj);
        out_json = root.dump(-1, ' ', false, Json::error_handler_t::strict);
        return true;
    }

    switch (resp.op) {
        case IpcOp::GetStatus:
            root["state"] = to_string(resp.state);
            root["ready"] = resp.ready;
            root["cleanup_failed"] = resp.cleanup_failed;
            if (resp.active_job_id.has_value()) {
                root["active_job_id"] = *resp.active_job_id;
            } else {
                root["active_job_id"] = nullptr;
            }
            root["execution_owner_connected"] = resp.execution_owner_connected;
            root["control_connections"] = resp.control_connections;
            root["last_mutating_seq"] = resp.last_mutating_seq;
            if (resp.query_request_status.has_value()) {
                root["query_request_status"] = *resp.query_request_status;
            }
            break;

        case IpcOp::BeginJob:
            root["job_id"] = resp.job_id;
            root["state"] = to_string(resp.state);
            root["requires_compile"] = resp.requires_compile;
            break;

        case IpcOp::RunPhase:
            root["job_id"] = resp.job_id;
            root["phase"] = to_string(resp.phase);
            if (resp.phase == RunPhaseKind::Execute) {
                root["phase_index"] = *resp.phase_index;
            }
            root["state"] = to_string(resp.state);
            root["status"] = resp.status;
            if (resp.exit_code.has_value()) {
                root["exit_code"] = *resp.exit_code;
            } else {
                root["exit_code"] = nullptr;
            }
            if (resp.signal.has_value()) {
                root["signal"] = *resp.signal;
            } else {
                root["signal"] = nullptr;
            }
            root["stdout_base64"] = resp.stdout_base64;
            root["stderr_base64"] = resp.stderr_base64;
            root["output_bytes"] = resp.output_bytes;
            root["output_truncated"] = resp.output_truncated;
            root["timed_out"] = resp.timed_out;
            if (resp.oom_killed.has_value()) {
                root["oom_killed"] = *resp.oom_killed;
            } else {
                root["oom_killed"] = nullptr;
            }
            root["duration_ms"] = resp.duration_ms;
            if (resp.memory_peak_bytes.has_value()) {
                root["memory_peak_bytes"] = *resp.memory_peak_bytes;
            } else {
                root["memory_peak_bytes"] = nullptr;
            }
            if (resp.artifact_verified.has_value()) {
                root["artifact_verified"] = *resp.artifact_verified;
            }
            if (resp.phase_error.has_value()) {
                Json pe = Json::object();
                pe["code"] = resp.phase_error->code;
                pe["message"] = resp.phase_error->message;
                root["phase_error"] = std::move(pe);
            }
            break;

        case IpcOp::CancelJob:
            root["job_id"] = resp.job_id;
            root["state"] = to_string(resp.state);
            root["cancelled"] = resp.cancelled;
            break;

        case IpcOp::FinishJob:
            root["job_id"] = resp.job_id;
            root["state"] = to_string(resp.state);
            root["cleaned_up"] = resp.cleaned_up;
            break;
    }

    out_json = root.dump(-1, ' ', false, Json::error_handler_t::strict);
    return true;
}

std::optional<std::string> generate_broker_session_id(const RandomBytesFn& rng) {
    if (!rng) {
        return std::nullopt;
    }
    std::array<uint8_t, 16> bytes{};
    if (!rng(bytes.data(), bytes.size())) {
        return std::nullopt;
    }
    bytes[6] = static_cast<uint8_t>((bytes[6] & 0x0Fu) | 0x40u);
    bytes[8] = static_cast<uint8_t>((bytes[8] & 0x3Fu) | 0x80u);
    constexpr char kHex[] = "0123456789abcdef";
    std::string id;
    id.reserve(41u);
    id.append("sess-");
    for (size_t i = 0; i < bytes.size(); ++i) {
        if (i == 4u || i == 6u || i == 8u || i == 10u) {
            id.push_back('-');
        }
        id.push_back(kHex[(bytes[i] >> 4) & 0x0Fu]);
        id.push_back(kHex[bytes[i] & 0x0Fu]);
    }
    return id;
}

RequestSequencer::RequestSequencer(std::string trusted_session_id)
    : session_id_(std::move(trusted_session_id)) {}

std::optional<RequestSequencer> RequestSequencer::create_trusted(const RandomBytesFn& rng) {
    const auto sid = generate_broker_session_id(rng);
    if (!sid.has_value()) {
        return std::nullopt;
    }
    return RequestSequencer(*sid);
}

void RequestSequencer::record_bounded_request_id(
    std::deque<std::string>& order,
    std::unordered_set<std::string>& ids,
    const std::string& request_id) {
    if (order.size() >= kRequestIdHistoryCapacity) {
        const std::string oldest = std::move(order.front());
        order.pop_front();
        ids.erase(oldest);
    }
    order.push_back(request_id);
    ids.insert(request_id);
}

SequenceCheckResult RequestSequencer::validate_and_record(
    const IpcRequest& req,
    uint64_t connection_id,
    ChannelRole role) {
    SequenceCheckResult res;

    if (connection_id == 0) {
        res.error = {ProtocolErrorCode::UnauthorizedChannel, "Invalid connection identifier"};
        return res;
    }
    if (!is_valid_identifier(session_id_) || req.session_id != session_id_) {
        res.error = {ProtocolErrorCode::SessionMismatch, "Request session_id does not match broker-controlled session"};
        return res;
    }
    if (req.seq == 0 || req.seq > kMaxSafeJsInteger) {
        res.error = {ProtocolErrorCode::OutOfRangeInteger, "seq out of safe integer bounds"};
        return res;
    }

    if (role == ChannelRole::Control) {
        if (req.op == IpcOp::BeginJob || req.op == IpcOp::RunPhase || req.op == IpcOp::FinishJob) {
            res.error = {
                ProtocolErrorCode::UnauthorizedChannel,
                "Control connections cannot acquire execution ownership or execute job phases"};
            return res;
        }
        if (req.seq <= last_control_seq_) {
            res.error = {ProtocolErrorCode::StaleSequence, "Stale or replayed control channel sequence number"};
            return res;
        }
        if (ctrl_recent_ids_.find(req.request_id) != ctrl_recent_ids_.end()) {
            res.error = {ProtocolErrorCode::DuplicateRequestId, "Duplicate control channel request_id"};
            return res;
        }

        // Consume forward control sequence BEFORE evaluating state-dependent conditions.
        last_control_seq_ = req.seq;
        record_bounded_request_id(ctrl_recent_order_, ctrl_recent_ids_, req.request_id);

        if (req.op == IpcOp::CancelJob) {
            if (!active_job_id_.has_value() || *active_job_id_ != req.job_id) {
                res.error = {ProtocolErrorCode::StaleJob, "Job does not match active session job"};
                return res;
            }
            job_cancelled_ = true;
            if (req.seq > last_mutating_seq_) {
                last_mutating_seq_ = req.seq;
            }
        }
        res.ok = true;
        return res;
    }

    // Execution channel: independent non-evictable monotonic sequence watermark.
    if (req.seq <= last_execution_seq_) {
        res.error = {ProtocolErrorCode::StaleSequence, "Stale or replayed execution channel sequence number"};
        return res;
    }
    if (exec_recent_ids_.find(req.request_id) != exec_recent_ids_.end()) {
        res.error = {ProtocolErrorCode::DuplicateRequestId, "Duplicate execution channel request_id"};
        return res;
    }

    // Consume forward execution sequence BEFORE evaluating state-dependent operation conditions
    // so rejected requests can never become executable later via replay.
    last_execution_seq_ = req.seq;
    record_bounded_request_id(exec_recent_order_, exec_recent_ids_, req.request_id);

    if (req.op == IpcOp::GetStatus) {
        res.ok = true;
        return res;
    }

    if (req.op == IpcOp::BeginJob) {
        if (active_job_id_.has_value() || disconnect_requires_cleanup_) {
            res.error = {
                ProtocolErrorCode::JobAlreadyActive,
                "An active or uncleaned job already exists in this session"};
            return res;
        }
        last_mutating_seq_ = std::max(last_mutating_seq_, req.seq);
        res.ok = true;
        return res;
    }

    // run_phase, cancel_job, finish_job on Execution channel
    if (!active_job_id_.has_value() || *active_job_id_ != req.job_id) {
        res.error = {ProtocolErrorCode::StaleJob, "Job does not match active session job"};
        return res;
    }
    if (!execution_owner_connected_ ||
        !owner_connection_id_.has_value() ||
        *owner_connection_id_ != connection_id) {
        res.error = {
            ProtocolErrorCode::OwnershipLost,
            "Connection does not own the active job; new connections cannot resume prior job"};
        return res;
    }

    if (job_cancelled_ && (req.op == IpcOp::RunPhase || req.op == IpcOp::FinishJob)) {
        res.error = {
            ProtocolErrorCode::JobTerminating,
            "Job has already been cancelled; late execution/finish request rejected"};
        return res;
    }

    if (req.op == IpcOp::CancelJob) {
        job_cancelled_ = true;
    }

    last_mutating_seq_ = std::max(last_mutating_seq_, req.seq);
    res.ok = true;
    return res;
}

void RequestSequencer::bind_admitted_job(const std::string& broker_job_id, uint64_t owner_connection_id) {
    active_job_id_ = broker_job_id;
    owner_connection_id_ = owner_connection_id;
    execution_owner_connected_ = true;
    job_cancelled_ = false;
    disconnect_requires_cleanup_ = false;
}

DisconnectOutcome RequestSequencer::on_connection_closed(uint64_t connection_id, ChannelRole role) {
    if (role == ChannelRole::Execution &&
        owner_connection_id_.has_value() &&
        *owner_connection_id_ == connection_id) {
        execution_owner_connected_ = false;
        owner_connection_id_.reset();
        if (active_job_id_.has_value()) {
            disconnect_requires_cleanup_ = true;
        }
        return DisconnectOutcome::ExecutionOwnerDisconnected;
    }
    if (role == ChannelRole::Control) {
        return DisconnectOutcome::ControlConnectionDisconnected;
    }
    return DisconnectOutcome::NoActiveOwnership;
}

void RequestSequencer::clear_active_job() noexcept {
    active_job_id_.reset();
    owner_connection_id_.reset();
    execution_owner_connected_ = false;
    job_cancelled_ = false;
    disconnect_requires_cleanup_ = false;
}

}  // namespace oj::broker
