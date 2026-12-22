#ifndef ONLINEJUDGE_BROKER_FILESYSTEM_HPP
#define ONLINEJUDGE_BROKER_FILESYSTEM_HPP

#include "unique_fd.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <sys/stat.h>
#include <sys/types.h>
#include <vector>

namespace oj::broker {

inline constexpr uint64_t kCgroup2SuperMagic = 0x63677270ULL;

struct FsResult {
    bool ok = false;
    int err_no = 0;
    std::string error_code;
    std::string error_message;
};

enum class ResourceLifecycleState {
    NotCreated = 0,
    Created,
    PartiallyInitialized,
    FullyInitialized,
    CleanupVerified,
    Uncertain,
};

enum class AncestorWritablePolicy {
    StrictRootOnly = 0,         // Every ancestor from '/' must have uid 0 and (mode & 0022) == 0
    AllowStickyTestTmp,         // Allows sticky '/tmp' (mode & 01000) in isolated non-root test paths
    DelegatedCgroupBoundary,    // Ancestors before boundary uid 0; boundary uid 0 or delegated_uid; descendants delegated_uid
};

struct RootPinOptions {
    AncestorWritablePolicy ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
    std::optional<uid_t> expected_root_uid;
    std::optional<uid_t> alt_expected_root_uid;  // Optional second permitted UID at root (e.g. 0 or delegated uid)
    std::optional<mode_t> required_root_mode;    // Exact (st_mode & 0777) if set
    bool reject_group_or_world_write_on_root = true;
    std::optional<uint64_t> expected_fs_magic;
    // For DelegatedCgroupBoundary: 1-based component index (1="/sys", 4="/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service")
    std::optional<size_t> delegated_boundary_depth;
    std::optional<uid_t> delegated_owner_uid;
    bool allow_sticky_tmp_ancestor = false;
};

struct PinnedDir {
    UniqueFd fd;
    dev_t dev = 0;
    ino_t ino = 0;
    uid_t uid = 0;
    mode_t mode = 0;
    uint64_t fs_type = 0;
    uint64_t mnt_id = 0;
    bool has_mnt_id = false;
    std::string resolved_path;

    bool valid() const noexcept { return fd.valid(); }
};

/**
 * Validates that a broker-generated single path segment is non-empty, contains
 * no NUL bytes, no '/', no '\\', and is not '.' or '..'.
 */
bool is_safe_single_segment(std::string_view name) noexcept;

/**
 * Validates a bounded relative subpath (1..4096 bytes) containing only
 * '/' separated safe single segments (no leading '/', no '\\', no empty
 * segments, no '.' or '..').
 */
bool is_safe_relative_subpath(std::string_view rel_path) noexcept;

/**
 * Direct Linux openat2(2) wrapper without unsafe fallback.
 * Returned descriptor always has O_CLOEXEC enforced.
 */
FsResult openat2_strict(
    int dirfd,
    const char* rel_path,
    uint64_t flags,
    uint64_t mode,
    uint64_t resolve_mask,
    UniqueFd& out_fd);

/**
 * Opens an existing entry strictly beneath a pinned directory descriptor using
 * RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV.
 */
FsResult open_beneath_pinned(
    int dirfd,
    std::string_view rel_path,
    uint64_t flags,
    uint64_t mode,
    UniqueFd& out_fd);

/**
 * Acquires a verified directory descriptor for an absolute path by stepping
 * from '/' component-by-component with openat2(RESOLVE_BENEATH |
 * RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS), validating ownership,
 * permissions, non-symlink directories at every ancestor (without blocking
 * legitimate mount transitions to reach the root), and checking fstatfs.
 */
FsResult pin_trusted_root_dir(
    const std::string& abs_path,
    const RootPinOptions& opts,
    PinnedDir& out_dir);

/**
 * Opens a direct child subdirectory beneath a pinned directory descriptor,
 * ensuring same device (no mount crossing), directory type, and optional mode/uid.
 */
FsResult open_pinned_subdir(
    const PinnedDir& parent,
    std::string_view child_name,
    PinnedDir& out_dir);

/**
 * Queries Linux mount ID (STATX_MNT_ID) to detect same-device bind mounts.
 * Returns true if kernel/statx supports STATX_MNT_ID and populated out_mnt_id.
 */
bool query_fd_mnt_id(int fd, uint64_t& out_mnt_id) noexcept;
bool query_at_mnt_id(int dirfd, const char* rel_path, uint64_t& out_mnt_id) noexcept;

/**
 * Reads a bounded regular file strictly beneath a pinned directory without
 * following symlinks, crossing mounts, or blocking on FIFOs/devices.
 */
FsResult read_pinned_regular_file(
    const PinnedDir& parent,
    std::string_view rel_path,
    size_t max_bytes,
    std::string& out_content,
    std::optional<uid_t> expected_uid = std::nullopt,
    bool forbid_hardlinks = false,
    bool forbid_group_world_write = false);

/**
 * Creates a new exclusive regular file strictly beneath a pinned directory
 * using openat2(O_WRONLY | O_CREAT | O_EXCL, RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS |
 * RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV), writes all bytes safely, and checks close.
 */
FsResult write_pinned_exclusive_file(
    const PinnedDir& parent,
    std::string_view name,
    mode_t mode,
    std::string_view content,
    bool fsync_file = true);

/**
 * Verifies stat/fstatfs properties of an already-opened descriptor.
 */
FsResult verify_fd_statfs(int fd, std::optional<uint64_t> expected_magic, uint64_t& out_magic);

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_FILESYSTEM_HPP
