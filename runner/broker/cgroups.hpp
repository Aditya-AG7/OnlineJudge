#ifndef ONLINEJUDGE_BROKER_CGROUPS_HPP
#define ONLINEJUDGE_BROKER_CGROUPS_HPP

#include "filesystem.hpp"
#include "limits.hpp"
#include "protocol.hpp"
#include "unique_fd.hpp"

#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <sys/types.h>
#include <vector>

namespace oj::broker {

inline constexpr const char* kProductionCgroupRoot = "/sys/fs/cgroup";
inline constexpr const char* kProductionSlicePath = "onlinejudge.slice";
inline constexpr const char* kProductionRunnerServiceScope = "onlinejudge-runner.service";
inline constexpr const char* kProductionBrokerServiceScope = "onlinejudge-broker.service";
inline constexpr const char* kDefaultDaemonSubdir = "oj-daemon";
inline constexpr const char* kDefaultJobsSubdir = "oj-jobs";

struct CgroupOps {
    std::function<bool(const std::string& path, bool& exists_out, bool& is_dir_out, uint64_t& dev_out, uint64_t& ino_out, std::string& err)> stat_dir;
    std::function<bool(const std::string& path, std::string& err)> mkdir_p_single;
    std::function<bool(const std::string& path, std::string& err)> rmdir_dir;
    std::function<bool(const std::string& dir_path, std::vector<std::string>& names_out, std::string& err)> list_subdirs;
    std::function<bool(const std::string& file_path, std::string& content_out, int& err_no, std::string& err)> read_file;
    std::function<bool(const std::string& file_path, const std::string& content, std::string& err)> write_file;
    std::function<bool(std::string& rel_cgroup_out, std::string& err)> read_self_cgroup;
    std::function<bool(const std::string& mount_root, std::string& err)> verify_cgroup2_fs;
};

struct DelegatedCgroupConfig {
    std::string cgroup_root = kProductionCgroupRoot;
    std::string profile_name = "azure-small";
    std::string slice_rel = kProductionSlicePath;                 // onlinejudge.slice
    std::string runner_scope_name = kProductionRunnerServiceScope;
    std::string broker_scope_name = kProductionBrokerServiceScope;
    std::string daemon_subdir = kDefaultDaemonSubdir;
    std::string jobs_subdir = kDefaultJobsSubdir;
    bool diagnostic_mode = false;
    bool allow_startup_without_runner_scope = true;
    uid_t expected_broker_uid = 0;
    bool use_current_euid = true;
    AncestorWritablePolicy ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
    uint32_t kill_poll_timeout_ms = 2000u;
    uint32_t kill_poll_interval_ms = 1u;
    uint32_t post_exit_empty_timeout_ms = 250u;

    uid_t effective_broker_uid() const noexcept;
};

/**
 * Validates and applies an explicit diagnostic cgroup hierarchy configuration.
 * Enforces dedicated oj_compat_* slice/service naming and rejects production,
 * system, or arbitrary cgroup paths.
 */
bool configure_diagnostic_cgroup_hierarchy(
    DelegatedCgroupConfig& config,
    std::string_view slice_name,
    std::string_view broker_service_name,
    std::string_view runner_service_name,
    std::string& err_out);

/**
 * Real Linux cgroup v2 operations using openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS |
 * RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV), STATX_MNT_ID bind-mount checks, fstatfs(CGROUP2_SUPER_MAGIC),
 * and boundary-aware delegated ownership validation (0 above boundary, 0|broker_uid at boundary,
 * broker_uid inside delegated subtree). Separates read-only ancestor inspection from
 * delegated subtree mutation and preserves actual errno values.
 */
CgroupOps default_cgroup_ops();
CgroupOps default_cgroup_ops(const DelegatedCgroupConfig& config);

struct MemoryEventsSnapshot {
    uint64_t low = 0;
    uint64_t high = 0;
    uint64_t max = 0;
    uint64_t oom = 0;
    uint64_t oom_kill = 0;
    uint64_t oom_group_kill = 0;
    bool has_oom_group_kill = false;
};

struct MemoryEventsDelta {
    uint64_t low = 0;
    uint64_t high = 0;
    uint64_t max = 0;
    uint64_t oom = 0;
    uint64_t oom_kill = 0;
    uint64_t oom_group_kill = 0;
    bool has_oom_group_kill = false;
};

bool compute_memory_events_delta(
    const MemoryEventsSnapshot& pre,
    const MemoryEventsSnapshot& post,
    MemoryEventsDelta& out_delta,
    std::string& err);

struct CgroupBaselineSnapshot {
    std::optional<MemoryEventsSnapshot> slice_local;
    std::optional<MemoryEventsSnapshot> runner_service_local;
    std::optional<MemoryEventsSnapshot> broker_service_local;
    std::optional<MemoryEventsSnapshot> daemon_local;
    std::optional<MemoryEventsSnapshot> jobs_local;
    std::optional<MemoryEventsSnapshot> phase_local;
    std::optional<MemoryEventsSnapshot> phase_hier;
    std::optional<MemoryEventsSnapshot> leaf_local;
    std::optional<MemoryEventsSnapshot> leaf_hier;

    uint64_t slice_dev = 0;
    uint64_t slice_ino = 0;
    uint64_t runner_dev = 0;
    uint64_t runner_ino = 0;
    uint64_t broker_dev = 0;
    uint64_t broker_ino = 0;
    uint64_t daemon_dev = 0;
    uint64_t daemon_ino = 0;
    uint64_t jobs_dev = 0;
    uint64_t jobs_ino = 0;
};

/**
 * Post-run telemetry snapshot captured from nsjail 3.4's <phase_dir>/NSJAIL.<pid>
 * leaf BEFORE nsjail's finishFromParent() removes NSJAIL.<pid> upon child wait4().
 * Phase C.3 must capture this before finishFromParent completes and pass it to
 * evaluate_phase_telemetry().
 */
struct LeafTelemetrySnapshot {
    uint64_t generation = 0;
    std::string leaf_name;
    std::string leaf_path;
    uint64_t leaf_dev = 0;
    uint64_t leaf_ino = 0;
    MemoryEventsSnapshot leaf_local;
    MemoryEventsSnapshot leaf_hier;
    std::optional<uint64_t> memory_peak_bytes;
    std::optional<uint64_t> memory_current_bytes;
    bool after_execution_exit = false;
    bool captured = false;
};

enum class OomAttributionKind {
    None = 0,
    SandboxLocalOom,          // Confirmed NSJAIL.<pid> leaf-local exhaustion (oom > 0); clean ancestors
    PhaseParentOom,           // Infrastructure: job-<uuid>-* phase parent local OOM
    AggregateJobsOom,         // Infrastructure: oj-jobs local OOM
    DaemonOrServiceOom,       // Infrastructure: oj-daemon or onlinejudge-broker.service local OOM
    RunnerServiceOom,         // Infrastructure: onlinejudge-runner.service local OOM
    SliceOom,                 // Infrastructure: onlinejudge.slice local OOM
    HierarchicalVictimOom,    // Infrastructure: victim counter (e.g. oom_kill without local oom > 0)
    AmbiguousOrInvalid,       // Infrastructure: missing/malformed telemetry, regression, identity mismatch, or inconsistent local/hier deltas
};

struct PhaseVerdictAttribution {
    bool telemetry_valid = false;
    OomAttributionKind oom_kind = OomAttributionKind::None;
    bool fatal_infrastructure_failure = false;
    std::string status;       // e.g. "MemoryLimitExceeded", "CompilationResourceLimitExceeded", or "InternalError"
    std::string error_code;
    std::string detail;
    std::optional<uint64_t> memory_peak_bytes;
    std::optional<uint64_t> memory_current_bytes;
};

struct CgroupResult {
    bool ok = false;
    std::string error_code;
    std::string error_message;
};

struct ProcessSupervisionResult {
    bool terminated_and_reaped = false;
    std::string detail;
};

/**
 * Opaque broker-issued handle representing one active or partially initialized
 * phase cgroup under oj-jobs/<phase-name>. Authoritative ownership is verified
 * against CgroupManager's internal active_phase_ state by generation, job_id,
 * phase, and kernel (dev, ino) identity.
 *
 * Per pinned google/nsjail v3.4 (`runner/Dockerfile`):
 * - Broker creates process-free phase parent `oj-jobs/<phase-name>` with
 *   `cgroup.subtree_control = +cpu +memory +pids`, `memory.max`, `memory.swap.max`,
 *   `cpu.max` (and unrestricted phase `pids.max` so nsjail supervisor processes
 *   are not trapped by C/C++ pids.max=1).
 * - nsjail (`--use_cgroupv2 --cgroupv2_mount <phase_path>`) creates
 *   `<phase_path>/NSJAIL.<pid>`, places the sandbox child into it, enforces
 *   `pids.max`, `memory.max`, `memory.swap.max`, and `cpu.max`, and removes
 *   `NSJAIL.<pid>` in `finishFromParent()` immediately after `wait4(pid)`.
 */
/**
 * Opaque broker-issued identifier for one active or partially initialized
 * phase cgroup managed by CgroupManager. All paths, limits, identities,
 * baselines, and final snapshots are owned internally by CgroupManager;
 * external handles only identify the internal record.
 */
struct PhaseCgroupHandle {
    ResourceLifecycleState lifecycle = ResourceLifecycleState::NotCreated;
    uint64_t generation = 0;
    std::string job_id;
    std::string phase_name;       // job-<uuid>-c or job-<uuid>-e-<idx>
    RunPhaseKind phase = RunPhaseKind::Execute;
    std::optional<uint32_t> phase_index;

    bool valid() const noexcept {
        return !phase_name.empty() && !job_id.empty() &&
               generation != 0u &&
               (lifecycle == ResourceLifecycleState::Created ||
                lifecycle == ResourceLifecycleState::PartiallyInitialized ||
                lifecycle == ResourceLifecycleState::FullyInitialized);
    }
};

// Bounded strict cgroup file parsers
bool parse_cgroup_events_populated(std::string_view raw, bool& out_populated, std::string& err);
bool parse_cgroup_procs_pids(std::string_view raw, std::vector<int64_t>& out_pids, std::string& err);
bool parse_cgroup_controllers_list(std::string_view raw, std::vector<std::string>& out_controllers, std::string& err);
bool parse_memory_events_file(std::string_view raw, MemoryEventsSnapshot& out, std::string& err);
bool parse_cgroup_limit_or_max(std::string_view raw, bool& out_is_max, uint64_t& out_val, std::string& err);
bool parse_cgroup_uint64(std::string_view raw, uint64_t& out_val, std::string& err);
bool parse_cpu_max_file(std::string_view raw, bool& out_is_max, uint64_t& out_quota, uint64_t& out_period, std::string& err);

/**
 * Generates canonical phase cgroup name (`job-<uuid>-c` or `job-<uuid>-e-<idx>`).
 */
std::optional<std::string> format_phase_cgroup_name(
    const std::string& job_id,
    RunPhaseKind phase,
    uint32_t phase_index = 0);

/**
 * Validates canonical nsjail 3.4 leaf directory name (`NSJAIL.<pid>`).
 */
bool is_valid_nsjail_leaf_name(std::string_view name) noexcept;

/**
 * Validates that explicit PhaseResourceLimits lie within azure-small ceilings.
 */
bool validate_phase_limits_for_profile(
    std::string_view profile_name,
    RunPhaseKind phase,
    const PhaseResourceLimits& limits,
    std::string& err_msg);

/**
 * Manages delegated cgroup v2 initialization, runner-scope presence tracking,
 * authoritative single active phase ownership, nsjail 3.4 NSJAIL.<pid> leaf
 * binding/telemetry capture, OOM attribution, and bounded recursive cleanup.
 */
class CgroupManager {
public:
    explicit CgroupManager(DelegatedCgroupConfig config);
    CgroupManager(DelegatedCgroupConfig config, CgroupOps ops);

    /**
     * Initializes broker hierarchy under onlinejudge.slice/onlinejudge-broker.service:
     * 1. Verifies cgroup2 filesystem and self cgroup within broker service subtree.
     * 2. Verifies shared onlinejudge.slice limits (read-only; never modifies slice limits).
     * 3. Refuses unknown populated or residual subtrees under broker service / oj-jobs.
     * 4. Evacuates broker processes into oj-daemon/ before enabling subtree controllers.
     * 5. Creates/verifies oj-jobs/ and sets/verifies aggregate limits ONCE.
     * Supports startup while onlinejudge-runner.service does not yet exist when
     * allow_startup_without_runner_scope=true, while blocking execution admission
     * until runner scope & baselines are verified.
     */
    CgroupResult initialize_hierarchy(bool initialize_aggregate_limits = true);

    /**
     * Re-checks slice, runner-scope, broker-service, and oj-jobs health and telemetry
     * baselines before permitting execution admission. Fails closed if the runner scope
     * is still absent, or unexpectedly disappeared / recreated after activation.
     */
    CgroupResult verify_ready_for_admission();

    /**
     * Read-only verification that no active phase is registered, no residual
     * child cgroups or processes exist under oj-jobs, oj-daemon/oj-jobs
     * identities match, and slice/aggregate limits remain intact.
     */
    CgroupResult verify_clean_state() const;

    /**
     * Derives phase limits directly from immutable job overrides / broker compile
     * limits, validates all limits before kernel writes, enforces single-active-phase
     * exclusivity, and prepares process-free phase parent `oj-jobs/<phase-name>`.
     * Retains partial ownership in out_handle if a step after exclusive mkdir fails.
     */
    CgroupResult prepare_phase_cgroup_for_job(
        const std::string& job_id,
        std::string_view language,
        RunPhaseKind phase,
        std::optional<uint32_t> phase_index,
        const ExecutionLimitOverrides& job_overrides,
        PhaseCgroupHandle& out_handle);

    /**
     * Prepares exclusive process-free phase parent `oj-jobs/<phase-name>` for
     * nsjail 3.4 (`--cgroupv2_mount <phase_path>`). Validates all limits before
     * kernel writes, enforces single-active-phase exclusivity, and populates
     * partial identity on out_handle upon post-mkdir failure for verified rollback.
     */
    CgroupResult prepare_phase_cgroup(
        const std::string& job_id,
        RunPhaseKind phase,
        std::optional<uint32_t> phase_index,
        const PhaseResourceLimits& limits,
        PhaseCgroupHandle& out_handle);

    /**
     * Marks whether a broker session is currently active; prevents hierarchy
     * reinitialization during an active session.
     */
    void set_session_active(bool active) noexcept { session_active_ = active; }

    /**
     * Verifies and binds nsjail 3.4's execution leaf `<phase_path>/NSJAIL.<child_pid>`
     * (including memory.max, memory.swap.max, pids.max, and cpu.max quota/period)
     * to the manager-owned active phase record.
     */
    CgroupResult attach_nsjail_leaf(const PhaseCgroupHandle& handle, pid_t child_pid);

    /**
     * Marks that the tracked sandbox process has terminated/exited, permitting
     * final telemetry capture and evaluation.
     */
    CgroupResult mark_phase_execution_completed(const PhaseCgroupHandle& handle);

    /**
     * Captures final leaf telemetry from `NSJAIL.<pid>` after execution completion
     * (before nsjail's `finishFromParent()` removes the directory) and stores it
     * in the manager-owned active phase record.
     */
    CgroupResult snapshot_nsjail_leaf_telemetry(
        const PhaseCgroupHandle& handle,
        LeafTelemetrySnapshot& out_snapshot,
        bool after_execution_exit = true);

    /**
     * Evaluates post-phase cgroup telemetry using manager-owned baselines and
     * manager-owned post-completion leaf snapshots. Rejects altered handles,
     * pre-completion calls, and missing/stale/forged snapshots.
     */
    PhaseVerdictAttribution evaluate_phase_telemetry(const PhaseCgroupHandle& handle) const;

    /**
     * Evaluates post-phase cgroup telemetry with an explicit snapshot validated
     * strictly against manager-owned identity, generation, and completion state.
     */
    PhaseVerdictAttribution evaluate_phase_telemetry(
        const PhaseCgroupHandle& handle,
        const LeafTelemetrySnapshot& captured_leaf) const;

    /**
     * Performs bounded recursive cleanup of the broker-owned active phase subtree
     * using cgroup.kill within verified phase identity, monotonic polling for
     * recursive cgroup.events populated=0, bottom-up descendant rmdir, absence
     * verification, and aggregate oj-jobs limit verification.
     */
    CgroupResult kill_phase_cgroup(const PhaseCgroupHandle& handle);

    CgroupResult cleanup_phase_cgroup(
        const PhaseCgroupHandle& handle,
        const ProcessSupervisionResult& process_supervision);

    bool is_hierarchy_initialized() const noexcept { return initialized_; }
    bool is_runner_scope_active() const noexcept { return runner_scope_seen_active_; }
    bool has_active_phase() const noexcept { return active_phase_.has_value(); }
    std::string active_phase_path() const {
        return active_phase_.has_value() ? active_phase_->phase_path : std::string{};
    }
    std::optional<std::string> active_leaf_path() const {
        return active_phase_.has_value() ? active_phase_->leaf_path : std::nullopt;
    }
    std::optional<PhaseResourceLimits> active_phase_limits() const {
        return active_phase_.has_value()
            ? std::optional<PhaseResourceLimits>(active_phase_->applied_limits)
            : std::nullopt;
    }
    ResourceLifecycleState active_phase_lifecycle() const noexcept {
        return active_phase_.has_value() ? active_phase_->id.lifecycle : ResourceLifecycleState::NotCreated;
    }
    const std::string& daemon_path() const noexcept { return daemon_path_; }
    const std::string& slice_path() const noexcept { return slice_path_; }
    const std::string& runner_scope_path() const noexcept { return runner_scope_path_; }
    const std::string& broker_service_path() const noexcept { return broker_service_path_; }
    const std::string& jobs_parent_path() const noexcept { return jobs_parent_path_; }

private:
    struct ManagedPhaseRecord {
        PhaseCgroupHandle id;
        std::string phase_path;
        std::optional<std::string> leaf_name;
        std::optional<std::string> leaf_path;
        uint64_t phase_dev = 0;
        uint64_t phase_ino = 0;
        uint64_t leaf_dev = 0;
        uint64_t leaf_ino = 0;
        PhaseResourceLimits applied_limits;
        CgroupBaselineSnapshot baseline;
        bool execution_completed = false;
        std::optional<LeafTelemetrySnapshot> final_leaf_snapshot;

        bool has_attached_leaf() const noexcept {
            return leaf_name.has_value() && leaf_path.has_value() && leaf_ino != 0u;
        }
    };

    bool is_authorized_handle(const PhaseCgroupHandle& handle, std::string& err_msg) const;
    PhaseVerdictAttribution evaluate_phase_telemetry_impl(
        const PhaseCgroupHandle& handle,
        const LeafTelemetrySnapshot* external_snapshot) const;
    CgroupResult check_slice_limits_readonly() const;
    CgroupResult check_aggregate_limits_readonly() const;
    CgroupResult check_runner_scope_invariant(bool allow_absent_during_startup);

    DelegatedCgroupConfig config_;
    CgroupOps ops_;

    bool initialized_ = false;
    bool session_active_ = false;
    bool runner_scope_seen_active_ = false;
    uint64_t runner_scope_dev_ = 0;
    uint64_t runner_scope_ino_ = 0;
    uint64_t daemon_dev_ = 0;
    uint64_t daemon_ino_ = 0;
    uint64_t jobs_dev_ = 0;
    uint64_t jobs_ino_ = 0;
    uint64_t next_generation_ = 0;
    std::optional<ManagedPhaseRecord> active_phase_;

    std::string slice_path_;
    std::string runner_scope_path_;
    std::string broker_service_path_;
    std::string daemon_path_;
    std::string jobs_parent_path_;
};

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_CGROUPS_HPP
