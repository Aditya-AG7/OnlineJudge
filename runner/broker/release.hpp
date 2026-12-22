#ifndef ONLINEJUDGE_BROKER_RELEASE_HPP
#define ONLINEJUDGE_BROKER_RELEASE_HPP

#include "filesystem.hpp"
#include "unique_fd.hpp"

#include <optional>
#include <string>
#include <string_view>
#include <sys/types.h>
#include <unordered_map>

namespace oj::broker {

inline constexpr const char* kProductionReleasesRoot = "/opt/onlinejudge/releases";
inline constexpr size_t kMaxSeccompPolicyBytes = 1048576u;  // 1 MiB
// Accommodates real Ubuntu runner rootfs + 5 language toolchains + Node modules
// while preserving strict bounded traversal (actual payload ~30k-75k entries).
inline constexpr size_t kMaxReleaseAuditEntries = 100000u;
inline constexpr size_t kMaxReleaseAuditDepth = 24u;
inline constexpr size_t kMaxReleaseSymlinkHops = 16u;

struct ReleaseVerifyOptions {
    AncestorWritablePolicy ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
    uid_t expected_owner_uid = 0;
    bool require_broker_binary = true;
    size_t max_audit_entries = kMaxReleaseAuditEntries;
    size_t max_audit_depth = kMaxReleaseAuditDepth;
};

/**
 * Immutable verified installed release pinned once via open directory and executable
 * file descriptors. Subsequent per-job operations must use this pinned release rather
 * than re-resolving the mutable /opt/onlinejudge/current symlink.
 *
 * Phase C.3 descriptor-based execution note:
 * - nsjail_exec_fd is opened with O_CLOEXEC at verification time and preserved across
 *   per-job setup; when spawning nsjail in Phase C.3, the child pre-exec step clears
 *   FD_CLOEXEC only on the duplicated/designated exec target (or fexecve / /proc/self/fd)
 *   while all other broker descriptors keep FD_CLOEXEC so unrelated fds never leak.
 */
struct PinnedRelease {
    std::string release_id;
    std::string canonical_path;
    PinnedDir release_root;
    UniqueFd nsjail_exec_fd;
    UniqueFd broker_exec_fd;
    std::unordered_map<std::string, std::string> seccomp_policies;  // key: "compile","c","cpp","python","java","javascript"

    bool valid() const noexcept {
        return release_root.valid() && nsjail_exec_fd.valid() && !release_id.empty();
    }
};

struct ReleaseResult {
    bool ok = false;
    std::string error_code;
    std::string error_message;
};

/**
 * Pins and verifies an immutable release directory `<releases_root>/<release_id>`.
 */
ReleaseResult verify_and_pin_release(
    const std::string& releases_root,
    const std::string& release_id,
    const ReleaseVerifyOptions& opts,
    PinnedRelease& out_release);

/**
 * Resolves a release symlink (such as `/opt/onlinejudge/current`) ONCE, requires the
 * target to lie directly beneath `<expected_releases_root>/<release_id>`, and returns
 * an immutable PinnedRelease without retaining dependency on the mutable symlink.
 */
ReleaseResult resolve_symlink_and_pin_release_once(
    const std::string& symlink_path,
    const std::string& expected_releases_root,
    const ReleaseVerifyOptions& opts,
    PinnedRelease& out_release);

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_RELEASE_HPP
