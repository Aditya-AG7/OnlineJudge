#ifndef ONLINEJUDGE_BROKER_PROTOCOL_HPP
#define ONLINEJUDGE_BROKER_PROTOCOL_HPP

#include "ipc.hpp"
#include "lifecycle.hpp"
#include "third_party/nlohmann/json.hpp"

#include <cstddef>
#include <cstdint>
#include <deque>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace oj::broker {

inline constexpr uint32_t kProtocolVersion = 1u;
inline constexpr uint64_t kMaxSafeJsInteger = 9007199254740991ULL;  // 2^53 - 1
// Root JSON object counts as depth 1; deepest allowed container depth is 4.
inline constexpr size_t kMaxJsonNestingDepth = 4u;
inline constexpr size_t kMaxJsonKeyBytes = 64u;
inline constexpr size_t kMaxJsonNodesPerFrame = 128u;
inline constexpr size_t kMaxSourceDecodedBytes = 262144u;           // 256 KiB
inline constexpr size_t kMaxStdinDecodedBytes = 2097152u;           // 2 MiB
inline constexpr size_t kMaxOutputDecodedBytes = 2097152u;          // 2 MiB
inline constexpr uint32_t kMaxDeadlineOverrideMs = 10000u;          // 10s Azure-small wire ceiling
inline constexpr uint64_t kMaxMemoryOverrideBytes = 301989888ULL;   // 288 MiB Azure-small wire ceiling
inline constexpr size_t kMaxIdentifierLength = 64u;
inline constexpr size_t kMaxJobIdLength = 40u;
inline constexpr size_t kMaxErrorCodeLength = 64u;
inline constexpr size_t kMaxErrorMessageLength = 512u;
inline constexpr size_t kMaxSignalNameLength = 16u;
inline constexpr size_t kRequestIdHistoryCapacity = 64u;

enum class IpcOp {
    GetStatus = 0,
    BeginJob,
    RunPhase,
    CancelJob,
    FinishJob,
};

const char* to_string(IpcOp op) noexcept;
std::optional<IpcOp> parse_ipc_op(std::string_view raw) noexcept;

enum class RunPhaseKind {
    Compile = 0,
    Execute,
};

const char* to_string(RunPhaseKind phase) noexcept;
std::optional<RunPhaseKind> parse_run_phase_kind(std::string_view raw) noexcept;

enum class ProtocolErrorCode {
    None = 0,
    InvalidJson,
    DuplicateJsonKey,
    ExcessiveNesting,
    TrailingData,
    NotJsonObject,
    UnsupportedProtocolVersion,
    UnsupportedOperation,
    UnknownField,
    MissingRequiredField,
    InvalidFieldType,
    InvalidUtf8,
    OutOfRangeInteger,
    InvalidIdentifier,
    InvalidBase64,
    OversizedPayloadField,
    EmptySourceCode,
    SessionMismatch,
    StaleSequence,
    DuplicateRequestId,
    UnauthorizedChannel,
    OwnershipLost,
    StaleJob,
    JobAlreadyActive,
    JobTerminating,
};

const char* to_string(ProtocolErrorCode code) noexcept;

bool is_allowed_error_code(std::string_view code) noexcept;
bool is_allowed_signal_name(std::string_view sig) noexcept;
bool is_allowed_result_status(std::string_view status) noexcept;

struct ProtocolError {
    ProtocolErrorCode code = ProtocolErrorCode::None;
    std::string message;
};

struct CallerLimits {
    std::optional<uint32_t> deadline_ms;
    std::optional<uint64_t> memory_bytes;
};

struct IpcRequest {
    uint32_t protocol_version = kProtocolVersion;
    IpcOp op = IpcOp::GetStatus;
    std::string request_id;
    std::string session_id;
    uint64_t seq = 0;

    // get_status optional
    std::optional<std::string> query_request_id;

    // run_phase / cancel_job / finish_job (NOT permitted on begin_job)
    std::string job_id;

    // begin_job
    std::string language;
    std::string source_base64;
    std::string decoded_source;  // Populated by parse_and_validate_request
    std::optional<CallerLimits> limits;

    // run_phase (limits NOT permitted on run_phase)
    RunPhaseKind phase = RunPhaseKind::Execute;
    std::optional<uint32_t> phase_index;
    std::string stdin_base64;
    std::vector<uint8_t> decoded_stdin;  // Populated by parse_and_validate_request
    std::optional<uint32_t> max_output_bytes;

    // cancel_job optional
    std::optional<std::string> reason;
};

struct IpcErrorPayload {
    std::string code;
    std::string message;
    std::optional<bool> retryable;
};

struct IpcPhaseError {
    std::string code;
    std::string message;
};

struct IpcResponse {
    uint32_t protocol_version = kProtocolVersion;
    IpcOp op = IpcOp::GetStatus;
    std::string request_id;
    std::string session_id;
    uint64_t seq = 0;
    bool ok = false;

    // Present when ok == false
    std::optional<IpcErrorPayload> error;

    // get_status (ok == true)
    BrokerState state = BrokerState::Idle;
    bool ready = false;
    bool cleanup_failed = false;
    std::optional<std::string> active_job_id;
    bool execution_owner_connected = false;
    uint32_t control_connections = 0;
    uint64_t last_mutating_seq = 0;
    std::optional<std::string> query_request_status;

    // begin_job / run_phase / cancel_job / finish_job (ok == true)
    std::string job_id;

    // begin_job (ok == true)
    bool requires_compile = false;

    // run_phase (ok == true)
    // Duration convention: non-negative safe integer milliseconds rounded up via ceil from monotonic clock
    // (0 only for zero elapsed time; >= 1 for non-zero sub-millisecond elapsed time).
    // Termination consistency: exit_code (0..255) and signal are mutually exclusive; both null only on InternalError;
    // Success requires exit_code == 0 and signal == null.
    RunPhaseKind phase = RunPhaseKind::Execute;
    std::optional<uint32_t> phase_index;
    std::string status;
    std::optional<int32_t> exit_code;
    std::optional<std::string> signal;
    std::string stdout_base64;
    std::string stderr_base64;
    std::vector<uint8_t> decoded_stdout;  // Populated by parse_and_validate_response
    std::vector<uint8_t> decoded_stderr;  // Populated by parse_and_validate_response
    uint32_t output_bytes = 0;
    bool output_truncated = false;
    bool timed_out = false;
    std::optional<bool> oom_killed;
    uint64_t duration_ms = 0;
    std::optional<uint64_t> memory_peak_bytes;
    std::optional<bool> artifact_verified;
    std::optional<IpcPhaseError> phase_error;

    // cancel_job (ok == true)
    bool cancelled = false;

    // finish_job (ok == true)
    bool cleaned_up = false;
};

// Strict JSON, UTF-8 and Base64 utilities
bool parse_strict_json_object(
    std::string_view payload,
    nlohmann::json& out,
    ProtocolError& err,
    size_t max_bytes = kMaxFramePayloadBytes);

bool is_valid_utf8(std::string_view sv) noexcept;
bool is_nonempty_trimmed_utf8(std::string_view sv) noexcept;

std::string base64_encode(const uint8_t* data, size_t len);
inline std::string base64_encode(const std::vector<uint8_t>& data) {
    return base64_encode(data.data(), data.size());
}
inline std::string base64_encode(std::string_view data) {
    return base64_encode(reinterpret_cast<const uint8_t*>(data.data()), data.size());
}

bool base64_decode_strict(
    std::string_view encoded,
    size_t max_decoded_bytes,
    std::vector<uint8_t>& out,
    ProtocolError* err = nullptr);

// Request / response strict parsing and serialization
bool parse_and_validate_request(
    std::string_view json_payload,
    IpcRequest& out,
    ProtocolError& err);

bool serialize_request(
    const IpcRequest& req,
    std::string& out_json,
    ProtocolError& err);

bool parse_and_validate_response(
    std::string_view json_payload,
    IpcResponse& out,
    ProtocolError& err,
    std::optional<uint32_t> requested_max_output_bytes = std::nullopt);

bool serialize_response(
    const IpcResponse& resp,
    std::string& out_json,
    ProtocolError& err);

enum class DisconnectOutcome {
    NoActiveOwnership = 0,
    ControlConnectionDisconnected,
    ExecutionOwnerDisconnected,
};

struct SequenceCheckResult {
    bool ok = false;
    ProtocolError error;
};

/**
 * Generates a broker-controlled session ID from CSPRNG bytes.
 */
std::optional<std::string> generate_broker_session_id(
    const RandomBytesFn& rng = system_getrandom_bytes);

/**
 * Pure, bounded broker-owned session and cross-channel request-sequencing state.
 * - Note (Phase 11.1.7C.1): create_trusted() / sessionId injection are TEST-ONLY
 *   mechanisms. Production handshake, broker-issued session distribution,
 *   SO_PEERCRED peer authentication, and channel binding are deferred to
 *   Phase 11.1.7C.4.
 * - Consumes forward channel sequence numbers before evaluating state-dependent
 *   operation conditions so rejected requests cannot become replayable later.
 * - Independent non-evictable monotonic sequence watermarks per channel role
 *   (execution vs. control) prevent cross-channel arrival skew from rejecting
 *   authorized control cancellation.
 */
class RequestSequencer {
public:
    explicit RequestSequencer(std::string trusted_session_id);

    static std::optional<RequestSequencer> create_trusted(
        const RandomBytesFn& rng = system_getrandom_bytes);

    SequenceCheckResult validate_and_record(
        const IpcRequest& req,
        uint64_t connection_id,
        ChannelRole role);

    void bind_admitted_job(const std::string& broker_job_id, uint64_t owner_connection_id);
    DisconnectOutcome on_connection_closed(uint64_t connection_id, ChannelRole role);
    void clear_active_job() noexcept;

    const std::string& session_id() const noexcept { return session_id_; }
    uint64_t last_execution_seq() const noexcept { return last_execution_seq_; }
    uint64_t last_control_seq() const noexcept { return last_control_seq_; }
    uint64_t last_mutating_seq() const noexcept { return last_mutating_seq_; }
    size_t recent_execution_history_size() const noexcept { return exec_recent_order_.size(); }
    size_t recent_control_history_size() const noexcept { return ctrl_recent_order_.size(); }
    const std::optional<std::string>& active_job_id() const noexcept { return active_job_id_; }
    bool execution_owner_connected() const noexcept { return execution_owner_connected_; }
    bool is_job_cancelled() const noexcept { return job_cancelled_; }
    bool disconnect_requires_cleanup() const noexcept { return disconnect_requires_cleanup_; }
    std::optional<uint64_t> owner_connection_id() const noexcept { return owner_connection_id_; }

private:
    static void record_bounded_request_id(
        std::deque<std::string>& order,
        std::unordered_set<std::string>& ids,
        const std::string& request_id);

    std::string session_id_;
    uint64_t last_execution_seq_ = 0;
    uint64_t last_control_seq_ = 0;
    uint64_t last_mutating_seq_ = 0;

    std::deque<std::string> exec_recent_order_;
    std::unordered_set<std::string> exec_recent_ids_;

    std::deque<std::string> ctrl_recent_order_;
    std::unordered_set<std::string> ctrl_recent_ids_;

    std::optional<std::string> active_job_id_;
    std::optional<uint64_t> owner_connection_id_;
    bool execution_owner_connected_ = false;
    bool job_cancelled_ = false;
    bool disconnect_requires_cleanup_ = false;
};

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_PROTOCOL_HPP
