#include "lifecycle.hpp"

#include <array>
#include <cerrno>
#include <sys/random.h>
#include <utility>

namespace oj::broker {

namespace {

bool is_lower_hex(char ch) noexcept {
    return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f');
}

std::optional<bool> expected_requires_compile(std::string_view language) noexcept {
    if (language == "c" || language == "cpp" || language == "java") {
        return true;
    }
    if (language == "python" || language == "javascript") {
        return false;
    }
    return std::nullopt;
}

}  // namespace

const char* to_string(BrokerState state) noexcept {
    switch (state) {
        case BrokerState::Idle: return "IDLE";
        case BrokerState::JobAdmitted: return "JOB_ADMITTED";
        case BrokerState::Compiling: return "COMPILING";
        case BrokerState::Compiled: return "COMPILED";
        case BrokerState::CompileFailed: return "COMPILE_FAILED";
        case BrokerState::Executing: return "EXECUTING";
        case BrokerState::PhaseDone: return "PHASE_DONE";
        case BrokerState::Finishing: return "FINISHING";
        case BrokerState::Cancelling: return "CANCELLING";
        case BrokerState::CleanupFailed: return "CLEANUP_FAILED";
        case BrokerState::ShuttingDown: return "SHUTTING_DOWN";
    }
    return "UNKNOWN";
}

std::optional<BrokerState> parse_broker_state(std::string_view raw) noexcept {
    if (raw == "IDLE") return BrokerState::Idle;
    if (raw == "JOB_ADMITTED") return BrokerState::JobAdmitted;
    if (raw == "COMPILING") return BrokerState::Compiling;
    if (raw == "COMPILED") return BrokerState::Compiled;
    if (raw == "COMPILE_FAILED") return BrokerState::CompileFailed;
    if (raw == "EXECUTING") return BrokerState::Executing;
    if (raw == "PHASE_DONE") return BrokerState::PhaseDone;
    if (raw == "FINISHING") return BrokerState::Finishing;
    if (raw == "CANCELLING") return BrokerState::Cancelling;
    if (raw == "CLEANUP_FAILED") return BrokerState::CleanupFailed;
    if (raw == "SHUTTING_DOWN") return BrokerState::ShuttingDown;
    return std::nullopt;
}

bool is_valid_broker_job_id(std::string_view job_id) noexcept {
    // Exact format: job-xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx (40 chars), y in [89ab]
    if (job_id.size() != 40u) {
        return false;
    }
    if (job_id.substr(0, 4) != "job-") {
        return false;
    }
    for (size_t i = 4; i < 40u; ++i) {
        if (i == 12u || i == 17u || i == 22u || i == 27u) {
            if (job_id[i] != '-') return false;
            continue;
        }
        if (!is_lower_hex(job_id[i])) {
            return false;
        }
    }
    if (job_id[18] != '4') {
        return false;
    }
    const char variant = job_id[23];
    if (variant != '8' && variant != '9' && variant != 'a' && variant != 'b') {
        return false;
    }
    return true;
}

bool system_getrandom_bytes(uint8_t* out, size_t len) noexcept {
    if (out == nullptr && len > 0) {
        return false;
    }
    size_t offset = 0;
    while (offset < len) {
        const ssize_t rc = ::getrandom(out + offset, len - offset, 0);
        if (rc < 0) {
            if (errno == EINTR) {
                continue;
            }
            return false;
        }
        if (rc == 0) {
            return false;
        }
        offset += static_cast<size_t>(rc);
    }
    return true;
}

std::optional<std::string> generate_broker_job_id(const RandomBytesFn& rng) {
    if (!rng) {
        return std::nullopt;
    }
    std::array<uint8_t, 16> bytes{};
    if (!rng(bytes.data(), bytes.size())) {
        return std::nullopt;
    }

    // Set UUIDv4 version (0100) and RFC 4122 variant (10xx) bits.
    bytes[6] = static_cast<uint8_t>((bytes[6] & 0x0Fu) | 0x40u);
    bytes[8] = static_cast<uint8_t>((bytes[8] & 0x3Fu) | 0x80u);

    constexpr char kHex[] = "0123456789abcdef";
    std::string id;
    id.reserve(40u);
    id.append("job-");
    for (size_t i = 0; i < bytes.size(); ++i) {
        if (i == 4u || i == 6u || i == 8u || i == 10u) {
            id.push_back('-');
        }
        id.push_back(kHex[(bytes[i] >> 4) & 0x0Fu]);
        id.push_back(kHex[bytes[i] & 0x0Fu]);
    }
    return id;
}

LifecycleMachine::LifecycleMachine(LifecycleCallbacks callbacks) noexcept
    : callbacks_(std::move(callbacks)) {
    if (!callbacks_.random_bytes) {
        callbacks_.random_bytes = system_getrandom_bytes;
    }
}

bool LifecycleMachine::is_clean_shutdown_complete() const noexcept {
    return shutdown_requested_ &&
           state_ == BrokerState::ShuttingDown &&
           !cleanup_failed_latched_ &&
           !fatal_infrastructure_failure_latched_ &&
           !active_job_.has_value();
}

void LifecycleMachine::latch_fatal_infrastructure_failure(
    const std::string& code,
    const std::string& reason) {
    fatal_infrastructure_failure_latched_ = true;
    fatal_infrastructure_failure_code_ = code.empty() ? "INTERNAL_ERROR" : code;
    fatal_infrastructure_failure_reason_ =
        reason.empty() ? "Fatal broker infrastructure failure latched" : reason;
    if (active_job_.has_value()) {
        active_job_->infrastructure_failure = true;
        active_job_->failure_code = fatal_infrastructure_failure_code_;
    }
}

TransitionResult LifecycleMachine::fail(
    const std::string& code,
    const std::string& message) const {
    TransitionResult r;
    r.ok = false;
    r.state = state_;
    r.error_code = code;
    r.error_message = message;
    r.infrastructure_failure =
        fatal_infrastructure_failure_latched_ ||
        (active_job_.has_value() && active_job_->infrastructure_failure);
    return r;
}

bool LifecycleMachine::matches_active_job(const std::string& job_id) const noexcept {
    return active_job_.has_value() && active_job_->job_id == job_id;
}

TransitionResult LifecycleMachine::begin_job(
    const std::string& language,
    bool requires_compile,
    ExecutionLimitOverrides execution_limits) {
    if (cleanup_failed_latched_) {
        return fail("ERR_CLEANUP_FAILED", "Broker cleanup failure is latched; refusing new job");
    }
    if (fatal_infrastructure_failure_latched_) {
        return fail(
            fatal_infrastructure_failure_code_.empty() ? "INTERNAL_ERROR" : fatal_infrastructure_failure_code_,
            "Fatal infrastructure failure is latched; refusing new job");
    }
    if (state_ == BrokerState::CleanupFailed) {
        return fail("ERR_CLEANUP_FAILED", "Broker cleanup failure is latched; refusing new job");
    }
    if (shutdown_requested_ || state_ == BrokerState::ShuttingDown) {
        return fail("ERR_SHUTTING_DOWN", "Broker is shutting down; refusing new job");
    }
    if (state_ != BrokerState::Idle || active_job_.has_value()) {
        return fail("ERR_JOB_ALREADY_ACTIVE", "An active job is already in progress");
    }
    const auto expected_compile = expected_requires_compile(language);
    if (!expected_compile.has_value()) {
        return fail("ERR_UNSUPPORTED_LANGUAGE", "Unsupported language");
    }
    if (*expected_compile != requires_compile) {
        return fail(
            "ERR_LANGUAGE_COMPILE_MISMATCH",
            "requires_compile flag does not match language specification");
    }
    if (execution_limits.deadline_ms.has_value() &&
        (*execution_limits.deadline_ms == 0 || *execution_limits.deadline_ms > 10000u)) {
        return fail("ERR_OUT_OF_RANGE_INTEGER", "Execution deadline_ms override out of range");
    }
    if (execution_limits.memory_bytes.has_value() &&
        (*execution_limits.memory_bytes == 0 || *execution_limits.memory_bytes > 301989888ULL)) {
        return fail("ERR_OUT_OF_RANGE_INTEGER", "Execution memory_bytes override out of range");
    }

    const auto generated_id = generate_broker_job_id(callbacks_.random_bytes);
    if (!generated_id.has_value() || !is_valid_broker_job_id(*generated_id)) {
        return fail(
            "ERR_RANDOMNESS_FAILURE",
            "Cryptographically secure job identity generation failed; refusing admission");
    }

    ActiveJobSnapshot job;
    job.job_id = *generated_id;
    job.language = language;
    job.requires_compile = requires_compile;
    job.execution_limits = execution_limits;
    active_job_ = std::move(job);
    state_ = BrokerState::JobAdmitted;

    TransitionResult r;
    r.ok = true;
    r.state = state_;
    r.job_id = active_job_->job_id;
    return r;
}

TransitionResult LifecycleMachine::begin_compile(const std::string& job_id) {
    if (cleanup_failed_latched_ || state_ == BrokerState::CleanupFailed) {
        return fail("ERR_CLEANUP_FAILED", "Broker cleanup failure is latched");
    }
    if (fatal_infrastructure_failure_latched_) {
        return fail(
            fatal_infrastructure_failure_code_.empty() ? "INTERNAL_ERROR" : fatal_infrastructure_failure_code_,
            "Fatal infrastructure failure is latched");
    }
    if (shutdown_requested_ || state_ == BrokerState::ShuttingDown) {
        return fail("ERR_SHUTTING_DOWN", "Broker is shutting down");
    }
    if (!is_valid_broker_job_id(job_id) || !matches_active_job(job_id)) {
        return fail("ERR_STALE_OR_UNKNOWN_JOB", "No matching active job for compile phase");
    }
    if (!active_job_->requires_compile) {
        return fail("ERR_INTERPRETED_CANNOT_COMPILE", "Interpreted languages cannot compile");
    }
    if (active_job_->compile_started || state_ != BrokerState::JobAdmitted) {
        return fail("ERR_INVALID_TRANSITION", "Compile phase already started or invalid current state");
    }

    active_job_->compile_started = true;
    state_ = BrokerState::Compiling;
    if (callbacks_.on_start_compile) {
        callbacks_.on_start_compile(active_job_->job_id, active_job_->language);
    }

    TransitionResult r;
    r.ok = true;
    r.state = state_;
    r.job_id = active_job_->job_id;
    return r;
}

TransitionResult LifecycleMachine::complete_compile(
    const std::string& job_id,
    bool compile_ok,
    bool artifact_verified,
    bool infrastructure_error) {
    if (!is_valid_broker_job_id(job_id) || !matches_active_job(job_id)) {
        return fail("ERR_STALE_OR_UNKNOWN_JOB", "No matching active job for compile completion");
    }
    if (state_ == BrokerState::Cancelling ||
        state_ == BrokerState::CleanupFailed ||
        state_ == BrokerState::ShuttingDown ||
        active_job_->cancel_requested) {
        return fail("ERR_JOB_CANCELLED", "Late compile completion cannot resurrect a cancelled job");
    }
    if (state_ != BrokerState::Compiling) {
        return fail("ERR_INVALID_TRANSITION", "Job is not currently in COMPILING state");
    }

    TransitionResult r;
    r.ok = true;
    r.job_id = active_job_->job_id;

    if (infrastructure_error) {
        active_job_->compile_succeeded = false;
        active_job_->artifact_verified = false;
        latch_fatal_infrastructure_failure(
            "INTERNAL_ERROR",
            "Infrastructure failure during compilation phase");
        state_ = BrokerState::CompileFailed;
        r.state = state_;
        r.infrastructure_failure = true;
        r.error_code = fatal_infrastructure_failure_code_;
        r.error_message = fatal_infrastructure_failure_reason_;
        return r;
    }

    if (compile_ok && !artifact_verified) {
        // Compilation succeeded, but expected build-artifact verification failed -> fatal infrastructure failure.
        active_job_->compile_succeeded = false;
        active_job_->artifact_verified = false;
        latch_fatal_infrastructure_failure(
            "ERR_ARTIFACT_VERIFICATION_FAILED",
            "Compilation exited cleanly but expected build artifact verification failed");
        state_ = BrokerState::CompileFailed;
        r.state = state_;
        r.infrastructure_failure = true;
        r.error_code = fatal_infrastructure_failure_code_;
        r.error_message = fatal_infrastructure_failure_reason_;
        return r;
    }

    if (compile_ok && artifact_verified) {
        active_job_->compile_succeeded = true;
        active_job_->artifact_verified = true;
        state_ = BrokerState::Compiled;
    } else {
        active_job_->compile_succeeded = false;
        active_job_->artifact_verified = false;
        state_ = BrokerState::CompileFailed;
    }

    r.state = state_;
    return r;
}

TransitionResult LifecycleMachine::begin_execute(
    const std::string& job_id,
    uint32_t phase_index) {
    if (cleanup_failed_latched_ || state_ == BrokerState::CleanupFailed) {
        return fail("ERR_CLEANUP_FAILED", "Broker cleanup failure is latched");
    }
    if (shutdown_requested_ || state_ == BrokerState::ShuttingDown) {
        return fail("ERR_SHUTTING_DOWN", "Broker is shutting down");
    }
    if (!is_valid_broker_job_id(job_id) || !matches_active_job(job_id)) {
        return fail("ERR_STALE_OR_UNKNOWN_JOB", "No matching active job for execute phase");
    }
    if (state_ == BrokerState::Executing || state_ == BrokerState::Compiling) {
        return fail("ERR_PHASE_IN_PROGRESS", "Another execution or compile phase is currently active");
    }
    if (state_ == BrokerState::CompileFailed) {
        if (active_job_->infrastructure_failure) {
            return fail(
                active_job_->failure_code.empty() ? "ERR_ARTIFACT_VERIFICATION_FAILED" : active_job_->failure_code,
                "Cannot execute after compilation infrastructure failure");
        }
        return fail("ERR_COMPILE_FAILED", "Cannot execute after compilation failure");
    }
    if (state_ == BrokerState::Finishing || state_ == BrokerState::Cancelling || active_job_->cancel_requested) {
        return fail("ERR_JOB_TERMINATING", "Cannot execute while job is finishing or cancelling");
    }

    if (active_job_->requires_compile) {
        if (!(active_job_->compile_succeeded && active_job_->artifact_verified)) {
            return fail(
                "ERR_COMPILE_REQUIRED",
                "Compiled language cannot execute before successful compilation and artifact verification");
        }
        if (state_ != BrokerState::Compiled && state_ != BrokerState::PhaseDone) {
            return fail("ERR_INVALID_TRANSITION", "Invalid state for compiled execution phase");
        }
    } else {
        if (state_ != BrokerState::JobAdmitted && state_ != BrokerState::PhaseDone) {
            return fail("ERR_INVALID_TRANSITION", "Invalid state for interpreted execution phase");
        }
    }

    if (phase_index > kMaxExecutionPhaseIndex) {
        return fail("ERR_PHASE_INDEX_OUT_OF_RANGE", "Execution phase index exceeds maximum (99)");
    }
    if (phase_index != active_job_->next_exec_index) {
        return fail(
            "ERR_NON_SEQUENTIAL_PHASE_INDEX",
            "Execution phase index must be sequential starting at 0");
    }

    active_job_->current_exec_index = phase_index;
    state_ = BrokerState::Executing;
    if (callbacks_.on_start_execute) {
        callbacks_.on_start_execute(active_job_->job_id, phase_index);
    }

    TransitionResult r;
    r.ok = true;
    r.state = state_;
    r.job_id = active_job_->job_id;
    return r;
}

TransitionResult LifecycleMachine::complete_execute(
    const std::string& job_id,
    uint32_t phase_index) {
    if (!is_valid_broker_job_id(job_id) || !matches_active_job(job_id)) {
        return fail("ERR_STALE_OR_UNKNOWN_JOB", "No matching active job for execution completion");
    }
    if (state_ == BrokerState::Cancelling ||
        state_ == BrokerState::CleanupFailed ||
        state_ == BrokerState::ShuttingDown ||
        active_job_->cancel_requested) {
        return fail("ERR_JOB_CANCELLED", "Late execution completion cannot resurrect a cancelled job");
    }
    if (state_ != BrokerState::Executing) {
        return fail("ERR_INVALID_TRANSITION", "Job is not currently in EXECUTING state");
    }
    if (!active_job_->current_exec_index.has_value() ||
        *active_job_->current_exec_index != phase_index) {
        return fail("ERR_PHASE_INDEX_MISMATCH", "Completed phase index does not match active execution");
    }

    active_job_->current_exec_index.reset();
    active_job_->next_exec_index += 1;
    state_ = BrokerState::PhaseDone;

    TransitionResult r;
    r.ok = true;
    r.state = state_;
    r.job_id = active_job_->job_id;
    return r;
}

TransitionResult LifecycleMachine::begin_finish(const std::string& job_id) {
    if (cleanup_failed_latched_ || state_ == BrokerState::CleanupFailed) {
        return fail("ERR_CLEANUP_FAILED", "Broker cleanup failure is latched");
    }
    if (shutdown_requested_ || state_ == BrokerState::ShuttingDown) {
        return fail("ERR_SHUTTING_DOWN", "Broker is shutting down");
    }
    if (!is_valid_broker_job_id(job_id) || !matches_active_job(job_id)) {
        return fail("ERR_STALE_OR_UNKNOWN_JOB", "No matching active job to finish");
    }
    if (state_ != BrokerState::JobAdmitted &&
        state_ != BrokerState::Compiled &&
        state_ != BrokerState::CompileFailed &&
        state_ != BrokerState::PhaseDone) {
        return fail("ERR_INVALID_TRANSITION", "Cannot begin finish from current lifecycle state");
    }

    state_ = BrokerState::Finishing;
    bool started_cleanup = false;
    if (!active_job_->cleanup_started) {
        active_job_->cleanup_started = true;
        started_cleanup = true;
        if (callbacks_.on_start_cleanup) {
            callbacks_.on_start_cleanup(active_job_->job_id, false);
        }
    }

    TransitionResult r;
    r.ok = true;
    r.state = state_;
    r.job_id = active_job_->job_id;
    r.cleanup_started = started_cleanup;
    r.infrastructure_failure = active_job_->infrastructure_failure;
    return r;
}

TransitionResult LifecycleMachine::request_cancel(const std::string& job_id) {
    if (cleanup_failed_latched_ || state_ == BrokerState::CleanupFailed) {
        return fail("ERR_CLEANUP_FAILED", "Broker cleanup failure is latched");
    }
    if (state_ == BrokerState::ShuttingDown) {
        return fail("ERR_SHUTTING_DOWN", "Broker is already shut down");
    }
    if (!is_valid_broker_job_id(job_id) || !matches_active_job(job_id)) {
        return fail("ERR_STALE_OR_UNKNOWN_JOB", "No matching active job to cancel");
    }

    // Repeated cancellation (or cancel while already finishing/cancelling) must NOT start duplicate cleanup.
    if (state_ == BrokerState::Cancelling || state_ == BrokerState::Finishing) {
        active_job_->cancel_requested = true;
        TransitionResult r;
        r.ok = true;
        r.state = state_;
        r.job_id = active_job_->job_id;
        r.duplicate_ignored = true;
        r.cleanup_started = false;
        r.infrastructure_failure = active_job_->infrastructure_failure;
        return r;
    }

    const bool had_active_phase =
        (state_ == BrokerState::Compiling || state_ == BrokerState::Executing);
    active_job_->cancel_requested = true;
    active_job_->current_exec_index.reset();
    state_ = BrokerState::Cancelling;

    if (had_active_phase && callbacks_.on_cancel_active_phase) {
        callbacks_.on_cancel_active_phase(active_job_->job_id);
    }

    bool started_cleanup = false;
    if (!active_job_->cleanup_started) {
        active_job_->cleanup_started = true;
        started_cleanup = true;
        if (callbacks_.on_start_cleanup) {
            callbacks_.on_start_cleanup(active_job_->job_id, true);
        }
    }

    TransitionResult r;
    r.ok = true;
    r.state = state_;
    r.job_id = active_job_->job_id;
    r.cleanup_started = started_cleanup;
    r.infrastructure_failure = active_job_->infrastructure_failure;
    return r;
}

TransitionResult LifecycleMachine::confirm_cleanup(
    const std::string& job_id,
    bool success,
    const std::string& reason) {
    if (cleanup_failed_latched_ || state_ == BrokerState::CleanupFailed) {
        return fail(
            "ERR_CLEANUP_FAILED",
            "Cleanup failure is permanently latched and cannot be cleared by runtime confirmation");
    }
    if (!is_valid_broker_job_id(job_id) || !matches_active_job(job_id)) {
        return fail("ERR_STALE_OR_UNKNOWN_JOB", "No matching active job for cleanup confirmation");
    }
    if (state_ != BrokerState::Finishing && state_ != BrokerState::Cancelling) {
        return fail(
            "ERR_INVALID_TRANSITION",
            "Cleanup confirmation is only valid from FINISHING or CANCELLING");
    }

    const bool had_infra_failure =
        fatal_infrastructure_failure_latched_ || active_job_->infrastructure_failure;
    const std::string infra_code =
        !fatal_infrastructure_failure_code_.empty()
            ? fatal_infrastructure_failure_code_
            : active_job_->failure_code;

    if (success) {
        active_job_.reset();
        if (had_infra_failure) {
            // Physical cleanup succeeded, but a fatal infrastructure failure remains latched.
            fatal_infrastructure_failure_latched_ = true;
            state_ = BrokerState::CleanupFailed;
        } else {
            state_ = shutdown_requested_ ? BrokerState::ShuttingDown : BrokerState::Idle;
        }
    } else {
        cleanup_failed_latched_ = true;
        cleanup_failure_reason_ = reason.empty() ? "Sandbox cleanup confirmation failed" : reason;
        state_ = BrokerState::CleanupFailed;
    }

    TransitionResult r;
    r.ok = true;
    r.state = state_;
    r.job_id = job_id;
    r.infrastructure_failure = had_infra_failure;
    r.error_code = infra_code;
    return r;
}

TransitionResult LifecycleMachine::begin_shutdown() {
    shutdown_requested_ = true;

    if (cleanup_failed_latched_) {
        // Cleanup failure remains latched throughout shutdown; never report clean shutdown.
        state_ = BrokerState::CleanupFailed;
        return fail(
            "ERR_CLEANUP_FAILED",
            cleanup_failure_reason_.empty()
                ? "Cleanup failure latched; clean shutdown refused"
                : cleanup_failure_reason_);
    }

    if (fatal_infrastructure_failure_latched_ && !active_job_.has_value()) {
        state_ = BrokerState::CleanupFailed;
        return fail(
            fatal_infrastructure_failure_code_.empty() ? "INTERNAL_ERROR" : fatal_infrastructure_failure_code_,
            fatal_infrastructure_failure_reason_.empty()
                ? "Fatal infrastructure failure latched; clean shutdown refused"
                : fatal_infrastructure_failure_reason_);
    }

    if (state_ == BrokerState::CleanupFailed) {
        return fail(
            "ERR_CLEANUP_FAILED",
            cleanup_failure_reason_.empty()
                ? "Cleanup failure latched; clean shutdown refused"
                : cleanup_failure_reason_);
    }

    if (state_ == BrokerState::ShuttingDown) {
        TransitionResult r;
        r.ok = true;
        r.state = state_;
        r.duplicate_ignored = true;
        return r;
    }

    if (state_ == BrokerState::Idle && !active_job_.has_value()) {
        state_ = BrokerState::ShuttingDown;
        TransitionResult r;
        r.ok = true;
        r.state = state_;
        return r;
    }

    // Active job exists: drive cancellation + cleanup without bypassing confirm_cleanup().
    if (state_ == BrokerState::Cancelling || state_ == BrokerState::Finishing) {
        active_job_->cancel_requested = true;
        TransitionResult r;
        r.ok = true;
        r.state = state_;
        r.job_id = active_job_->job_id;
        r.duplicate_ignored = true;
        r.cleanup_started = false;
        return r;
    }

    return request_cancel(active_job_->job_id);
}

}  // namespace oj::broker
