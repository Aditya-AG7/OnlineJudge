#ifndef ONLINEJUDGE_BROKER_WORKSPACE_HPP
#define ONLINEJUDGE_BROKER_WORKSPACE_HPP

#include "filesystem.hpp"
#include "limits.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <sys/types.h>

namespace oj::broker {

class BrokerStateStore;

inline constexpr const char* kProductionJobsRoot = "/opt/onlinejudge/jobs";

struct WorkspaceConfig {
    std::string jobs_root = kProductionJobsRoot;
    AncestorWritablePolicy ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
    std::optional<uid_t> expected_owner_uid;
    uid_t expected_artifact_uid = 65534;  // Production nsjail host mapping (--user 65534:65534:1)
    gid_t expected_artifact_gid = 65534;  // Production nsjail host mapping (--group 65534:65534:1)
    size_t max_cleanup_depth = 16u;
    size_t max_cleanup_entries = 1024u;
    size_t max_cleanup_retries = 3u;
    uint32_t max_cleanup_duration_ms = 5000u;
    uint64_t max_artifact_size_bytes = 64ULL * 1024ULL * 1024ULL;
};

struct JobWorkspaceHandle {
    std::string job_id;
    std::string language;
    std::string source_filename;
    PinnedDir job_dir;
    PinnedDir src_dir;
    PinnedDir build_dir;
    PinnedDir meta_dir;

    bool valid() const noexcept {
        return !job_id.empty() && job_dir.valid() && src_dir.valid() && build_dir.valid() && meta_dir.valid();
    }
};

/**
 * Explicit broker-owned workspace resource record tracking partial creation,
 * ownership, and cleanup verification states across setup steps.
 */
struct JobWorkspaceRecord {
    ResourceLifecycleState lifecycle = ResourceLifecycleState::NotCreated;
    std::string job_id;
    std::string language;
    std::string source_filename;
    uid_t expected_owner_uid = 0;
    PinnedDir jobs_root;
    PinnedDir job_dir;
    PinnedDir src_dir;
    PinnedDir build_dir;
    PinnedDir meta_dir;
    bool src_file_written = false;

    bool has_created_resources() const noexcept {
        return lifecycle == ResourceLifecycleState::Created ||
               lifecycle == ResourceLifecycleState::PartiallyInitialized ||
               lifecycle == ResourceLifecycleState::FullyInitialized ||
               lifecycle == ResourceLifecycleState::Uncertain;
    }

    bool is_fully_initialized() const noexcept {
        return lifecycle == ResourceLifecycleState::FullyInitialized &&
               !job_id.empty() && job_dir.valid() && src_dir.valid() &&
               build_dir.valid() && meta_dir.valid() && src_file_written;
    }

    JobWorkspaceHandle to_handle() const {
        JobWorkspaceHandle h;
        if (is_fully_initialized()) {
            h.job_id = job_id;
            h.language = language;
            h.source_filename = source_filename;
            // Handles duplicate fds cleanly via dup on valid PinnedDir if needed;
            // primary owner checks use JobWorkspaceRecord directly.
        }
        return h;
    }
};

enum class WorkspaceSetupFaultStage {
    None = 0,
    AfterJobDirCreate,
    AfterSrcDirCreate,
    AfterBuildDirCreate,
    AfterMetaDirCreate,
    AfterSourceWrite,
};

struct ArtifactVerifyPreconditions {
    bool compile_terminated_and_reaped = false;
    bool cgroup_recursively_empty = false;
};

struct WorkspaceResult {
    bool ok = false;
    int err_no = 0;
    std::string error_code;
    std::string error_message;
};

struct CleanupPreconditions {
    bool process_terminated_and_reaped = false;
    bool cgroup_recursively_empty = false;
};

/**
 * Ensures/pins the jobs_root directory with exact 0711 compatibility mode
 * (traversal only, no directory listing) without reusing symlinked roots.
 */
WorkspaceResult ensure_and_pin_jobs_root(
    const WorkspaceConfig& config,
    PinnedDir& out_jobs_root);

/**
 * Verifies descriptor-relative cleanliness of jobs_root: pins jobs_root
 * (creating it only if missing) and fails closed without deleting anything
 * if any residual job directories or unexpected entries are present.
 */
WorkspaceResult verify_jobs_root_clean(const WorkspaceConfig& config);

/**
 * Creates a per-job workspace exclusively beneath jobs_root ONLY AFTER
 * confirming that active/<job_id>.json has been durably published in state_store.
 * Preserves the established layout and permissions:
 *   jobs/       0711
 *   <job_id>/   0711  (compatibility traversal; confidentiality via mount namespace)
 *   src/        0755  (source file 0644)
 *   build/      0733
 *   meta/       0700  (never mounted into execution sandbox)
 */
WorkspaceResult create_job_workspace(
    const WorkspaceConfig& config,
    const BrokerStateStore& state_store,
    const std::string& job_id,
    std::string_view language,
    std::string_view source_bytes,
    JobWorkspaceHandle& out_workspace);

/**
 * Stateful workspace creation tracking every resource-mutating step inside
 * out_record without discarding partial ownership or rollback errors.
 */
WorkspaceResult create_job_workspace_tracked(
    const WorkspaceConfig& config,
    const BrokerStateStore& state_store,
    const std::string& job_id,
    std::string_view language,
    std::string_view source_bytes,
    JobWorkspaceRecord& out_record,
    WorkspaceSetupFaultStage inject_fault = WorkspaceSetupFaultStage::None);

/**
 * Verifies compiled build artifacts inside the job's build/ directory without
 * executing them, requiring verified compile-process termination and empty
 * cgroup preconditions, and enforcing sandbox UID/GID ownership (65534:65534)
 * and zero setuid/setgid bits.
 */
WorkspaceResult verify_compiled_artifacts(
    const WorkspaceConfig& config,
    const JobWorkspaceHandle& workspace,
    const ArtifactVerifyPreconditions& preconditions);

WorkspaceResult verify_compiled_artifacts(
    const WorkspaceConfig& config,
    const JobWorkspaceRecord& record,
    const ArtifactVerifyPreconditions& preconditions);

/**
 * Descriptor-relative bounded recursive cleanup of a tracked workspace record,
 * updating record.lifecycle to CleanupVerified or Uncertain and never modifying
 * jobs_root permissions or deleting non-created pre-existing EEXIST targets.
 */
WorkspaceResult cleanup_job_workspace_record(
    const WorkspaceConfig& config,
    JobWorkspaceRecord& record,
    const CleanupPreconditions& preconditions);

/**
 * Descriptor-relative bounded recursive workspace cleanup. Refuses to run
 * until process termination and recursive cgroup emptiness are confirmed.
 * Never follows symlinks, never crosses nested mount points, never chmods/chowns
 * unverified targets or hard-linked regular files, and verifies final removal.
 */
WorkspaceResult cleanup_job_workspace(
    const WorkspaceConfig& config,
    const std::string& job_id,
    const CleanupPreconditions& preconditions);

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_WORKSPACE_HPP
