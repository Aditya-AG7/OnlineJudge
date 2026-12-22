#ifndef ONLINEJUDGE_BROKER_LIFECYCLE_HPP
#define ONLINEJUDGE_BROKER_LIFECYCLE_HPP

#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <string_view>

namespace oj::broker {

inline constexpr uint32_t kMaxExecutionPhaseIndex = 99u;

enum class BrokerState {
    Idle = 0,
    JobAdmitted,
    Compiling,
    Compiled,
    CompileFailed,
    Executing,
    PhaseDone,
    Finishing,
    Cancelling,
    CleanupFailed,
    ShuttingDown,
};

const char* to_string(BrokerState state) noexcept;
std::optional<BrokerState> parse_broker_state(std::string_view raw) noexcept;

/**
 * Validates canonical broker-owned UUIDv4 job identity format:
 * ^job-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$
 */
bool is_valid_broker_job_id(std::string_view job_id) noexcept;

using RandomBytesFn = std::function<bool(uint8_t* out, size_t len)>;

bool system_getrandom_bytes(uint8_t* out, size_t len) noexcept;

std::optional<std::string> generate_broker_job_id(
    const RandomBytesFn& rng = system_getrandom_bytes);

struct ExecutionLimitOverrides {
    std::optional<uint32_t> deadline_ms;
    std::optional<uint64_t> memory_bytes;
};

struct LifecycleCallbacks {
    std::function<void(const std::string& job_id, const std::string& language)> on_start_compile;
    std::function<void(const std::string& job_id, uint32_t phase_index)> on_start_execute;
    std::function<void(const std::string& job_id)> on_cancel_active_phase;
    std::function<void(const std::string& job_id, bool from_cancel)> on_start_cleanup;
    RandomBytesFn random_bytes;
};

struct TransitionResult {
    bool ok = false;
    BrokerState state = BrokerState::Idle;
    std::string job_id;
    std::string error_code;
    std::string error_message;
    bool duplicate_ignored = false;
    bool cleanup_started = false;
    bool infrastructure_failure = false;
};

struct ActiveJobSnapshot {
    std::string job_id;
    std::string language;
    bool requires_compile = false;
    ExecutionLimitOverrides execution_limits;
    bool compile_started = false;
    bool compile_succeeded = false;
    bool artifact_verified = false;
    bool infrastructure_failure = false;
    std::string failure_code;
    uint32_t next_exec_index = 0;
    std::optional<uint32_t> current_exec_index;
    bool cleanup_started = false;
    bool cancel_requested = false;
};

/**
 * Pure, side-effect-free broker job lifecycle state machine.
 * Enforces:
 * - Broker-owned UUIDv4 job identity generation (fail-closed on RNG failure)
 * - Single active job and immutable job execution overrides
 * - Single compile phase and mandatory build-artifact verification (infrastructure failure on mismatch)
 * - Sequential execution phases (0..99), one phase at a time
 * - Explicit cleanup confirmation before IDLE or clean shutdown completion
 * - Latched cleanup failure preserved across shutdown
 * - Late phase completion cannot resurrect a cancelled job
 */
class LifecycleMachine {
public:
    explicit LifecycleMachine(LifecycleCallbacks callbacks = {}) noexcept;

    BrokerState state() const noexcept { return state_; }
    bool is_cleanup_failed() const noexcept { return cleanup_failed_latched_; }
    bool is_fatal_infrastructure_failure() const noexcept { return fatal_infrastructure_failure_latched_; }
    const std::string& fatal_infrastructure_failure_code() const noexcept {
        return fatal_infrastructure_failure_code_;
    }
    const std::string& fatal_infrastructure_failure_reason() const noexcept {
        return fatal_infrastructure_failure_reason_;
    }
    bool is_shutdown_requested() const noexcept { return shutdown_requested_; }
    bool is_clean_shutdown_complete() const noexcept;
    const std::string& cleanup_failure_reason() const noexcept { return cleanup_failure_reason_; }
    const std::optional<ActiveJobSnapshot>& active_job() const noexcept { return active_job_; }

    void latch_fatal_infrastructure_failure(
        const std::string& code,
        const std::string& reason);

    TransitionResult begin_job(
        const std::string& language,
        bool requires_compile,
        ExecutionLimitOverrides execution_limits = {});

    TransitionResult begin_compile(const std::string& job_id);
    TransitionResult complete_compile(
        const std::string& job_id,
        bool compile_ok,
        bool artifact_verified,
        bool infrastructure_error = false);

    TransitionResult begin_execute(const std::string& job_id, uint32_t phase_index);
    TransitionResult complete_execute(const std::string& job_id, uint32_t phase_index);

    TransitionResult begin_finish(const std::string& job_id);
    TransitionResult request_cancel(const std::string& job_id);
    TransitionResult confirm_cleanup(
        const std::string& job_id,
        bool success,
        const std::string& reason = "");

    TransitionResult begin_shutdown();

private:
    TransitionResult fail(const std::string& code, const std::string& message) const;
    bool matches_active_job(const std::string& job_id) const noexcept;

    LifecycleCallbacks callbacks_;
    BrokerState state_ = BrokerState::Idle;
    bool cleanup_failed_latched_ = false;
    bool fatal_infrastructure_failure_latched_ = false;
    bool shutdown_requested_ = false;
    std::string cleanup_failure_reason_;
    std::string fatal_infrastructure_failure_code_;
    std::string fatal_infrastructure_failure_reason_;
    std::optional<ActiveJobSnapshot> active_job_;
};

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_LIFECYCLE_HPP
