#pragma once

#include "cgroups.hpp"
#include "lifecycle.hpp"
#include "limits.hpp"
#include "process.hpp"
#include "release.hpp"
#include "state.hpp"
#include "workspace.hpp"

#include <poll.h>
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace oj::broker {

using ProcessLauncherFn = std::function<ProcessResult(const ProcessConfig&)>;

struct SandboxOptions {
    std::string profile_name = "azure-small";
    bool require_race_free_sync = true;
    uint32_t max_output_bytes = 2097152u;
    bool diagnostic_nsjail_logging = false;
};

struct NsjailArgsResult {
    bool ok = false;
    std::string error_code;
    std::string error_message;
    std::vector<std::string> argv;
    std::vector<std::string> envp;
};

struct SandboxPhaseOutcome {
    bool ok = false;
    bool fatal_infrastructure_failure = false;
    bool cancelled = false;
    std::string status;  // Protocol result status: Success, CompileError, CompilationTimeout, CompilationResourceLimitExceeded, TimeLimitExceeded, MemoryLimitExceeded, OutputLimitExceeded, RuntimeError, InternalError
    std::string error_code;
    std::string error_message;
    uint64_t duration_ms = 0;
    std::optional<uint64_t> memory_peak_bytes;
    uint64_t output_bytes = 0;
    bool output_truncated = false;
    bool timed_out = false;
    bool oom_killed = false;
    std::optional<int> exit_code;
    std::optional<std::string> signal_name;
    std::string stdout_bytes;
    std::string stderr_bytes;
};

/**
 * Constructs the exact broker-owned nsjail argv and environment from verified
 * PinnedRelease, JobWorkspaceRecord, CgroupManager phase path, NativeLanguageSpec,
 * and PhaseResourceLimits. Rejects any invalid/unverified paths or limits.
 */
NsjailArgsResult build_nsjail_args(
    const PinnedRelease& release,
    const WorkspaceConfig& ws_config,
    const JobWorkspaceRecord& workspace,
    const std::string& phase_cgroup_path,
    const NativeLanguageSpec& spec,
    const PhaseResourceLimits& limits,
    RunPhaseKind phase,
    bool include_broker_sync_fds = true,
    bool diagnostic_nsjail_logging = false);

class SandboxRunner {
public:
    SandboxRunner(
        const PinnedRelease& release,
        const WorkspaceConfig& ws_config,
        BrokerAdmissionCoordinator& coordinator,
        CgroupManager& cgroups,
        SandboxOptions options = SandboxOptions{},
        ProcessLauncherFn launcher = nullptr);

    AdmissionOutcome admit_job(
        const std::string& language,
        ExecutionLimitOverrides overrides,
        std::string_view source_bytes,
        JobWorkspaceRecord& out_workspace,
        bool& out_requires_compile,
        WorkspaceSetupFaultStage injected_ws_fault = WorkspaceSetupFaultStage::None);

    SandboxPhaseOutcome run_phase(
        const std::string& job_id,
        JobWorkspaceRecord& workspace,
        RunPhaseKind phase,
        std::optional<uint32_t> phase_index,
        std::string_view stdin_bytes,
        uint64_t max_output_bytes,
        int cancel_fd = -1,
        const std::function<bool()>& is_cancelled_cb = nullptr,
        const std::function<void(std::vector<pollfd>&)>& register_extra_poll_fds_cb = nullptr,
        const std::function<void(const std::vector<pollfd>&)>& service_extra_poll_fds_cb = nullptr);

    CleanupOutcome cleanup_job(
        const std::string& job_id,
        bool is_cancel,
        JobWorkspaceRecord& workspace,
        const PhaseCgroupHandle& active_handle = PhaseCgroupHandle{});

    const WorkspaceConfig& workspace_config() const noexcept { return ws_config_; }

private:
    const PinnedRelease& release_;
    WorkspaceConfig ws_config_;
    BrokerAdmissionCoordinator& coordinator_;
    CgroupManager& cgroups_;
    SandboxOptions options_;
    ProcessLauncherFn launcher_;
    bool phase_launched_ = false;
    std::string last_supervised_job_id_;
    ProcessSupervisionResult last_phase_supervision_{true, "no_phase_launched"};
};

}  // namespace oj::broker
