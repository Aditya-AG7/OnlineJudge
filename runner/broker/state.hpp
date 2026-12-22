#ifndef ONLINEJUDGE_BROKER_STATE_HPP
#define ONLINEJUDGE_BROKER_STATE_HPP

#include "filesystem.hpp"
#include "lifecycle.hpp"
#include "protocol.hpp"
#include "unique_fd.hpp"

#include <cstddef>
#include <cstdint>
#include <dirent.h>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <sys/stat.h>
#include <sys/types.h>
#include <vector>

namespace oj::broker {

struct WorkspaceConfig;
struct JobWorkspaceHandle;
struct JobWorkspaceRecord;
enum class WorkspaceSetupFaultStage;
class CgroupManager;
struct PhaseCgroupHandle;
struct PhaseResourceLimits;
struct ProcessSupervisionResult;

inline constexpr const char* kProductionStateRoot = "/opt/onlinejudge/state";
inline constexpr uint32_t kStateSchemaVersion = 1u;
inline constexpr size_t kMaxStateFileBytes = 65536u;

enum class SessionMarkerState {
    Clean = 0,
    Open,
};

const char* to_string(SessionMarkerState state) noexcept;
std::optional<SessionMarkerState> parse_session_marker_state(std::string_view raw) noexcept;

struct InitializedRecord {
    uint32_t version = kStateSchemaVersion;
    std::string profile;
    std::string initialized_at;
};

struct SessionRecord {
    uint32_t version = kStateSchemaVersion;
    SessionMarkerState state = SessionMarkerState::Clean;
    std::optional<std::string> broker_instance_id;
    std::optional<std::string> boot_id;
    std::optional<std::string> started_at;
    std::optional<std::string> closed_at;
};

struct ActiveJobMarker {
    uint32_t version = kStateSchemaVersion;
    std::string job_id;
    std::string broker_instance_id;
    std::string admitted_at;
    std::string admission_state;
};

struct CleanupFailureRecord {
    uint32_t version = kStateSchemaVersion;
    bool cleanup_failed = true;
    std::string source;
    std::string code;
    std::string reason;
    std::string broker_instance_id;
    std::optional<std::string> job_id;
    std::string failed_at;
};

struct FsOps {
    std::function<int(const char* path, struct stat* st)> lstat_fn;
    std::function<int(const char* path, int flags, mode_t mode)> open_fn;
    std::function<int(int dirfd, const char* path, int flags, mode_t mode)> openat_fn;
    std::function<int(int dirfd, const char* path, mode_t mode)> mkdirat_fn;
    std::function<int(const char* path, mode_t mode)> mkdir_fn;
    std::function<int(int fd, struct stat* st)> fstat_fn;
    std::function<int(int dirfd, const char* path, struct stat* st, int flags)> fstatat_fn;
    std::function<int(int fd, int operation)> flock_fn;
    std::function<ssize_t(int fd, void* buf, size_t count)> read_fn;
    std::function<ssize_t(int fd, const void* buf, size_t count)> write_fn;
    std::function<int(int fd)> fsync_fn;
    std::function<int(int fd)> close_fn;
    std::function<int(int olddirfd, const char* oldpath, int newdirfd, const char* newpath)> renameat_fn;
    std::function<int(int olddirfd, const char* oldpath, int newdirfd, const char* newpath, unsigned int flags)> renameat2_fn;
    std::function<int(int dirfd, const char* path, int flags)> unlinkat_fn;
    std::function<DIR*(int fd)> fdopendir_fn;
    std::function<struct dirent*(DIR* dirp)> readdir_fn;
    std::function<int(DIR* dirp)> closedir_fn;
};

FsOps default_fs_ops();
std::optional<std::string> system_utc_timestamp();
std::optional<std::string> system_boot_id();

struct StateConfig {
    std::string state_root;
    std::string profile = "azure-small";
    AncestorWritablePolicy ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
    uid_t expected_uid = 0;  // Set via initialize_default_uid() or caller; 0 here overridden if use_current_euid=true
    bool use_current_euid = true;
    RandomBytesFn random_bytes = system_getrandom_bytes;
    std::function<std::optional<std::string>()> clock_utc = system_utc_timestamp;
    std::function<std::optional<std::string>()> boot_id_fn = system_boot_id;

    uid_t effective_uid() const noexcept;
};

enum class FilePresence {
    Absent = 0,
    Present,
    InspectionFailed,
};

struct FileInspectionResult {
    FilePresence presence = FilePresence::Absent;
    int err_no = 0;
    bool is_symlink = false;
    std::string detail;
};

struct StateResult {
    bool ok = false;
    std::string error_code;
    std::string error_message;
};

/**
 * Explicitly provisions an empty or newly created isolated state root.
 * Refuses to initialize if any existing files, directories, symlinks, or locks exist.
 */
StateResult initialize_state_root(
    const StateConfig& config,
    const FsOps& fs = default_fs_ops());

/**
 * Performs a strictly read-only, offline inspection of an existing state root.
 * Verifies directory/file permissions, ownership, absence of cleanup-failure.json
 * and active job markers, valid initialized.json profile, and CLEAN session.json.
 * Never creates, initializes, locks persistently, mutates, or deletes state.
 */
StateResult verify_state_root_clean_readonly(
    const StateConfig& config,
    const FsOps& fs = default_fs_ops());

struct CleanupVerification {
    bool child_terminated_and_reaped = false;
    bool cgroup_recursively_empty = false;
    bool cgroup_removed = false;
    bool workspace_removed = false;
    bool no_infrastructure_or_verification_failures = false;
    std::string failure_reason;

    bool all_verified() const noexcept {
        return child_terminated_and_reaped &&
               cgroup_recursively_empty &&
               cgroup_removed &&
               workspace_removed &&
               no_infrastructure_or_verification_failures;
    }
};

using CleanResourceVerifyFn = std::function<bool(std::string& failure_reason)>;

/**
 * Crash-resistant native persistent broker state store.
 * Anchors all state operations to verified directory descriptors using O_NOFOLLOW,
 * enforces 0700/0600 permissions and ownership, holds an exclusive nonblocking
 * flock(broker.lock) for the session lifetime, and uses checked atomic write +
 * fsync + rename + directory fsync publication.
 */
class BrokerStateStore {
public:
    explicit BrokerStateStore(StateConfig config, FsOps fs = default_fs_ops());
    ~BrokerStateStore() = default;

    BrokerStateStore(const BrokerStateStore&) = delete;
    BrokerStateStore& operator=(const BrokerStateStore&) = delete;
    BrokerStateStore(BrokerStateStore&&) = delete;
    BrokerStateStore& operator=(BrokerStateStore&&) = delete;

    StateResult startup(const CleanResourceVerifyFn& verify_clean_resources);

    StateResult publish_active_job_marker(const std::string& job_id);
    StateResult remove_active_job_marker(const std::string& job_id);

    StateResult record_cleanup_failure(
        const std::string& source,
        const std::string& code,
        const std::string& reason,
        const std::optional<std::string>& job_id = std::nullopt);

    StateResult publish_clean_shutdown();

    bool is_open() const noexcept { return session_open_; }
    bool has_latched_failure() const noexcept {
        return durability_failed_ || cleanup_failure_latched_;
    }
    bool is_durability_failed() const noexcept { return durability_failed_; }
    bool is_cleanup_failure_latched() const noexcept { return cleanup_failure_latched_; }
    bool is_ready_for_admission() const noexcept {
        return session_open_ && !durability_failed_ && !cleanup_failure_latched_;
    }
    const std::string& broker_instance_id() const noexcept { return broker_instance_id_; }
    const std::string& boot_id() const noexcept { return boot_id_; }
    const std::string& latched_error_code() const noexcept { return latched_error_code_; }
    const std::string& latched_error_message() const noexcept { return latched_error_message_; }

    // Read-only inspection helpers for tests and diagnostics
    FileInspectionResult inspect_cleanup_failure() const;
    bool verify_active_job_marker(const std::string& job_id, std::string& err_msg) const;
    bool has_active_job_marker(const std::string& job_id) const;
    bool active_directory_is_empty(std::string& reason) const;
    bool cleanup_failure_exists() const;

private:
    bool verify_active_lock_held(std::string& err_code, std::string& err_msg) const;

    StateResult fail_and_latch(
        bool latch_durability,
        bool latch_cleanup,
        const std::string& code,
        const std::string& message);

    StateResult atomic_write_file_at(
        int dir_fd,
        const std::string& final_name,
        const std::string& content,
        bool no_replace);

    StateResult read_regular_file_at(
        int dir_fd,
        const char* filename,
        std::string& out_content,
        std::string& err_code,
        std::string& err_msg) const;

    StateResult scan_directory_entries(
        int dir_fd,
        std::vector<std::string>& out_names,
        std::string& err_msg) const;

    StateConfig config_;
    FsOps fs_;

    UniqueFd root_dir_fd_;
    UniqueFd active_dir_fd_;
    UniqueFd lock_fd_;
    dev_t root_dev_ = 0;
    dev_t lock_dev_ = 0;
    ino_t lock_ino_ = 0;
    uint64_t root_mnt_id_ = 0;
    bool has_root_mnt_id_ = false;

    bool session_open_ = false;
    bool durability_failed_ = false;
    bool cleanup_failure_latched_ = false;
    std::string broker_instance_id_;
    std::string boot_id_;
    std::string started_at_;
    std::string latched_error_code_;
    std::string latched_error_message_;
    uint64_t tmp_counter_ = 0;
};

using SetupJobResourcesFn = std::function<bool(
    const std::string& job_id,
    const std::string& language,
    const ExecutionLimitOverrides& limits,
    std::string& failure_reason)>;

using VerifyJobCleanupFn = std::function<CleanupVerification(const std::string& job_id)>;

struct AdmissionOutcome {
    bool ok = false;
    std::string job_id;
    BrokerState state = BrokerState::Idle;
    std::string error_code;
    std::string error_message;
    bool setup_callback_invoked = false;
};

struct CleanupOutcome {
    bool ok = false;
    BrokerState state = BrokerState::Idle;
    std::string error_code;
    std::string error_message;
    bool marker_removed = false;
    bool failure_record_persisted = false;
};

/**
 * Coordinates pure LifecycleMachine transitions with durable BrokerStateStore
 * admission markers, verified cleanup, and fail-closed shutdown.
 */
class BrokerAdmissionCoordinator {
public:
    BrokerAdmissionCoordinator(LifecycleMachine& lifecycle, BrokerStateStore& store) noexcept;

    AdmissionOutcome admit_job(
        const std::string& language,
        bool requires_compile,
        ExecutionLimitOverrides limits,
        const SetupJobResourcesFn& setup_resources_cb,
        const VerifyJobCleanupFn& partial_cleanup_cb = {});

    CleanupOutcome cleanup_job(
        const std::string& job_id,
        bool is_cancel,
        const VerifyJobCleanupFn& verify_cleanup_cb);

    /**
     * Phase 11.1.7C.2.1 integrated admission:
     * Durable OPEN session -> validated job admission -> durable active marker ->
     * tracked partial workspace preparation -> broker-derived cgroup readiness &
     * phase preparation (never trusting caller-supplied raw PhaseResourceLimits).
     * On resource-setup failure or throw after durable marker publication, initiates
     * bounded rollback of ONLY actually created resources, propagates any rollback
     * errors, preserves the active marker, writes cleanup-failure.json, and latches
     * fatal infrastructure failure.
     */
    AdmissionOutcome admit_job_with_resources(
        const std::string& language,
        bool requires_compile,
        ExecutionLimitOverrides limits,
        std::string_view source_bytes,
        const WorkspaceConfig& ws_config,
        CgroupManager& cgroups,
        JobWorkspaceRecord& out_workspace,
        PhaseCgroupHandle& out_phase_cgroup,
        WorkspaceSetupFaultStage injected_ws_fault = static_cast<WorkspaceSetupFaultStage>(0));

    /**
     * Phase 11.1.7C.2.1 integrated verified cleanup:
     * Verified process termination -> recursive cgroup emptiness & removal ->
     * aggregate limits intact check -> verified workspace removal -> fatal infra check ->
     * active-marker clearance.
     */
    CleanupOutcome cleanup_job_with_resources(
        const std::string& job_id,
        bool is_cancel,
        const WorkspaceConfig& ws_config,
        CgroupManager& cgroups,
        JobWorkspaceRecord& workspace,
        const PhaseCgroupHandle& phase_cgroup,
        const ProcessSupervisionResult& process_supervision);

    StateResult graceful_shutdown();

    LifecycleMachine& lifecycle() noexcept { return lifecycle_; }
    const LifecycleMachine& lifecycle() const noexcept { return lifecycle_; }
    BrokerStateStore& store() noexcept { return store_; }
    const BrokerStateStore& store() const noexcept { return store_; }

private:
    LifecycleMachine& lifecycle_;
    BrokerStateStore& store_;
};

// Strict state schema parsers (exposed for unit tests)
bool parse_initialized_record(std::string_view json_text, InitializedRecord& out, std::string& err_msg);
bool parse_session_record(std::string_view json_text, SessionRecord& out, std::string& err_msg);
bool parse_active_job_marker(std::string_view json_text, ActiveJobMarker& out, std::string& err_msg);
bool parse_cleanup_failure_record(std::string_view json_text, CleanupFailureRecord& out, std::string& err_msg);

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_STATE_HPP
