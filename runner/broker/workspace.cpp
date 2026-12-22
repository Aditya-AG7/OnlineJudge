#include "workspace.hpp"

#include "protocol.hpp"
#include "state.hpp"

#include <cerrno>
#include <cstring>
#include <ctime>
#include <dirent.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace oj::broker {

namespace {

constexpr mode_t kModeJobsRoot = 0711;
constexpr mode_t kModeJobDir = 0711;
constexpr mode_t kModeSrcDir = 0755;
constexpr mode_t kModeSrcFile = 0644;
constexpr mode_t kModeBuildDir = 0733;
constexpr mode_t kModeMetaDir = 0700;

WorkspaceResult fail_ws(std::string code, std::string msg, int err_no = 0) {
    return WorkspaceResult{false, err_no, std::move(code), std::move(msg)};
}

uint64_t monotonic_ms() noexcept {
    std::timespec ts{};
    if (::clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return static_cast<uint64_t>(ts.tv_sec) * 1000ULL + static_cast<uint64_t>(ts.tv_nsec) / 1000000ULL;
}

WorkspaceResult create_exclusive_pinned_subdir(
    const PinnedDir& parent,
    std::string_view name,
    mode_t mode,
    uid_t expected_uid,
    PinnedDir& out_dir) {
    out_dir = PinnedDir{};
    if (!is_safe_single_segment(name)) {
        return fail_ws("ERR_UNSAFE_PATH", "Unsafe workspace subdirectory name");
    }
    const std::string owned(name);
    if (::mkdirat(parent.fd.get(), owned.c_str(), mode) != 0) {
        return fail_ws(
            errno == EEXIST ? "ERR_PATH_EXISTS" : "ERR_WORKSPACE_CREATE_FAILED",
            "mkdirat failed for workspace subdir " + owned,
            errno);
    }

    const FsResult open_res = open_pinned_subdir(parent, owned, out_dir);
    if (!open_res.ok) {
        return fail_ws(open_res.error_code, open_res.error_message, open_res.err_no);
    }
    if (out_dir.uid != expected_uid) {
        return fail_ws("ERR_INVALID_PERMISSIONS", "Workspace subdir ownership mismatch");
    }
    if (::fchmod(out_dir.fd.get(), mode) != 0) {
        return fail_ws("ERR_WORKSPACE_CREATE_FAILED", "fchmod failed on workspace subdir " + owned, errno);
    }
    out_dir.mode = mode;
    return WorkspaceResult{true, 0, "", ""};
}

struct CleanupTracker {
    size_t max_depth = 16u;
    size_t max_entries = 1024u;
    size_t max_retries = 3u;
    uint64_t deadline_mono_ms = 0;
    dev_t expected_dev = 0;
    ino_t expected_root_ino = 0;
    uint64_t expected_mnt_id = 0;
    bool has_mnt_id = false;
    uid_t expected_owner_uid = 0;
    size_t entries_seen = 0;
    bool timed_out = false;
};

bool check_budget(CleanupTracker& tr, std::string& err_code, std::string& err_msg) {
    if (tr.deadline_mono_ms > 0 && monotonic_ms() > tr.deadline_mono_ms) {
        tr.timed_out = true;
        err_code = "ERR_CLEANUP_TIMEOUT";
        err_msg = "Workspace recursive cleanup exceeded bounded duration";
        return false;
    }
    return true;
}

WorkspaceResult escalate_pinned_dir_permissions(
    int dir_fd,
    const struct stat& verified_stat,
    const CleanupTracker& tr) {
    // Only adjust directory descriptors already verified as S_ISDIR on expected_dev & expected_mnt_id;
    // never set o+w and never modify unrelated/shared roots.
    if (!S_ISDIR(verified_stat.st_mode) || verified_stat.st_dev != tr.expected_dev) {
        return fail_ws("ERR_INVALID_PERMISSIONS", "Refusing permission adjustment on unverified or cross-mount directory");
    }
    if (tr.has_mnt_id) {
        uint64_t cur_mnt = 0;
        if (!query_fd_mnt_id(dir_fd, cur_mnt) || cur_mnt != tr.expected_mnt_id) {
            return fail_ws("ERR_MOUNT_CROSSING", "Refusing permission adjustment across mount boundary");
        }
    }
    const mode_t cur_mode = verified_stat.st_mode & 0777;
    const mode_t target_mode = (cur_mode | 0700) & 0775;
    if (target_mode != cur_mode) {
        if (::fchmod(dir_fd, target_mode) != 0) {
            return fail_ws("ERR_CLEANUP_FAILED", "fchmod failed on pinned directory during cleanup", errno);
        }
    }
    return WorkspaceResult{true, 0, "", ""};
}

WorkspaceResult cleanup_dir_recursive_pinned(
    int parent_dir_fd,
    const std::string& dir_name,
    size_t depth,
    CleanupTracker& tr,
    bool has_expected_ino = false,
    ino_t expected_entry_ino = 0) {
    std::string ec;
    std::string em;
    if (!check_budget(tr, ec, em)) {
        return fail_ws(ec, em);
    }
    if (depth > tr.max_depth) {
        return fail_ws("ERR_CLEANUP_DEPTH_EXCEEDED", "Workspace cleanup exceeded bounded directory depth");
    }

    struct stat dir_lstat{};
    if (::fstatat(parent_dir_fd, dir_name.c_str(), &dir_lstat, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno == ENOENT) {
            return WorkspaceResult{true, 0, "", ""};
        }
        return fail_ws("ERR_CLEANUP_FAILED", "fstatat failed during workspace cleanup", errno);
    }
    if (S_ISLNK(dir_lstat.st_mode)) {
        return fail_ws("ERR_SYMLINK_DETECTED", "Refusing symlinked directory target during cleanup");
    }
    if (!S_ISDIR(dir_lstat.st_mode)) {
        return fail_ws("ERR_NOT_DIRECTORY", "Expected workspace directory, found non-directory");
    }
    if (dir_lstat.st_dev != tr.expected_dev) {
        return fail_ws("ERR_MOUNT_CROSSING", "Refusing to cross unexpected mount point during cleanup");
    }
    if (has_expected_ino && dir_lstat.st_ino != expected_entry_ino) {
        return fail_ws("ERR_DIRECTORY_IDENTITY_CHANGED", "Workspace directory inode identity changed unexpectedly");
    }
    if (tr.has_mnt_id) {
        uint64_t entry_mnt = 0;
        if (!query_at_mnt_id(parent_dir_fd, dir_name.c_str(), entry_mnt) || entry_mnt != tr.expected_mnt_id) {
            return fail_ws("ERR_MOUNT_CROSSING", "Refusing to cross nested same-device bind mount during cleanup");
        }
    }

    UniqueFd dir_fd;
    FsResult open_res = openat2_strict(
        parent_dir_fd,
        dir_name.c_str(),
        O_RDONLY | O_DIRECTORY | O_CLOEXEC,
        0,
        RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
        dir_fd);

    // Handle inaccessible nested workspace directories (e.g. 0000/0100/0300) without trusting symlinks
    if (!open_res.ok && (open_res.err_no == EACCES || open_res.err_no == EPERM)) {
        UniqueFd path_fd;
        const FsResult p_open = openat2_strict(
            parent_dir_fd,
            dir_name.c_str(),
            O_PATH | O_DIRECTORY | O_CLOEXEC,
            0,
            RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
            path_fd);
        if (!p_open.ok) {
            return fail_ws(p_open.error_code, p_open.error_message, p_open.err_no);
        }
        struct stat path_st{};
        if (::fstat(path_fd.get(), &path_st) != 0 ||
            !S_ISDIR(path_st.st_mode) ||
            path_st.st_dev != tr.expected_dev ||
            path_st.st_ino != dir_lstat.st_ino) {
            return fail_ws("ERR_DIRECTORY_IDENTITY_CHANGED", "Inaccessible workspace dir failed O_PATH identity check");
        }
        if (tr.has_mnt_id) {
            uint64_t pmnt = 0;
            if (!query_fd_mnt_id(path_fd.get(), pmnt) || pmnt != tr.expected_mnt_id) {
                return fail_ws("ERR_MOUNT_CROSSING", "Inaccessible workspace dir crossed mount boundary");
            }
        }
        const mode_t new_mode = ((path_st.st_mode & 0777) | 0700) & 0775;
        if (::fchmodat(parent_dir_fd, dir_name.c_str(), new_mode, 0) != 0) {
            return fail_ws("ERR_CLEANUP_FAILED", "fchmodat failed opening inaccessible nested workspace dir", errno);
        }
        open_res = openat2_strict(
            parent_dir_fd,
            dir_name.c_str(),
            O_RDONLY | O_DIRECTORY | O_CLOEXEC,
            0,
            RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
            dir_fd);
    }
    if (!open_res.ok) {
        return fail_ws(open_res.error_code, open_res.error_message, open_res.err_no);
    }

    struct stat dir_fstat{};
    if (::fstat(dir_fd.get(), &dir_fstat) != 0 ||
        !S_ISDIR(dir_fstat.st_mode) ||
        dir_fstat.st_dev != tr.expected_dev ||
        dir_fstat.st_ino != dir_lstat.st_ino) {
        return fail_ws("ERR_DIRECTORY_IDENTITY_CHANGED", "Directory identity changed between lstat and open");
    }
    if (tr.has_mnt_id) {
        uint64_t dm = 0;
        if (!query_fd_mnt_id(dir_fd.get(), dm) || dm != tr.expected_mnt_id) {
            return fail_ws("ERR_MOUNT_CROSSING", "Workspace directory crossed mount boundary");
        }
    }

    UniqueFd scan_dup;
    FsResult scan_open = openat2_strict(
        dir_fd.get(),
        ".",
        O_RDONLY | O_DIRECTORY | O_CLOEXEC,
        0,
        RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
        scan_dup);
    if (!scan_open.ok && (scan_open.err_no == EACCES || scan_open.err_no == EPERM)) {
        const WorkspaceResult esc = escalate_pinned_dir_permissions(dir_fd.get(), dir_fstat, tr);
        if (!esc.ok) return esc;
        scan_open = openat2_strict(
            dir_fd.get(),
            ".",
            O_RDONLY | O_DIRECTORY | O_CLOEXEC,
            0,
            RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
            scan_dup);
    }
    if (!scan_open.ok) {
        return fail_ws(scan_open.error_code, scan_open.error_message, scan_open.err_no);
    }

    DIR* dirp = ::fdopendir(scan_dup.release());
    if (!dirp) {
        return fail_ws("ERR_CLEANUP_FAILED", "fdopendir failed during workspace cleanup", errno);
    }

    std::vector<std::pair<std::string, ino_t>> child_dirs;
    std::vector<std::string> child_files_or_links;
    {
        struct DirCloser {
            DIR* d = nullptr;
            ~DirCloser() {
                if (d) ::closedir(d);
            }
        } closer{dirp};

        while (true) {
            errno = 0;
            struct dirent* ent = ::readdir(dirp);
            if (!ent) {
                if (errno != 0) {
                    return fail_ws("ERR_CLEANUP_FAILED", "readdir failed during workspace cleanup", errno);
                }
                break;
            }
            if (!check_budget(tr, ec, em)) {
                return fail_ws(ec, em);
            }
            const std::string_view name(ent->d_name);
            if (name == "." || name == "..") {
                continue;
            }
            if (!is_safe_single_segment(name)) {
                return fail_ws("ERR_UNSAFE_PATH", "Unsafe directory entry encountered during cleanup");
            }
            if (++tr.entries_seen > tr.max_entries) {
                return fail_ws("ERR_CLEANUP_ENTRIES_EXCEEDED", "Workspace cleanup exceeded bounded entry limit");
            }

            struct stat cst{};
            if (::fstatat(dir_fd.get(), ent->d_name, &cst, AT_SYMLINK_NOFOLLOW) != 0) {
                if (errno == ENOENT) continue;
                return fail_ws("ERR_CLEANUP_FAILED", "fstatat failed on child entry during cleanup", errno);
            }
            if (cst.st_dev != tr.expected_dev) {
                return fail_ws("ERR_MOUNT_CROSSING", "Refusing to cross unexpected nested mount point inside workspace");
            }
            if (tr.has_mnt_id) {
                uint64_t cmnt = 0;
                if (!query_at_mnt_id(dir_fd.get(), ent->d_name, cmnt) || cmnt != tr.expected_mnt_id) {
                    return fail_ws("ERR_MOUNT_CROSSING", "Refusing to cross same-device nested bind mount inside workspace");
                }
            }
            if (S_ISDIR(cst.st_mode)) {
                child_dirs.emplace_back(std::string(name), cst.st_ino);
            } else {
                // Regular files (including nlink > 1), symlinks, FIFOs, sockets, devices:
                // Never dereference, chmod, or chown; unlink directly below.
                child_files_or_links.emplace_back(name);
            }
        }
    }

    for (const auto& sub : child_dirs) {
        const WorkspaceResult sub_res = cleanup_dir_recursive_pinned(
            dir_fd.get(), sub.first, depth + 1u, tr, true, sub.second);
        if (!sub_res.ok) return sub_res;
    }

    for (const std::string& leaf : child_files_or_links) {
        if (!check_budget(tr, ec, em)) {
            return fail_ws(ec, em);
        }
        bool deleted = false;
        for (size_t attempt = 0; attempt <= tr.max_retries; ++attempt) {
            if (::unlinkat(dir_fd.get(), leaf.c_str(), 0) == 0 || errno == ENOENT) {
                deleted = true;
                break;
            }
            if (errno == EINTR) continue;
            if (errno == EACCES || errno == EPERM) {
                struct stat cur_st{};
                if (::fstat(dir_fd.get(), &cur_st) == 0 &&
                    cur_st.st_dev == dir_fstat.st_dev &&
                    cur_st.st_ino == dir_fstat.st_ino) {
                    const WorkspaceResult esc = escalate_pinned_dir_permissions(dir_fd.get(), cur_st, tr);
                    if (!esc.ok) return esc;
                } else {
                    return fail_ws("ERR_DIRECTORY_IDENTITY_CHANGED", "Directory identity changed during unlink retry");
                }
                continue;
            }
            return fail_ws("ERR_CLEANUP_FAILED", "unlinkat failed inside workspace", errno);
        }
        if (!deleted) {
            return fail_ws("ERR_CLEANUP_FAILED", "Exceeded retries unlinking workspace entry");
        }
    }

    bool rmdir_done = false;
    for (size_t attempt = 0; attempt <= tr.max_retries; ++attempt) {
        if (::unlinkat(parent_dir_fd, dir_name.c_str(), AT_REMOVEDIR) == 0 || errno == ENOENT) {
            rmdir_done = true;
            break;
        }
        if (errno == EINTR) continue;
        if (errno == EACCES || errno == EPERM) {
            // NEVER modify permissions on jobs_root itself (depth == 0)!
            if (depth == 0u) {
                return fail_ws("ERR_CLEANUP_FAILED", "Refusing permission escalation on jobs_root during cleanup", errno);
            }
            struct stat p_st{};
            if (::fstat(parent_dir_fd, &p_st) == 0) {
                const WorkspaceResult esc = escalate_pinned_dir_permissions(parent_dir_fd, p_st, tr);
                if (!esc.ok) return esc;
            }
            continue;
        }
        if (errno == ENOTEMPTY || errno == EEXIST) {
            continue;
        }
        return fail_ws("ERR_CLEANUP_FAILED", "rmdir failed removing workspace directory", errno);
    }
    if (!rmdir_done) {
        return fail_ws("ERR_CLEANUP_FAILED", "Exceeded retries removing workspace directory");
    }

    return WorkspaceResult{true, 0, "", ""};
}

}  // namespace

WorkspaceResult ensure_and_pin_jobs_root(
    const WorkspaceConfig& config,
    PinnedDir& out_jobs_root) {
    out_jobs_root = PinnedDir{};
    if (config.jobs_root.empty() || config.jobs_root.front() != '/' || config.jobs_root == "/") {
        return fail_ws("ERR_UNSAFE_PATH", "Invalid jobs_root path");
    }
    const uid_t expected_uid = config.expected_owner_uid.value_or(::geteuid());

    const size_t slash = config.jobs_root.rfind('/');
    const std::string parent_path = (slash == 0u) ? "/" : config.jobs_root.substr(0, slash);
    const std::string leaf_name = config.jobs_root.substr(slash + 1u);
    if (!is_safe_single_segment(leaf_name)) {
        return fail_ws("ERR_UNSAFE_PATH", "Invalid jobs_root leaf directory name");
    }

    RootPinOptions parent_opts;
    parent_opts.ancestor_policy = config.ancestor_policy;
    parent_opts.expected_root_uid = expected_uid;
    if (parent_path == "/") {
        parent_opts.expected_root_uid = 0;
    } else if (config.ancestor_policy == AncestorWritablePolicy::StrictRootOnly) {
        parent_opts.expected_root_uid = 0;
    } else {
        parent_opts.expected_root_uid = std::nullopt;
        parent_opts.reject_group_or_world_write_on_root = false;
    }

    PinnedDir parent_dir;
    const FsResult p_res = pin_trusted_root_dir(parent_path, parent_opts, parent_dir);
    if (!p_res.ok) {
        return fail_ws(p_res.error_code, p_res.error_message, p_res.err_no);
    }

    struct stat jst{};
    if (::fstatat(parent_dir.fd.get(), leaf_name.c_str(), &jst, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno != ENOENT) {
            return fail_ws("ERR_WORKSPACE_ROOT_FAILED", "fstatat failed inspecting jobs_root", errno);
        }
        if (::mkdirat(parent_dir.fd.get(), leaf_name.c_str(), kModeJobsRoot) != 0 && errno != EEXIST) {
            return fail_ws("ERR_WORKSPACE_ROOT_FAILED", "mkdirat failed creating jobs_root", errno);
        }
    }

    RootPinOptions jobs_opts;
    jobs_opts.ancestor_policy = config.ancestor_policy;
    jobs_opts.expected_root_uid = expected_uid;
    jobs_opts.reject_group_or_world_write_on_root = true;

    const FsResult j_res = pin_trusted_root_dir(config.jobs_root, jobs_opts, out_jobs_root);
    if (!j_res.ok) {
        return fail_ws(j_res.error_code, j_res.error_message, j_res.err_no);
    }

    if ((out_jobs_root.mode & 0777) != kModeJobsRoot) {
        if (::fchmod(out_jobs_root.fd.get(), kModeJobsRoot) != 0) {
            return fail_ws("ERR_INVALID_PERMISSIONS", "Failed enforcing 0711 permissions on jobs_root", errno);
        }
        out_jobs_root.mode = kModeJobsRoot;
    }
    return WorkspaceResult{true, 0, "", ""};
}

WorkspaceResult verify_jobs_root_clean(const WorkspaceConfig& config) {
    PinnedDir jobs_root;
    const WorkspaceResult root_res = ensure_and_pin_jobs_root(config, jobs_root);
    if (!root_res.ok) {
        return root_res;
    }

    UniqueFd dup_fd(::dup(jobs_root.fd.get()));
    if (!dup_fd) {
        return fail_ws("ERR_WORKSPACE_ROOT_FAILED", "dup failed while inspecting jobs_root", errno);
    }
    DIR* dir = ::fdopendir(dup_fd.get());
    if (!dir) {
        return fail_ws("ERR_WORKSPACE_ROOT_FAILED", "fdopendir failed while inspecting jobs_root", errno);
    }
    dup_fd.release();  // owned by dir now

    struct DirGuard {
        DIR* d = nullptr;
        ~DirGuard() {
            if (d) {
                (void)::closedir(d);
            }
        }
    } guard{dir};

    errno = 0;
    while (struct dirent* ent = ::readdir(dir)) {
        const std::string_view name(ent->d_name);
        if (name == "." || name == "..") {
            continue;
        }
        return fail_ws(
            "ERR_RESIDUAL_WORKSPACE",
            "Residual entry detected in jobs_root during cleanliness verification");
    }
    if (errno != 0) {
        return fail_ws("ERR_WORKSPACE_ROOT_FAILED", "readdir failed while inspecting jobs_root", errno);
    }
    return WorkspaceResult{true, 0, "", ""};
}

WorkspaceResult create_job_workspace_tracked(
    const WorkspaceConfig& config,
    const BrokerStateStore& state_store,
    const std::string& job_id,
    std::string_view language,
    std::string_view source_bytes,
    JobWorkspaceRecord& out_record,
    WorkspaceSetupFaultStage inject_fault) {
    out_record = JobWorkspaceRecord{};

    if (!state_store.is_ready_for_admission() || !state_store.has_active_job_marker(job_id)) {
        return fail_ws(
            "ERR_MISSING_ACTIVE_MARKER",
            "Refusing workspace creation: durable active-job marker is not published");
    }
    if (!is_valid_broker_job_id(job_id) || !is_safe_single_segment(job_id)) {
        return fail_ws("ERR_INVALID_JOB_ID", "Invalid broker job_id for workspace creation");
    }

    const auto spec = language_spec_for_profile(ResourceProfileKind::AzureSmall, language);
    if (!spec.has_value()) {
        return fail_ws("ERR_UNSUPPORTED_LANGUAGE", "Unsupported language for workspace creation");
    }
    if (source_bytes.size() > kMaxSourceDecodedBytes || !is_nonempty_trimmed_utf8(source_bytes)) {
        return fail_ws("ERR_EMPTY_SOURCE_CODE", "Source code must be non-empty UTF-8 within 256 KiB");
    }

    PinnedDir jobs_root;
    const WorkspaceResult root_res = ensure_and_pin_jobs_root(config, jobs_root);
    if (!root_res.ok) {
        return root_res;
    }

    const uid_t expected_uid = config.expected_owner_uid.value_or(::geteuid());

    // Exclusive directory creation: NEVER reuse an existing job_id directory or symlink.
    // On EEXIST, out_record remains NotCreated so rollback NEVER deletes pre-existing targets.
    PinnedDir job_dir;
    const WorkspaceResult jdir_res = create_exclusive_pinned_subdir(jobs_root, job_id, kModeJobDir, expected_uid, job_dir);
    if (!jdir_res.ok) {
        return jdir_res;
    }

    // Exclusive creation succeeded -> immediately record ownership & descriptors before any subsequent step can fail.
    out_record.lifecycle = ResourceLifecycleState::Created;
    out_record.job_id = job_id;
    out_record.language = spec->language;
    out_record.source_filename = spec->source_filename;
    out_record.expected_owner_uid = expected_uid;
    out_record.jobs_root = std::move(jobs_root);
    out_record.job_dir = std::move(job_dir);

    if (inject_fault == WorkspaceSetupFaultStage::AfterJobDirCreate) {
        out_record.lifecycle = ResourceLifecycleState::PartiallyInitialized;
        return fail_ws("ERR_INJECTED_FAULT", "Injected failure after job directory creation");
    }

    out_record.lifecycle = ResourceLifecycleState::PartiallyInitialized;
    const WorkspaceResult s_res = create_exclusive_pinned_subdir(
        out_record.job_dir, "src", kModeSrcDir, expected_uid, out_record.src_dir);
    if (!s_res.ok) {
        return s_res;
    }
    if (inject_fault == WorkspaceSetupFaultStage::AfterSrcDirCreate) {
        return fail_ws("ERR_INJECTED_FAULT", "Injected failure after src/ directory creation");
    }

    const WorkspaceResult b_res = create_exclusive_pinned_subdir(
        out_record.job_dir, "build", kModeBuildDir, expected_uid, out_record.build_dir);
    if (!b_res.ok) {
        return b_res;
    }
    if (inject_fault == WorkspaceSetupFaultStage::AfterBuildDirCreate) {
        return fail_ws("ERR_INJECTED_FAULT", "Injected failure after build/ directory creation");
    }

    const WorkspaceResult m_res = create_exclusive_pinned_subdir(
        out_record.job_dir, "meta", kModeMetaDir, expected_uid, out_record.meta_dir);
    if (!m_res.ok) {
        return m_res;
    }
    if (inject_fault == WorkspaceSetupFaultStage::AfterMetaDirCreate) {
        return fail_ws("ERR_INJECTED_FAULT", "Injected failure after meta/ directory creation");
    }

    const FsResult w_res = write_pinned_exclusive_file(
        out_record.src_dir,
        spec->source_filename,
        kModeSrcFile,
        source_bytes,
        false);
    if (!w_res.ok) {
        return fail_ws(w_res.error_code, w_res.error_message, w_res.err_no);
    }
    out_record.src_file_written = true;
    if (inject_fault == WorkspaceSetupFaultStage::AfterSourceWrite) {
        return fail_ws("ERR_INJECTED_FAULT", "Injected failure after source file creation");
    }

    out_record.lifecycle = ResourceLifecycleState::FullyInitialized;
    return WorkspaceResult{true, 0, "", ""};
}

WorkspaceResult create_job_workspace(
    const WorkspaceConfig& config,
    const BrokerStateStore& state_store,
    const std::string& job_id,
    std::string_view language,
    std::string_view source_bytes,
    JobWorkspaceHandle& out_workspace) {
    out_workspace = JobWorkspaceHandle{};
    JobWorkspaceRecord rec;
    const WorkspaceResult cr = create_job_workspace_tracked(
        config, state_store, job_id, language, source_bytes, rec, WorkspaceSetupFaultStage::None);
    if (!cr.ok) {
        if (rec.has_created_resources()) {
            const WorkspaceResult rb = cleanup_job_workspace_record(
                config, rec, CleanupPreconditions{true, true});
            if (!rb.ok) {
                return fail_ws(
                    cr.error_code,
                    cr.error_message + " (rollback ALSO failed: " + rb.error_message + ")",
                    rb.err_no != 0 ? rb.err_no : cr.err_no);
            }
        }
        return cr;
    }

    out_workspace.job_id = std::move(rec.job_id);
    out_workspace.language = std::move(rec.language);
    out_workspace.source_filename = std::move(rec.source_filename);
    out_workspace.job_dir = std::move(rec.job_dir);
    out_workspace.src_dir = std::move(rec.src_dir);
    out_workspace.build_dir = std::move(rec.build_dir);
    out_workspace.meta_dir = std::move(rec.meta_dir);
    return WorkspaceResult{true, 0, "", ""};
}

namespace {

WorkspaceResult verify_compiled_artifacts_impl(
    const WorkspaceConfig& config,
    const std::string& language,
    const PinnedDir& build_dir,
    const ArtifactVerifyPreconditions& preconditions) {
    if (!preconditions.compile_terminated_and_reaped || !preconditions.cgroup_recursively_empty) {
        return fail_ws(
            "ERR_CLEANUP_PRECONDITION_UNMET",
            "Refusing artifact verification before confirmed compile termination and recursive cgroup emptiness");
    }
    if (!build_dir.valid()) {
        return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Invalid build directory descriptor for artifact check");
    }

    const auto spec = language_spec_for_profile(ResourceProfileKind::AzureSmall, language);
    if (!spec.has_value()) {
        return fail_ws("ERR_UNSUPPORTED_LANGUAGE", "Unsupported language for artifact verification");
    }
    if (!spec->requires_compile) {
        return WorkspaceResult{true, 0, "", ""};
    }

    for (const std::string& art_name : spec->expected_build_artifacts) {
        if (!is_safe_single_segment(art_name)) {
            return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Unsafe expected artifact name");
        }
        UniqueFd afd;
        const FsResult open_res = open_beneath_pinned(
            build_dir.fd.get(),
            art_name,
            O_RDONLY | O_NONBLOCK | O_CLOEXEC,
            0,
            afd);
        if (!open_res.ok) {
            return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Expected build artifact missing or unsafe: " + art_name, open_res.err_no);
        }

        struct stat st{};
        if (::fstat(afd.get(), &st) != 0) {
            return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "fstat failed on build artifact: " + art_name, errno);
        }
        if (!S_ISREG(st.st_mode)) {
            return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Build artifact is not a regular file: " + art_name);
        }
        if (st.st_dev != build_dir.dev) {
            return fail_ws("ERR_MOUNT_CROSSING", "Build artifact crosses mount boundary: " + art_name);
        }
        if (build_dir.has_mnt_id) {
            uint64_t amnt = 0;
            if (!query_fd_mnt_id(afd.get(), amnt) || amnt != build_dir.mnt_id) {
                return fail_ws("ERR_MOUNT_CROSSING", "Build artifact crosses bind-mount boundary: " + art_name);
            }
        }
        if (st.st_nlink != 1) {
            return fail_ws("ERR_HARDLINK_FORBIDDEN", "Build artifact has forbidden hard links (nlink != 1): " + art_name);
        }
        if (st.st_uid != config.expected_artifact_uid || st.st_gid != config.expected_artifact_gid) {
            return fail_ws("ERR_INVALID_PERMISSIONS",
                "Build artifact failed sandbox UID/GID ownership check (expected " +
                    std::to_string(config.expected_artifact_uid) + ":" +
                    std::to_string(config.expected_artifact_gid) + "): " + art_name);
        }
        if ((st.st_mode & (S_ISUID | S_ISGID | 0002)) != 0) {
            return fail_ws("ERR_INVALID_PERMISSIONS", "Build artifact has forbidden setuid/setgid/world-write permission bits: " + art_name);
        }
        if (st.st_size <= 0 || static_cast<uint64_t>(st.st_size) > config.max_artifact_size_bytes) {
            return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Build artifact size out of valid bounds: " + art_name);
        }
        if (language == "c" || language == "cpp") {
            if ((st.st_mode & 0111) == 0) {
                return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Compiled native binary missing executable permission");
            }
        }
    }

    // For Java, audit build/ to allow legitimate extra *.class regular files while forbidding symlinks/hardlinks/mounts/setuid.
    if (language == "java") {
        UniqueFd scan_fd;
        const FsResult s_res = openat2_strict(
            build_dir.fd.get(),
            ".",
            O_RDONLY | O_DIRECTORY | O_CLOEXEC,
            0,
            RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
            scan_fd);
        if (!s_res.ok) {
            return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Failed opening build/ directory for Java artifact audit", s_res.err_no);
        }
        DIR* dirp = ::fdopendir(scan_fd.release());
        if (!dirp) {
            return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "fdopendir failed auditing Java build artifacts");
        }
        struct DirCloser {
            DIR* d = nullptr;
            ~DirCloser() {
                if (d) ::closedir(d);
            }
        } closer{dirp};

        size_t count = 0;
        while (true) {
            errno = 0;
            struct dirent* ent = ::readdir(dirp);
            if (!ent) {
                if (errno != 0) {
                    return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "readdir failed auditing Java build directory", errno);
                }
                break;
            }
            const std::string_view name(ent->d_name);
            if (name == "." || name == "..") continue;
            if (!is_safe_single_segment(name) || ++count > 256u) {
                return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Java build directory entry unsafe or exceeds limit");
            }
            struct stat st{};
            if (::fstatat(build_dir.fd.get(), ent->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
                return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "fstatat failed auditing Java build artifact", errno);
            }
            if (!S_ISREG(st.st_mode) || st.st_dev != build_dir.dev || st.st_nlink != 1 ||
                st.st_uid != config.expected_artifact_uid || st.st_gid != config.expected_artifact_gid ||
                (st.st_mode & (S_ISUID | S_ISGID | 0002)) != 0 ||
                st.st_size <= 0 || static_cast<uint64_t>(st.st_size) > config.max_artifact_size_bytes) {
                return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Java build directory contains invalid, linked, or misowned artifact");
            }
            if (build_dir.has_mnt_id) {
                uint64_t cmnt = 0;
                if (!query_at_mnt_id(build_dir.fd.get(), ent->d_name, cmnt) || cmnt != build_dir.mnt_id) {
                    return fail_ws("ERR_MOUNT_CROSSING", "Java build artifact crossed mount boundary");
                }
            }
            const bool is_class = name.size() > 6u && name.substr(name.size() - 6u) == ".class";
            if (!is_class) {
                return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Unexpected non-class artifact in Java build directory");
            }
        }
    }

    return WorkspaceResult{true, 0, "", ""};
}

}  // namespace

WorkspaceResult verify_compiled_artifacts(
    const WorkspaceConfig& config,
    const JobWorkspaceHandle& workspace,
    const ArtifactVerifyPreconditions& preconditions) {
    if (!workspace.valid()) {
        return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Invalid workspace handle for artifact check");
    }
    return verify_compiled_artifacts_impl(config, workspace.language, workspace.build_dir, preconditions);
}

WorkspaceResult verify_compiled_artifacts(
    const WorkspaceConfig& config,
    const JobWorkspaceRecord& record,
    const ArtifactVerifyPreconditions& preconditions) {
    if (!record.is_fully_initialized()) {
        return fail_ws("ERR_ARTIFACT_VERIFICATION_FAILED", "Workspace record is not fully initialized for artifact check");
    }
    return verify_compiled_artifacts_impl(config, record.language, record.build_dir, preconditions);
}

WorkspaceResult cleanup_job_workspace_record(
    const WorkspaceConfig& config,
    JobWorkspaceRecord& record,
    const CleanupPreconditions& preconditions) {
    if (!preconditions.process_terminated_and_reaped || !preconditions.cgroup_recursively_empty) {
        return fail_ws(
            "ERR_CLEANUP_PRECONDITION_UNMET",
            "Refusing workspace cleanup before confirmed process termination and recursive cgroup emptiness");
    }
    if (record.lifecycle == ResourceLifecycleState::NotCreated ||
        record.lifecycle == ResourceLifecycleState::CleanupVerified) {
        return WorkspaceResult{true, 0, "", ""};
    }
    if (!is_valid_broker_job_id(record.job_id) || !is_safe_single_segment(record.job_id) ||
        !record.jobs_root.valid()) {
        record.lifecycle = ResourceLifecycleState::Uncertain;
        return fail_ws("ERR_INVALID_JOB_ID", "Invalid tracked workspace record for cleanup");
    }

    CleanupTracker tr;
    tr.max_depth = config.max_cleanup_depth;
    tr.max_entries = config.max_cleanup_entries;
    tr.max_retries = config.max_cleanup_retries;
    tr.deadline_mono_ms = monotonic_ms() + config.max_cleanup_duration_ms;
    tr.expected_dev = record.jobs_root.dev;
    tr.expected_mnt_id = record.jobs_root.mnt_id;
    tr.has_mnt_id = record.jobs_root.has_mnt_id;
    tr.expected_owner_uid = config.expected_owner_uid.value_or(::geteuid());

    const bool has_job_ino = record.job_dir.valid();
    const ino_t job_ino = has_job_ino ? record.job_dir.ino : 0;
    const WorkspaceResult rem = cleanup_dir_recursive_pinned(
        record.jobs_root.fd.get(), record.job_id, 0u, tr, has_job_ino, job_ino);
    if (!rem.ok) {
        record.lifecycle = ResourceLifecycleState::Uncertain;
        return rem;
    }

    struct stat check_st{};
    if (::fstatat(record.jobs_root.fd.get(), record.job_id.c_str(), &check_st, AT_SYMLINK_NOFOLLOW) == 0 ||
        errno != ENOENT) {
        record.lifecycle = ResourceLifecycleState::Uncertain;
        return fail_ws("ERR_CLEANUP_FAILED", "Tracked workspace directory still present or unverified after cleanup", errno);
    }

    record.src_dir = PinnedDir{};
    record.build_dir = PinnedDir{};
    record.meta_dir = PinnedDir{};
    record.job_dir = PinnedDir{};
    record.lifecycle = ResourceLifecycleState::CleanupVerified;
    return WorkspaceResult{true, 0, "", ""};
}

WorkspaceResult cleanup_job_workspace(
    const WorkspaceConfig& config,
    const std::string& job_id,
    const CleanupPreconditions& preconditions) {
    if (!preconditions.process_terminated_and_reaped || !preconditions.cgroup_recursively_empty) {
        return fail_ws(
            "ERR_CLEANUP_PRECONDITION_UNMET",
            "Refusing workspace cleanup before confirmed process termination and recursive cgroup emptiness");
    }
    if (!is_valid_broker_job_id(job_id) || !is_safe_single_segment(job_id)) {
        return fail_ws("ERR_INVALID_JOB_ID", "Invalid job_id for workspace cleanup");
    }

    RootPinOptions jobs_opts;
    jobs_opts.ancestor_policy = config.ancestor_policy;
    jobs_opts.expected_root_uid = config.expected_owner_uid.value_or(::geteuid());
    jobs_opts.reject_group_or_world_write_on_root = true;

    PinnedDir jobs_root;
    const FsResult r_pin = pin_trusted_root_dir(config.jobs_root, jobs_opts, jobs_root);
    if (!r_pin.ok) {
        if (r_pin.err_no == ENOENT) {
            return WorkspaceResult{true, 0, "", ""};
        }
        return fail_ws(r_pin.error_code, r_pin.error_message, r_pin.err_no);
    }

    CleanupTracker tr;
    tr.max_depth = config.max_cleanup_depth;
    tr.max_entries = config.max_cleanup_entries;
    tr.max_retries = config.max_cleanup_retries;
    tr.deadline_mono_ms = monotonic_ms() + config.max_cleanup_duration_ms;
    tr.expected_dev = jobs_root.dev;
    tr.expected_mnt_id = jobs_root.mnt_id;
    tr.has_mnt_id = jobs_root.has_mnt_id;
    tr.expected_owner_uid = config.expected_owner_uid.value_or(::geteuid());

    const WorkspaceResult rem = cleanup_dir_recursive_pinned(jobs_root.fd.get(), job_id, 0u, tr);
    if (!rem.ok) {
        return rem;
    }

    // Verify descriptor-relative removal
    struct stat check_st{};
    if (::fstatat(jobs_root.fd.get(), job_id.c_str(), &check_st, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) {
        return fail_ws("ERR_CLEANUP_FAILED", "Workspace directory still present or unverified after cleanup", errno);
    }

    return WorkspaceResult{true, 0, "", ""};
}

}  // namespace oj::broker
