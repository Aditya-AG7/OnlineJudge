#include "cgroups.hpp"

#include "filesystem.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstring>
#include <ctime>
#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/openat2.h>
#include <memory>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <unistd.h>

namespace oj::broker {

namespace {

constexpr size_t kMaxCgroupFileBytes = 8192u;
constexpr size_t kMaxCgroupLineCount = 256u;
constexpr size_t kMaxCgroupChildren = 128u;
constexpr size_t kCgroupKillPollMaxAttempts = 400u;

CgroupResult fail_cg(std::string code, std::string msg) {
    return CgroupResult{false, std::move(code), std::move(msg)};
}

std::string normalize_abs_posix(std::string s) {
    while (s.size() > 1u && s.back() == '/') {
        s.pop_back();
    }
    return s;
}

size_t count_posix_segments(std::string_view p) noexcept {
    size_t count = 0;
    size_t i = 0;
    while (i < p.size()) {
        while (i < p.size() && p[i] == '/') ++i;
        if (i >= p.size()) break;
        ++count;
        while (i < p.size() && p[i] != '/') ++i;
    }
    return count;
}

void monotonic_sleep_ms(uint32_t ms) noexcept {
    if (ms == 0u) return;
    struct timespec req{};
    req.tv_sec = static_cast<time_t>(ms / 1000u);
    req.tv_nsec = static_cast<long>((ms % 1000u) * 1000000UL);
    while (::nanosleep(&req, &req) != 0 && errno == EINTR) {}
}

uint64_t monotonic_now_ms() noexcept {
    struct timespec ts{};
    if (::clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0ULL;
    }
    return static_cast<uint64_t>(ts.tv_sec) * 1000ULL +
           static_cast<uint64_t>(ts.tv_nsec) / 1000000ULL;
}

bool parse_strict_uint64_token(std::string_view tok, uint64_t& out) noexcept {
    if (tok.empty() || tok.size() > 20u) {
        return false;
    }
    if (tok.size() > 1u && tok.front() == '0') {
        return false;
    }
    uint64_t val = 0;
    for (char ch : tok) {
        if (ch < '0' || ch > '9') {
            return false;
        }
        const uint64_t d = static_cast<uint64_t>(ch - '0');
        if (val > (kMaxSafeJsInteger - d) / 10ULL) {
            return false;
        }
        val = val * 10ULL + d;
    }
    out = val;
    return true;
}

std::string_view trim_sv(std::string_view s) noexcept {
    while (!s.empty() && (s.front() == ' ' || s.front() == '\t' || s.front() == '\r' || s.front() == '\n')) {
        s.remove_prefix(1);
    }
    while (!s.empty() && (s.back() == ' ' || s.back() == '\t' || s.back() == '\r' || s.back() == '\n')) {
        s.remove_suffix(1);
    }
    return s;
}

std::vector<std::string_view> split_ws(std::string_view s) {
    std::vector<std::string_view> out;
    size_t i = 0;
    while (i < s.size()) {
        while (i < s.size() && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r')) {
            ++i;
        }
        if (i >= s.size()) break;
        const size_t start = i;
        while (i < s.size() && s[i] != ' ' && s[i] != '\t' && s[i] != '\r') {
            ++i;
        }
        out.emplace_back(s.substr(start, i - start));
    }
    return out;
}

bool read_required_memory_events(
    const CgroupOps& ops,
    const std::string& dir,
    const char* filename,
    MemoryEventsSnapshot& out,
    std::string& err) {
    std::string raw;
    int err_no = 0;
    if (!ops.read_file(dir + "/" + filename, raw, err_no, err)) {
        return false;
    }
    return parse_memory_events_file(raw, out, err);
}

bool delta_has_oom_signal(const MemoryEventsDelta& d) noexcept {
    return d.oom > 0ULL || d.oom_kill > 0ULL || d.oom_group_kill > 0ULL;
}

bool check_baseline_ancestor(
    const CgroupOps& ops,
    const std::optional<MemoryEventsSnapshot>& baseline,
    const std::string& dir,
    const char* label,
    MemoryEventsDelta& out_delta,
    std::string& err) {
    out_delta = MemoryEventsDelta{};
    if (!baseline.has_value()) {
        err = std::string("Missing baseline memory.events.local snapshot for ") + label;
        return false;
    }
    MemoryEventsSnapshot post;
    if (!read_required_memory_events(ops, dir, "memory.events.local", post, err)) {
        err = std::string("Failed reading ") + label + " memory.events.local: " + err;
        return false;
    }
    if (!compute_memory_events_delta(*baseline, post, out_delta, err)) {
        err = std::string("Unexpected counter regression in ") + label + " memory.events.local: " + err;
        return false;
    }
    return true;
}

bool split_parent_leaf(const std::string& abs_path, std::string& parent_out, std::string& leaf_out) {
    if (abs_path.size() < 2u || abs_path.front() != '/') {
        return false;
    }
    const size_t slash = abs_path.rfind('/');
    if (slash == std::string::npos || slash + 1u >= abs_path.size()) {
        return false;
    }
    parent_out = (slash == 0u) ? "/" : abs_path.substr(0, slash);
    leaf_out = abs_path.substr(slash + 1u);
    return is_safe_single_segment(leaf_out);
}

bool validate_cgroup_rel_segments(std::string_view rel, std::string& normalized_out) {
    if (rel.empty() || rel.front() != '/') {
        return false;
    }
    if (rel.find('\0') != std::string_view::npos || rel.find('\\') != std::string_view::npos) {
        return false;
    }
    normalized_out.clear();
    if (rel == "/") {
        normalized_out = "/";
        return true;
    }
    size_t pos = 1u;
    while (pos < rel.size()) {
        const size_t next = rel.find('/', pos);
        const std::string_view seg = (next == std::string_view::npos)
            ? rel.substr(pos)
            : rel.substr(pos, next - pos);
        if (seg.empty()) {
            if (next == std::string_view::npos || next + 1u == rel.size()) break;
            return false;
        }
        if (!is_safe_single_segment(seg)) {
            return false;
        }
        normalized_out.push_back('/');
        normalized_out.append(seg);
        if (next == std::string_view::npos) break;
        pos = next + 1u;
    }
    if (normalized_out.empty()) {
        normalized_out = "/";
    }
    return true;
}

}  // namespace

namespace {

struct PinnedCgroupAnchors {
    DelegatedCgroupConfig config;
    std::string root_norm;
    std::string slice_norm;
    std::string runner_norm;
    std::string broker_norm;
    std::string daemon_norm;
    std::string jobs_norm;
    uid_t broker_uid = 0;
    size_t broker_depth = 0;

    PinnedDir root_pin;
    PinnedDir broker_pin;

    explicit PinnedCgroupAnchors(DelegatedCgroupConfig cfg)
        : config(std::move(cfg)) {
        root_norm = normalize_abs_posix(config.cgroup_root);
        slice_norm = root_norm + "/" + config.slice_rel;
        runner_norm = slice_norm + "/" + config.runner_scope_name;
        broker_norm = slice_norm + "/" + config.broker_scope_name;
        daemon_norm = broker_norm + "/" + config.daemon_subdir;
        jobs_norm = broker_norm + "/" + config.jobs_subdir;
        broker_uid = config.effective_broker_uid();
        broker_depth = count_posix_segments(broker_norm);
    }

    static bool verify_pin_alive(const PinnedDir& pin) noexcept {
        if (!pin.valid()) return false;
        struct stat st{};
        if (::fstat(pin.fd.get(), &st) != 0 || !S_ISDIR(st.st_mode)) {
            return false;
        }
        if (st.st_dev != pin.dev || st.st_ino != pin.ino) {
            return false;
        }
        if (pin.has_mnt_id) {
            uint64_t mnt = 0;
            if (!query_fd_mnt_id(pin.fd.get(), mnt) || mnt != pin.mnt_id) {
                return false;
            }
        }
        return true;
    }

    FsResult ensure_root_pinned() {
        if (verify_pin_alive(root_pin)) {
            return FsResult{true, 0, "", ""};
        }
        root_pin = PinnedDir{};
        RootPinOptions opts;
        opts.ancestor_policy = (config.ancestor_policy == AncestorWritablePolicy::AllowStickyTestTmp)
            ? AncestorWritablePolicy::AllowStickyTestTmp
            : AncestorWritablePolicy::StrictRootOnly;
        opts.expected_root_uid = 0;
        opts.expected_fs_magic = kCgroup2SuperMagic;
        opts.reject_group_or_world_write_on_root = false;
        return pin_trusted_root_dir(root_norm, opts, root_pin);
    }

    FsResult ensure_broker_pinned() {
        if (verify_pin_alive(broker_pin)) {
            return FsResult{true, 0, "", ""};
        }
        broker_pin = PinnedDir{};
        RootPinOptions opts;
        opts.ancestor_policy = AncestorWritablePolicy::DelegatedCgroupBoundary;
        opts.allow_sticky_tmp_ancestor = (config.ancestor_policy == AncestorWritablePolicy::AllowStickyTestTmp);
        opts.delegated_boundary_depth = broker_depth;
        opts.delegated_owner_uid = broker_uid;
        opts.expected_root_uid = 0;
        opts.alt_expected_root_uid = broker_uid;
        opts.expected_fs_magic = kCgroup2SuperMagic;
        opts.reject_group_or_world_write_on_root = false;
        return pin_trusted_root_dir(broker_norm, opts, broker_pin);
    }

    bool is_under_broker_boundary(std::string_view p) const noexcept {
        return p == broker_norm ||
               (p.size() > broker_norm.size() &&
                p.rfind(broker_norm, 0) == 0 &&
                p[broker_norm.size()] == '/');
    }

    bool is_under_root(std::string_view p) const noexcept {
        if (root_norm == "/") return !p.empty() && p.front() == '/';
        return p == root_norm ||
               (p.size() > root_norm.size() &&
                p.rfind(root_norm, 0) == 0 &&
                p[root_norm.size()] == '/');
    }

    FsResult open_dir_descriptor(
        const std::string& raw_path,
        bool for_mutation,
        bool require_strict_descendant_of_broker,
        UniqueFd& out_fd,
        struct stat& out_st) {
        out_fd.reset();
        std::memset(&out_st, 0, sizeof(out_st));
        const std::string path = normalize_abs_posix(raw_path);

        if (for_mutation && !is_under_broker_boundary(path)) {
            return FsResult{false, EPERM, "ERR_UNSAFE_PATH",
                "Refusing cgroup mutation outside delegated broker service boundary"};
        }
        if (require_strict_descendant_of_broker && path == broker_norm) {
            return FsResult{false, EPERM, "ERR_UNSAFE_PATH",
                "Refusing directory creation/removal on delegated broker boundary root"};
        }

        if (is_under_broker_boundary(path)) {
            const FsResult br = ensure_broker_pinned();
            if (!br.ok) return br;

            if (path == broker_norm) {
                const FsResult self_r = openat2_strict(
                    broker_pin.fd.get(),
                    ".",
                    O_RDONLY | O_DIRECTORY | O_CLOEXEC,
                    0,
                    RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
                    out_fd);
                if (!self_r.ok) return self_r;
                if (::fstat(out_fd.get(), &out_st) != 0) {
                    return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat failed on broker service cgroup"};
                }
                if (!S_ISDIR(out_st.st_mode) ||
                    (out_st.st_uid != 0 && out_st.st_uid != broker_uid) ||
                    (out_st.st_mode & 0002) != 0) {
                    out_fd.reset();
                    return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS",
                        "Broker service cgroup boundary ownership or permissions invalid"};
                }
                if (broker_pin.has_mnt_id) {
                    uint64_t mnt = 0;
                    if (!query_fd_mnt_id(out_fd.get(), mnt) || mnt != broker_pin.mnt_id) {
                        out_fd.reset();
                        return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING",
                            "Broker service cgroup crossed mount boundary"};
                    }
                }
                return FsResult{true, 0, "", ""};
            }

            const std::string_view rel(path.data() + broker_norm.size() + 1u,
                                       path.size() - broker_norm.size() - 1u);
            if (!is_safe_relative_subpath(rel)) {
                return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Unsafe cgroup relative path"};
            }

            UniqueFd cur;
            const FsResult c0 = openat2_strict(
                broker_pin.fd.get(),
                ".",
                O_RDONLY | O_DIRECTORY | O_CLOEXEC,
                0,
                RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
                cur);
            if (!c0.ok) return c0;

            size_t pos = 0;
            while (pos < rel.size()) {
                const size_t slash = rel.find('/', pos);
                const std::string seg(slash == std::string_view::npos
                    ? rel.substr(pos)
                    : rel.substr(pos, slash - pos));
                UniqueFd next_fd;
                const FsResult step = open_beneath_pinned(
                    cur.get(),
                    seg,
                    O_RDONLY | O_DIRECTORY | O_CLOEXEC,
                    0,
                    next_fd);
                if (!step.ok) return step;

                struct stat st{};
                if (::fstat(next_fd.get(), &st) != 0) {
                    return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat failed inside delegated cgroup subtree"};
                }
                if (!S_ISDIR(st.st_mode) || st.st_dev != broker_pin.dev) {
                    return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING", "Cgroup descendant crossed filesystem device"};
                }
                if (broker_pin.has_mnt_id) {
                    uint64_t mnt = 0;
                    if (!query_fd_mnt_id(next_fd.get(), mnt) || mnt != broker_pin.mnt_id) {
                        return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING", "Cgroup descendant crossed mount boundary"};
                    }
                }
                if (st.st_uid != broker_uid || (st.st_mode & 0002) != 0) {
                    return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS",
                        "Unexpected third-party owner or world-writable mode inside delegated cgroup subtree"};
                }
                cur = std::move(next_fd);
                out_st = st;
                if (slash == std::string_view::npos) break;
                pos = slash + 1u;
            }
            out_fd = std::move(cur);
            return FsResult{true, 0, "", ""};
        }

        // Read-only inspection outside broker_service must still stay pinned under cgroup_root
        if (!is_under_root(path)) {
            return FsResult{false, EPERM, "ERR_UNSAFE_PATH",
                "Refusing cgroup inspection outside configured cgroup2 mount"};
        }
        const FsResult rr = ensure_root_pinned();
        if (!rr.ok) return rr;

        if (path == root_norm) {
            const FsResult self_r = openat2_strict(
                root_pin.fd.get(),
                ".",
                O_RDONLY | O_DIRECTORY | O_CLOEXEC,
                0,
                RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
                out_fd);
            if (!self_r.ok) return self_r;
            if (::fstat(out_fd.get(), &out_st) != 0) {
                return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat failed on cgroup root"};
            }
            return FsResult{true, 0, "", ""};
        }

        const size_t prefix_len = (root_norm == "/") ? 1u : (root_norm.size() + 1u);
        const std::string_view rel(path.data() + prefix_len, path.size() - prefix_len);
        if (!is_safe_relative_subpath(rel)) {
            return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Unsafe ancestor cgroup relative path"};
        }
        UniqueFd target;
        const FsResult step = open_beneath_pinned(
            root_pin.fd.get(),
            rel,
            O_RDONLY | O_DIRECTORY | O_CLOEXEC,
            0,
            target);
        if (!step.ok) return step;
        if (::fstat(target.get(), &out_st) != 0) {
            return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat failed on ancestor cgroup"};
        }
        if (!S_ISDIR(out_st.st_mode) || out_st.st_dev != root_pin.dev || out_st.st_uid != 0 ||
            (out_st.st_mode & 0022) != 0) {
            return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS",
                "Read-only ancestor/slice cgroup failed root ownership or mode validation"};
        }
        if (root_pin.has_mnt_id) {
            uint64_t mnt = 0;
            if (!query_fd_mnt_id(target.get(), mnt) || mnt != root_pin.mnt_id) {
                return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING", "Ancestor cgroup crossed mount boundary"};
            }
        }
        out_fd = std::move(target);
        return FsResult{true, 0, "", ""};
    }
};

}  // namespace

CgroupOps default_cgroup_ops() {
    return default_cgroup_ops(DelegatedCgroupConfig{});
}

CgroupOps default_cgroup_ops(const DelegatedCgroupConfig& config) {
    auto anchors = std::make_shared<PinnedCgroupAnchors>(config);
    CgroupOps ops;

    ops.stat_dir = [anchors](const std::string& path, bool& exists_out, bool& is_dir_out, uint64_t& dev_out, uint64_t& ino_out, std::string& err) {
        exists_out = false;
        is_dir_out = false;
        dev_out = 0;
        ino_out = 0;
        UniqueFd fd;
        struct stat st{};
        const FsResult r = anchors->open_dir_descriptor(path, false, false, fd, st);
        if (!r.ok) {
            if (r.err_no == ENOENT) {
                return true;
            }
            if (r.err_no == ENOTDIR) {
                exists_out = true;
                is_dir_out = false;
                return true;
            }
            err = r.error_message;
            return false;
        }
        exists_out = true;
        is_dir_out = true;
        dev_out = static_cast<uint64_t>(st.st_dev);
        ino_out = static_cast<uint64_t>(st.st_ino);
        return true;
    };

    ops.mkdir_p_single = [anchors](const std::string& path, std::string& err) {
        std::string parent, leaf;
        if (!split_parent_leaf(path, parent, leaf)) {
            err = "Invalid single cgroup directory path";
            return false;
        }
        const std::string norm_path = normalize_abs_posix(path);
        if (!anchors->is_under_broker_boundary(norm_path) || norm_path == anchors->broker_norm) {
            err = "Refusing mkdir outside delegated broker subtree";
            return false;
        }
        UniqueFd pfd;
        struct stat pst{};
        const FsResult pr = anchors->open_dir_descriptor(parent, true, false, pfd, pst);
        if (!pr.ok) {
            err = pr.error_message;
            return false;
        }
        if (::mkdirat(pfd.get(), leaf.c_str(), 0755) != 0) {
            err = std::string("mkdirat failed for cgroup directory: ") + std::strerror(errno);
            return false;
        }
        return true;
    };

    ops.rmdir_dir = [anchors](const std::string& path, std::string& err) {
        std::string parent, leaf;
        if (!split_parent_leaf(path, parent, leaf)) {
            err = "Invalid cgroup directory path for rmdir";
            return false;
        }
        const std::string norm_path = normalize_abs_posix(path);
        if (!anchors->is_under_broker_boundary(norm_path) || norm_path == anchors->broker_norm) {
            err = "Refusing rmdir outside delegated broker subtree";
            return false;
        }
        UniqueFd pfd;
        struct stat pst{};
        const FsResult pr = anchors->open_dir_descriptor(parent, true, false, pfd, pst);
        if (!pr.ok) {
            err = pr.error_message;
            return false;
        }
        if (::unlinkat(pfd.get(), leaf.c_str(), AT_REMOVEDIR) != 0) {
            err = std::string("unlinkat(AT_REMOVEDIR) failed: ") + std::strerror(errno);
            return false;
        }
        return true;
    };

    ops.list_subdirs = [anchors](const std::string& dir_path, std::vector<std::string>& names_out, std::string& err) {
        names_out.clear();
        UniqueFd dfd;
        struct stat dst{};
        const FsResult dr = anchors->open_dir_descriptor(dir_path, false, false, dfd, dst);
        if (!dr.ok) {
            err = dr.error_message;
            return false;
        }
        UniqueFd scan_fd;
        const FsResult op = openat2_strict(
            dfd.get(),
            ".",
            O_RDONLY | O_DIRECTORY | O_CLOEXEC,
            0,
            RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
            scan_fd);
        if (!op.ok) {
            err = op.error_message;
            return false;
        }
        DIR* dirp = ::fdopendir(scan_fd.release());
        if (!dirp) {
            err = "fdopendir failed listing cgroup subdirs";
            return false;
        }
        struct DirCloser {
            DIR* d = nullptr;
            ~DirCloser() {
                if (d) ::closedir(d);
            }
        } closer{dirp};
        errno = 0;
        while (struct dirent* ent = ::readdir(dirp)) {
            const std::string_view name(ent->d_name);
            if (name == "." || name == "..") continue;
            struct stat st{};
            if (::fstatat(dfd.get(), ent->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
                err = "fstatat failed listing cgroup dir";
                return false;
            }
            if (S_ISDIR(st.st_mode)) {
                if (names_out.size() >= kMaxCgroupChildren) {
                    err = "Exceeded bounded cgroup subdir scan limit";
                    return false;
                }
                names_out.emplace_back(name);
            }
        }
        if (errno != 0) {
            err = "readdir failed listing cgroup dir";
            return false;
        }
        return true;
    };

    ops.read_file = [anchors](const std::string& file_path, std::string& content_out, int& err_no, std::string& err) {
        content_out.clear();
        err_no = 0;
        std::string parent, leaf;
        if (!split_parent_leaf(file_path, parent, leaf)) {
            err_no = EINVAL;
            err = "Invalid cgroup file path";
            return false;
        }
        UniqueFd pfd;
        struct stat pst{};
        const FsResult pr = anchors->open_dir_descriptor(parent, false, false, pfd, pst);
        if (!pr.ok) {
            err_no = (pr.err_no != 0) ? pr.err_no : EIO;
            err = pr.error_message;
            return false;
        }
        PinnedDir pdir;
        pdir.fd = std::move(pfd);
        pdir.dev = pst.st_dev;
        pdir.ino = pst.st_ino;
        pdir.has_mnt_id = query_fd_mnt_id(pdir.fd.get(), pdir.mnt_id);
        const FsResult rf = read_pinned_regular_file(pdir, leaf, kMaxCgroupFileBytes, content_out);
        if (!rf.ok) {
            err_no = rf.err_no;
            err = rf.error_message;
            return false;
        }
        return true;
    };

    ops.write_file = [anchors](const std::string& file_path, const std::string& content, std::string& err) {
        std::string parent, leaf;
        if (!split_parent_leaf(file_path, parent, leaf)) {
            err = "Invalid cgroup control file path";
            return false;
        }
        UniqueFd pfd;
        struct stat pst{};
        const FsResult pr = anchors->open_dir_descriptor(parent, true, false, pfd, pst);
        if (!pr.ok) {
            err = pr.error_message;
            return false;
        }
        UniqueFd fd;
        const FsResult op = open_beneath_pinned(pfd.get(), leaf, O_WRONLY | O_CLOEXEC, 0, fd);
        if (!op.ok) {
            err = op.error_message;
            return false;
        }
        struct stat st{};
        if (::fstat(fd.get(), &st) != 0 || !S_ISREG(st.st_mode) || st.st_dev != pst.st_dev) {
            err = "Cgroup control file failed fstat check";
            return false;
        }
        uint64_t pmnt = 0;
        uint64_t fmnt = 0;
        if (query_fd_mnt_id(pfd.get(), pmnt) && query_fd_mnt_id(fd.get(), fmnt) && pmnt != fmnt) {
            err = "Cgroup control file crossed mount boundary";
            return false;
        }
        size_t off = 0;
        while (off < content.size()) {
            const ssize_t n = ::write(fd.get(), content.data() + off, content.size() - off);
            if (n < 0) {
                if (errno == EINTR) continue;
                err = std::string("write failed to cgroup control file: ") + std::strerror(errno);
                return false;
            }
            if (n == 0) {
                err = "Zero-byte write to cgroup control file";
                return false;
            }
            off += static_cast<size_t>(n);
        }
        const int raw = fd.release();
        if (::close(raw) != 0) {
            err = std::string("close failed after writing cgroup control file: ") + std::strerror(errno);
            return false;
        }
        return true;
    };

    ops.read_self_cgroup = [](std::string& rel_cgroup_out, std::string& err) {
        rel_cgroup_out.clear();
        UniqueFd fd(::open("/proc/self/cgroup", O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
        if (!fd) {
            err = "Unable to open /proc/self/cgroup";
            return false;
        }
        std::string raw;
        std::array<char, 4096> buf{};
        while (true) {
            const ssize_t n = ::read(fd.get(), buf.data(), buf.size());
            if (n < 0) {
                if (errno == EINTR) continue;
                err = "Failed reading /proc/self/cgroup";
                return false;
            }
            if (n == 0) break;
            if (raw.size() + static_cast<size_t>(n) > kMaxCgroupFileBytes) {
                err = "/proc/self/cgroup exceeded read limit";
                return false;
            }
            raw.append(buf.data(), static_cast<size_t>(n));
        }
        size_t pos = 0;
        while (pos < raw.size()) {
            const size_t nl = raw.find('\n', pos);
            const std::string_view line = (nl == std::string::npos)
                ? std::string_view(raw).substr(pos)
                : std::string_view(raw).substr(pos, nl - pos);
            const std::string_view trimmed = trim_sv(line);
            if (trimmed.rfind("0::", 0) == 0) {
                rel_cgroup_out = trimmed.size() == 3u ? "/" : std::string(trimmed.substr(3));
                return true;
            }
            if (nl == std::string::npos) break;
            pos = nl + 1u;
        }
        err = "No unified cgroup v2 entry (0::...) found in /proc/self/cgroup";
        return false;
    };

    ops.verify_cgroup2_fs = [anchors](const std::string& mount_root, std::string& err) {
        const std::string norm = normalize_abs_posix(mount_root);
        if (norm == anchors->root_norm) {
            const FsResult r = anchors->ensure_root_pinned();
            if (!r.ok) {
                err = r.error_message;
                return false;
            }
            return true;
        }
        RootPinOptions opts;
        opts.ancestor_policy = (anchors->config.ancestor_policy == AncestorWritablePolicy::AllowStickyTestTmp)
            ? AncestorWritablePolicy::AllowStickyTestTmp
            : AncestorWritablePolicy::StrictRootOnly;
        opts.expected_root_uid = 0;
        opts.expected_fs_magic = kCgroup2SuperMagic;
        opts.reject_group_or_world_write_on_root = false;
        PinnedDir pd;
        const FsResult r = pin_trusted_root_dir(norm, opts, pd);
        if (!r.ok) {
            err = r.error_message;
            return false;
        }
        return true;
    };

    return ops;
}

bool parse_cgroup_events_populated(std::string_view raw, bool& out_populated, std::string& err) {
    out_populated = false;
    if (raw.size() > kMaxCgroupFileBytes) {
        err = "cgroup.events exceeds read cap";
        return false;
    }
    bool saw_populated = false;
    size_t lines = 0;
    size_t pos = 0;
    while (pos < raw.size()) {
        const size_t nl = raw.find('\n', pos);
        const std::string_view line = trim_sv(
            nl == std::string::npos ? raw.substr(pos) : raw.substr(pos, nl - pos));
        if (!line.empty()) {
            if (++lines > kMaxCgroupLineCount) {
                err = "cgroup.events exceeds line limit";
                return false;
            }
            const auto parts = split_ws(line);
            if (parts.size() != 2u) {
                err = "Malformed line in cgroup.events";
                return false;
            }
            uint64_t val = 0;
            if (!parse_strict_uint64_token(parts[1], val)) {
                err = "Invalid integer in cgroup.events";
                return false;
            }
            if (parts[0] == "populated") {
                if (saw_populated || (val != 0ULL && val != 1ULL)) {
                    err = "Duplicate or invalid populated field in cgroup.events";
                    return false;
                }
                saw_populated = true;
                out_populated = (val == 1ULL);
            }
        }
        if (nl == std::string::npos) break;
        pos = nl + 1u;
    }
    if (!saw_populated) {
        err = "Missing populated key in cgroup.events";
        return false;
    }
    return true;
}

bool parse_cgroup_procs_pids(std::string_view raw, std::vector<int64_t>& out_pids, std::string& err) {
    out_pids.clear();
    if (raw.size() > kMaxCgroupFileBytes) {
        err = "cgroup.procs exceeds read cap";
        return false;
    }
    size_t pos = 0;
    while (pos < raw.size()) {
        const size_t nl = raw.find('\n', pos);
        const std::string_view line = trim_sv(
            nl == std::string::npos ? raw.substr(pos) : raw.substr(pos, nl - pos));
        if (!line.empty()) {
            uint64_t pid = 0;
            if (!parse_strict_uint64_token(line, pid) || pid == 0ULL || pid > 4194304ULL) {
                err = "Malformed or out-of-range PID in cgroup.procs";
                return false;
            }
            if (out_pids.size() >= kMaxCgroupLineCount) {
                err = "Too many PID entries in cgroup.procs";
                return false;
            }
            out_pids.push_back(static_cast<int64_t>(pid));
        }
        if (nl == std::string::npos) break;
        pos = nl + 1u;
    }
    return true;
}

bool parse_cgroup_controllers_list(std::string_view raw, std::vector<std::string>& out_controllers, std::string& err) {
    out_controllers.clear();
    if (raw.size() > kMaxCgroupFileBytes) {
        err = "cgroup controllers file exceeds cap";
        return false;
    }
    const auto parts = split_ws(trim_sv(raw));
    if (parts.size() > 64u) {
        err = "Excessive controller count";
        return false;
    }
    for (const auto p : parts) {
        if (p.empty() || p.size() > 32u) {
            err = "Invalid controller token";
            return false;
        }
        for (char c : p) {
            if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) {
                err = "Invalid character in controller name";
                return false;
            }
        }
        out_controllers.emplace_back(p);
    }
    return true;
}

bool parse_memory_events_file(std::string_view raw, MemoryEventsSnapshot& out, std::string& err) {
    out = MemoryEventsSnapshot{};
    if (raw.size() > kMaxCgroupFileBytes) {
        err = "memory.events exceeds read cap";
        return false;
    }
    bool saw_low = false, saw_high = false, saw_max = false, saw_oom = false, saw_oom_kill = false, saw_group = false;
    size_t lines = 0;
    size_t pos = 0;
    while (pos < raw.size()) {
        const size_t nl = raw.find('\n', pos);
        const std::string_view line = trim_sv(
            nl == std::string::npos ? raw.substr(pos) : raw.substr(pos, nl - pos));
        if (!line.empty()) {
            if (++lines > kMaxCgroupLineCount) {
                err = "memory.events exceeds line cap";
                return false;
            }
            const auto parts = split_ws(line);
            if (parts.size() != 2u) {
                err = "Malformed line in memory.events";
                return false;
            }
            uint64_t val = 0;
            if (!parse_strict_uint64_token(parts[1], val)) {
                err = "Invalid or overflowing counter in memory.events";
                return false;
            }
            const auto k = parts[0];
            if (k == "low") {
                if (saw_low) { err = "Duplicate key low in memory.events"; return false; }
                saw_low = true;
                out.low = val;
            } else if (k == "high") {
                if (saw_high) { err = "Duplicate key high in memory.events"; return false; }
                saw_high = true;
                out.high = val;
            } else if (k == "max") {
                if (saw_max) { err = "Duplicate key max in memory.events"; return false; }
                saw_max = true;
                out.max = val;
            } else if (k == "oom") {
                if (saw_oom) { err = "Duplicate key oom in memory.events"; return false; }
                saw_oom = true;
                out.oom = val;
            } else if (k == "oom_kill") {
                if (saw_oom_kill) { err = "Duplicate key oom_kill in memory.events"; return false; }
                saw_oom_kill = true;
                out.oom_kill = val;
            } else if (k == "oom_group_kill") {
                if (saw_group) { err = "Duplicate key oom_group_kill in memory.events"; return false; }
                saw_group = true;
                out.has_oom_group_kill = true;
                out.oom_group_kill = val;
            }
            // Extra kernel telemetry keys (e.g. oom_lock) are permitted without interpretation as required evidence
        }
        if (nl == std::string::npos) break;
        pos = nl + 1u;
    }
    if (!saw_oom || !saw_oom_kill) {
        err = "Missing required oom or oom_kill key in memory.events";
        return false;
    }
    return true;
}

bool parse_cgroup_limit_or_max(std::string_view raw, bool& out_is_max, uint64_t& out_val, std::string& err) {
    out_is_max = false;
    out_val = 0;
    const std::string_view t = trim_sv(raw);
    if (t.empty()) {
        err = "Empty cgroup limit file";
        return false;
    }
    if (t == "max") {
        out_is_max = true;
        return true;
    }
    if (!parse_strict_uint64_token(t, out_val)) {
        err = "Malformed or overflowing integer in cgroup limit file";
        return false;
    }
    return true;
}

bool parse_cgroup_uint64(std::string_view raw, uint64_t& out_val, std::string& err) {
    bool is_max = false;
    if (!parse_cgroup_limit_or_max(raw, is_max, out_val, err) || is_max) {
        err = "Expected integer cgroup telemetry value";
        return false;
    }
    return true;
}

bool parse_cpu_max_file(std::string_view raw, bool& out_is_max, uint64_t& out_quota, uint64_t& out_period, std::string& err) {
    out_is_max = false;
    out_quota = 0;
    out_period = 0;
    const std::string_view t = trim_sv(raw);
    const auto parts = split_ws(t);
    if (parts.size() != 2u) {
        err = "Malformed cpu.max file (expected two tokens)";
        return false;
    }
    if (!parse_strict_uint64_token(parts[1], out_period) || out_period == 0ULL) {
        err = "Invalid period in cpu.max";
        return false;
    }
    if (parts[0] == "max") {
        out_is_max = true;
        return true;
    }
    if (!parse_strict_uint64_token(parts[0], out_quota) || out_quota == 0ULL) {
        err = "Invalid quota in cpu.max";
        return false;
    }
    return true;
}

uid_t DelegatedCgroupConfig::effective_broker_uid() const noexcept {
    return use_current_euid ? ::geteuid() : expected_broker_uid;
}

namespace {

bool is_valid_diag_slice_name(std::string_view s) noexcept {
    constexpr std::string_view kPrefix = "oj_compat_";
    constexpr std::string_view kSuffix = ".slice";
    if (s.size() <= kPrefix.size() + kSuffix.size() || s.size() > 64u) {
        return false;
    }
    if (s.substr(0, kPrefix.size()) != kPrefix ||
        s.substr(s.size() - kSuffix.size()) != kSuffix) {
        return false;
    }
    const std::string_view mid = s.substr(kPrefix.size(), s.size() - kPrefix.size() - kSuffix.size());
    for (char c : mid) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || c == '_';
        if (!ok) return false;
    }
    return true;
}

bool is_valid_diag_service_name(std::string_view s) noexcept {
    constexpr std::string_view kPrefix1 = "oj_compat_";
    constexpr std::string_view kPrefix2 = "oj-compat-";
    constexpr std::string_view kSuffix = ".service";
    if (s.size() <= kPrefix1.size() + kSuffix.size() || s.size() > 80u) {
        return false;
    }
    if (s.substr(s.size() - kSuffix.size()) != kSuffix) {
        return false;
    }
    if (s.substr(0, kPrefix1.size()) != kPrefix1 && s.substr(0, kPrefix2.size()) != kPrefix2) {
        return false;
    }
    if (s == kProductionBrokerServiceScope || s == kProductionRunnerServiceScope) {
        return false;
    }
    const std::string_view mid = s.substr(kPrefix1.size(), s.size() - kPrefix1.size() - kSuffix.size());
    for (char c : mid) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || c == '_' || c == '-';
        if (!ok) return false;
    }
    return true;
}

}  // namespace

bool configure_diagnostic_cgroup_hierarchy(
    DelegatedCgroupConfig& config,
    std::string_view slice_name,
    std::string_view broker_service_name,
    std::string_view runner_service_name,
    std::string& err_out) {
    if (!is_valid_diag_slice_name(slice_name) || slice_name == kProductionSlicePath) {
        err_out = "Invalid diagnostic slice name; must match oj_compat_<id>.slice without '-' or '/'";
        return false;
    }
    if (!is_valid_diag_service_name(broker_service_name)) {
        err_out = "Invalid diagnostic broker service name";
        return false;
    }
    if (!is_valid_diag_service_name(runner_service_name)) {
        err_out = "Invalid diagnostic runner service name";
        return false;
    }
    if (broker_service_name == runner_service_name) {
        err_out = "Diagnostic broker and runner service names must be distinct";
        return false;
    }
    config.slice_rel = std::string(slice_name);
    config.broker_scope_name = std::string(broker_service_name);
    config.runner_scope_name = std::string(runner_service_name);
    config.diagnostic_mode = true;
    err_out.clear();
    return true;
}

bool compute_memory_events_delta(
    const MemoryEventsSnapshot& pre,
    const MemoryEventsSnapshot& post,
    MemoryEventsDelta& out_delta,
    std::string& err) {
    out_delta = MemoryEventsDelta{};
    if (pre.has_oom_group_kill && !post.has_oom_group_kill) {
        err = "oom_group_kill field disappeared between pre and post telemetry snapshots";
        return false;
    }
    if (post.low < pre.low || post.high < pre.high || post.max < pre.max ||
        post.oom < pre.oom || post.oom_kill < pre.oom_kill ||
        post.oom_group_kill < pre.oom_group_kill) {
        err = "Counter regression detected in memory.events telemetry";
        return false;
    }
    out_delta.low = post.low - pre.low;
    out_delta.high = post.high - pre.high;
    out_delta.max = post.max - pre.max;
    out_delta.oom = post.oom - pre.oom;
    out_delta.oom_kill = post.oom_kill - pre.oom_kill;
    out_delta.oom_group_kill = post.oom_group_kill - pre.oom_group_kill;
    out_delta.has_oom_group_kill = post.has_oom_group_kill;
    return true;
}

bool is_valid_nsjail_leaf_name(std::string_view name) noexcept {
    constexpr std::string_view kPrefix = "NSJAIL.";
    if (name.size() <= kPrefix.size() || name.size() > 24u || name.rfind(kPrefix, 0) != 0) {
        return false;
    }
    const std::string_view pid_part = name.substr(kPrefix.size());
    if (pid_part.empty() || pid_part.front() == '0') {
        return false;
    }
    for (char c : pid_part) {
        if (c < '0' || c > '9') return false;
    }
    return true;
}

bool validate_phase_limits_for_profile(
    std::string_view profile_name,
    RunPhaseKind phase,
    const PhaseResourceLimits& limits,
    std::string& err_msg) {
    const auto prof = parse_resource_profile(profile_name);
    if (!prof.has_value() || !is_production_supported_profile(*prof)) {
        err_msg = "Only azure-small profile is permitted for broker cgroup enforcement";
        return false;
    }
    const auto& az = azure_small_profile();
    const uint64_t mem_ceil = az.compile_limits.memory_bytes;  // 288 MiB
    const uint32_t pid_ceil = (phase == RunPhaseKind::Compile) ? az.compile_limits.pids_max : 30u;
    const uint32_t dl_ceil = (phase == RunPhaseKind::Compile) ? az.compile_limits.deadline_ms : 10000u;

    if (limits.memory_bytes == 0ULL || limits.memory_bytes > mem_ceil) {
        err_msg = "Phase memory_bytes outside allowed azure-small bounds";
        return false;
    }
    if (limits.pids_max == 0u || limits.pids_max > pid_ceil) {
        err_msg = "Phase pids_max outside allowed azure-small bounds";
        return false;
    }
    if (limits.cpu_ms_per_sec == 0u || limits.cpu_ms_per_sec > az.compile_limits.cpu_ms_per_sec) {
        err_msg = "Phase cpu_ms_per_sec outside allowed azure-small bounds";
        return false;
    }
    if (limits.deadline_ms == 0u || limits.deadline_ms > dl_ceil) {
        err_msg = "Phase deadline_ms outside allowed azure-small bounds";
        return false;
    }
    return true;
}

std::optional<std::string> format_phase_cgroup_name(
    const std::string& job_id,
    RunPhaseKind phase,
    uint32_t phase_index) {
    if (!is_valid_broker_job_id(job_id)) {
        return std::nullopt;
    }
    if (phase == RunPhaseKind::Compile) {
        return job_id + "-c";
    }
    if (phase_index > kMaxExecutionPhaseIndex) {
        return std::nullopt;
    }
    return job_id + "-e-" + std::to_string(phase_index);
}

CgroupManager::CgroupManager(DelegatedCgroupConfig config)
    : CgroupManager(config, default_cgroup_ops(config)) {}

CgroupManager::CgroupManager(DelegatedCgroupConfig config, CgroupOps ops)
    : config_(std::move(config)), ops_(std::move(ops)) {
    const std::string root = normalize_abs_posix(config_.cgroup_root);
    slice_path_ = root + "/" + config_.slice_rel;
    runner_scope_path_ = slice_path_ + "/" + config_.runner_scope_name;
    broker_service_path_ = slice_path_ + "/" + config_.broker_scope_name;
    daemon_path_ = broker_service_path_ + "/" + config_.daemon_subdir;
    jobs_parent_path_ = broker_service_path_ + "/" + config_.jobs_subdir;
}

CgroupResult CgroupManager::check_slice_limits_readonly() const {
    const auto& slice = azure_small_profile().slice_cgroup;
    std::string raw, err;
    int err_no = 0;

    auto read_val = [&](const char* file, uint64_t expected, bool allow_max = false) -> CgroupResult {
        if (!ops_.read_file(slice_path_ + "/" + file, raw, err_no, err)) {
            return fail_cg("CGROUP_SLICE_VERIFY_FAILED", std::string("Failed reading onlinejudge.slice/") + file + ": " + err);
        }
        bool is_max = false;
        uint64_t actual = 0;
        if (!parse_cgroup_limit_or_max(raw, is_max, actual, err)) {
            return fail_cg("CGROUP_SLICE_VERIFY_FAILED", std::string("Malformed onlinejudge.slice/") + file + ": " + err);
        }
        if ((is_max && !allow_max) || actual != expected) {
            return fail_cg("CGROUP_SLICE_LIMIT_MISMATCH", std::string("onlinejudge.slice/") + file + " does not match azure-small expectation");
        }
        return CgroupResult{true, "", ""};
    };

    auto r1 = read_val("memory.high", slice.memory_high_bytes);
    if (!r1.ok) return r1;
    auto r2 = read_val("memory.max", slice.memory_max_bytes);
    if (!r2.ok) return r2;
    auto r3 = read_val("memory.swap.max", slice.memory_swap_max_bytes);
    if (!r3.ok) return r3;
    auto r4 = read_val("pids.max", slice.pids_max);
    if (!r4.ok) return r4;

    if (!ops_.read_file(slice_path_ + "/cpu.max", raw, err_no, err)) {
        return fail_cg("CGROUP_SLICE_VERIFY_FAILED", "Failed reading onlinejudge.slice/cpu.max: " + err);
    }
    bool cpu_is_max = false;
    uint64_t q = 0, p = 0;
    if (!parse_cpu_max_file(raw, cpu_is_max, q, p, err) || cpu_is_max ||
        q != slice.cpu_quota_us || p != slice.cpu_period_us) {
        return fail_cg("CGROUP_SLICE_LIMIT_MISMATCH", "onlinejudge.slice/cpu.max does not match 125000 100000");
    }

    MemoryEventsSnapshot slice_ev;
    if (!read_required_memory_events(ops_, slice_path_, "memory.events.local", slice_ev, err)) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Failed reading onlinejudge.slice/memory.events.local: " + err);
    }

    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::check_aggregate_limits_readonly() const {
    const auto& agg = azure_small_profile().aggregate_cgroup;
    std::string raw, err;
    int err_no = 0;

    auto verify_int = [&](const char* file, uint64_t expected) -> CgroupResult {
        if (!ops_.read_file(jobs_parent_path_ + "/" + file, raw, err_no, err)) {
            return fail_cg("CGROUP_LIMIT_VERIFY_FAILED", std::string("Failed reading oj-jobs/") + file + ": " + err);
        }
        bool is_max = false;
        uint64_t val = 0;
        if (!parse_cgroup_limit_or_max(raw, is_max, val, err) || is_max || val != expected) {
            return fail_cg("CGROUP_LIMIT_VERIFY_FAILED", std::string("oj-jobs/") + file + " mismatch");
        }
        return CgroupResult{true, "", ""};
    };

    auto a1 = verify_int("memory.max", agg.memory_max_bytes);
    if (!a1.ok) return a1;
    auto a2 = verify_int("memory.swap.max", agg.memory_swap_max_bytes);
    if (!a2.ok) return a2;
    auto a3 = verify_int("pids.max", agg.pids_max);
    if (!a3.ok) return a3;
    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::check_runner_scope_invariant(bool allow_absent_during_startup) {
    bool exists = false, is_dir = false;
    uint64_t dev = 0, ino = 0;
    std::string err;
    if (!ops_.stat_dir(runner_scope_path_, exists, is_dir, dev, ino, err)) {
        return fail_cg("CGROUP_RUNNER_SCOPE_UNREADABLE", "Failed inspecting HTTP runner scope: " + err);
    }
    if (!exists) {
        if (runner_scope_seen_active_) {
            return fail_cg("CGROUP_RUNNER_SCOPE_DISAPPEARED", "HTTP runner cgroup unexpectedly disappeared after activation");
        }
        if (allow_absent_during_startup) {
            return CgroupResult{true, "", ""};
        }
        return fail_cg("CGROUP_RUNNER_SCOPE_ABSENT", "HTTP runner cgroup is not present; execution admission blocked");
    }
    if (!is_dir) {
        return fail_cg("CGROUP_RUNNER_SCOPE_INVALID", "HTTP runner cgroup path is not a directory");
    }

    if (runner_scope_seen_active_ && (dev != runner_scope_dev_ || ino != runner_scope_ino_)) {
        return fail_cg("CGROUP_RUNNER_SCOPE_RECREATED", "HTTP runner cgroup inode changed after activation; reinitialization required");
    }

    // Verify required baseline telemetry file on HTTP runner scope
    MemoryEventsSnapshot runner_ev;
    if (!read_required_memory_events(ops_, runner_scope_path_, "memory.events.local", runner_ev, err)) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Failed establishing HTTP runner scope telemetry baseline: " + err);
    }

    runner_scope_seen_active_ = true;
    runner_scope_dev_ = dev;
    runner_scope_ino_ = ino;
    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::initialize_hierarchy(bool initialize_aggregate_limits) {
    if (active_phase_.has_value()) {
        return fail_cg("ERR_PHASE_ALREADY_ACTIVE",
            "Refusing cgroup hierarchy reinitialization while an active phase exists");
    }
    if (session_active_) {
        return fail_cg("ERR_STATE_ALREADY_OPEN",
            "Refusing cgroup hierarchy reinitialization during an active broker session");
    }
    initialized_ = false;
    daemon_dev_ = 0;
    daemon_ino_ = 0;
    jobs_dev_ = 0;
    jobs_ino_ = 0;

    const auto prof = parse_resource_profile(config_.profile_name);
    if (!prof.has_value() || !is_production_supported_profile(*prof)) {
        return fail_cg("ERR_UNSUPPORTED_PROFILE", "Cgroup manager only supports azure-small profile");
    }
    if (!is_safe_single_segment(config_.slice_rel) ||
        !is_safe_single_segment(config_.runner_scope_name) ||
        !is_safe_single_segment(config_.broker_scope_name) ||
        !is_safe_single_segment(config_.daemon_subdir) ||
        !is_safe_single_segment(config_.jobs_subdir)) {
        return fail_cg("ERR_UNSAFE_PATH", "Invalid cgroup hierarchy configuration segment");
    }

    if (config_.diagnostic_mode) {
        DelegatedCgroupConfig check_cfg = config_;
        std::string diag_err;
        if (!configure_diagnostic_cgroup_hierarchy(
                check_cfg,
                config_.slice_rel,
                config_.broker_scope_name,
                config_.runner_scope_name,
                diag_err)) {
            return fail_cg("ERR_UNSAFE_PATH", "Invalid diagnostic cgroup configuration: " + diag_err);
        }
    } else {
        if (config_.slice_rel != kProductionSlicePath ||
            config_.broker_scope_name != kProductionBrokerServiceScope ||
            config_.runner_scope_name != kProductionRunnerServiceScope) {
            return fail_cg("ERR_UNSAFE_PATH",
                "Non-diagnostic mode must use production cgroup hierarchy paths");
        }
    }

    std::string err;
    if (!ops_.verify_cgroup2_fs(config_.cgroup_root, err)) {
        return fail_cg("CGROUP_V2_UNAVAILABLE", "cgroup v2 filesystem verification failed: " + err);
    }

    // Verify process self cgroup lies inside delegated onlinejudge.slice/onlinejudge-broker.service
    std::string raw_self, self_rel;
    if (!ops_.read_self_cgroup(raw_self, err) || !validate_cgroup_rel_segments(raw_self, self_rel)) {
        return fail_cg("CGROUP_SELF_INVALID", "Invalid /proc/self/cgroup unified entry: " + err);
    }
    const std::string expected_service_rel = "/" + config_.slice_rel + "/" + config_.broker_scope_name;
    const std::string expected_daemon_rel = expected_service_rel + "/" + config_.daemon_subdir;
    if (self_rel != expected_service_rel && self_rel != expected_daemon_rel) {
        return fail_cg("CGROUP_OUTSIDE_DELEGATED_SUBTREE", "Process cgroup is outside delegated broker service subtree: " + self_rel);
    }

    // Verify shared onlinejudge.slice limits (read-only)
    const CgroupResult slice_ok = check_slice_limits_readonly();
    if (!slice_ok.ok) {
        return slice_ok;
    }

    // Inspect HTTP runner scope (allow absent only during initial startup if configured)
    const CgroupResult runner_ok = check_runner_scope_invariant(config_.allow_startup_without_runner_scope);
    if (!runner_ok.ok) {
        return runner_ok;
    }

    // Inspect broker service subtree: verify required controllers and reject unknown residual subtrees
    std::string ctrl_raw;
    int err_no = 0;
    if (!ops_.read_file(broker_service_path_ + "/cgroup.controllers", ctrl_raw, err_no, err)) {
        return fail_cg("CGROUP_CONTROLLERS_UNREADABLE", "Failed reading broker service cgroup.controllers: " + err);
    }
    std::vector<std::string> avail;
    if (!parse_cgroup_controllers_list(ctrl_raw, avail, err)) {
        return fail_cg("CGROUP_CONTROLLERS_MALFORMED", err);
    }
    auto has_all_req = [](const std::vector<std::string>& ctrls) {
        bool c = false, m = false, p = false;
        for (const auto& s : ctrls) {
            if (s == "cpu") c = true;
            if (s == "memory") m = true;
            if (s == "pids") p = true;
        }
        return c && m && p;
    };
    if (!has_all_req(avail)) {
        return fail_cg("CGROUP_MISSING_CONTROLLERS", "Required cpu/memory/pids controllers missing on broker service cgroup");
    }

    std::vector<std::string> service_subdirs;
    if (!ops_.list_subdirs(broker_service_path_, service_subdirs, err)) {
        return fail_cg("CGROUP_SUBTREE_SCAN_FAILED", err);
    }
    for (const auto& sub : service_subdirs) {
        if (sub != config_.daemon_subdir && sub != config_.jobs_subdir) {
            return fail_cg("CGROUP_RESIDUAL_SUBTREE", "Unknown residual child cgroup under broker service: " + sub);
        }
    }

    // Check existing oj-jobs if present -> must contain NO residual child cgroups or processes
    bool jobs_exists = false, jobs_is_dir = false;
    uint64_t jdev = 0, jino = 0;
    if (!ops_.stat_dir(jobs_parent_path_, jobs_exists, jobs_is_dir, jdev, jino, err)) {
        return fail_cg("CGROUP_JOBS_CHECK_FAILED", err);
    }
    if (jobs_exists) {
        if (!jobs_is_dir) {
            return fail_cg("CGROUP_JOBS_INVALID", "oj-jobs is not a directory");
        }
        std::vector<std::string> residual_jobs;
        if (!ops_.list_subdirs(jobs_parent_path_, residual_jobs, err)) {
            return fail_cg("CGROUP_SUBTREE_SCAN_FAILED", err);
        }
        if (!residual_jobs.empty()) {
            return fail_cg("CGROUP_RESIDUAL_SUBTREE", "Refusing startup with residual job cgroup(s) inside oj-jobs");
        }
        std::string procs_raw;
        std::vector<int64_t> pids;
        if (!ops_.read_file(jobs_parent_path_ + "/cgroup.procs", procs_raw, err_no, err) ||
            !parse_cgroup_procs_pids(procs_raw, pids, err) ||
            !pids.empty()) {
            return fail_cg("CGROUP_PARENT_NOT_PROCESS_FREE", "oj-jobs is not process-free or unreadable");
        }
    }

    // Ensure oj-daemon exists and evacuate broker service PIDs BEFORE enabling subtree_control
    std::string subctrl_raw;
    std::vector<std::string> subctrls;
    if (!ops_.read_file(broker_service_path_ + "/cgroup.subtree_control", subctrl_raw, err_no, err) ||
        !parse_cgroup_controllers_list(subctrl_raw, subctrls, err)) {
        return fail_cg("CGROUP_CONTROLLERS_UNREADABLE", "Failed inspecting broker service cgroup.subtree_control: " + err);
    }
    std::string svc_procs_raw;
    std::vector<int64_t> svc_pids;
    if (!ops_.read_file(broker_service_path_ + "/cgroup.procs", svc_procs_raw, err_no, err) ||
        !parse_cgroup_procs_pids(svc_procs_raw, svc_pids, err)) {
        return fail_cg("CGROUP_PROCS_UNREADABLE", "Failed reading broker service cgroup.procs: " + err);
    }

    bool d_exists = false, d_dir = false;
    uint64_t ddev = 0, dino = 0;
    if (!ops_.stat_dir(daemon_path_, d_exists, d_dir, ddev, dino, err)) {
        return fail_cg("CGROUP_DAEMON_CHECK_FAILED", err);
    }
    if (!d_exists) {
        if (!ops_.mkdir_p_single(daemon_path_, err)) {
            return fail_cg("CGROUP_MKDIR_FAILED", "Failed creating oj-daemon cgroup: " + err);
        }
        if (!ops_.stat_dir(daemon_path_, d_exists, d_dir, ddev, dino, err) || !d_exists || !d_dir) {
            return fail_cg("CGROUP_DAEMON_CHECK_FAILED", "Failed verifying newly created oj-daemon cgroup");
        }
    } else if (!d_dir) {
        return fail_cg("CGROUP_DAEMON_INVALID", "oj-daemon path is not a directory");
    }

    for (int64_t pid : svc_pids) {
        if (!ops_.write_file(daemon_path_ + "/cgroup.procs", std::to_string(pid) + "\n", err)) {
            return fail_cg("CGROUP_EVACUATE_FAILED", "Failed evacuating daemon PID into oj-daemon: " + err);
        }
    }

    if (!has_all_req(subctrls)) {
        if (!ops_.write_file(broker_service_path_ + "/cgroup.subtree_control", "+cpu +memory +pids\n", err)) {
            return fail_cg("CGROUP_SUBTREE_CONTROL_FAILED", "Failed enabling controllers on broker service cgroup: " + err);
        }
    }

    if (!jobs_exists) {
        if (!ops_.mkdir_p_single(jobs_parent_path_, err)) {
            return fail_cg("CGROUP_MKDIR_FAILED", "Failed creating oj-jobs directory: " + err);
        }
        if (!ops_.stat_dir(jobs_parent_path_, jobs_exists, jobs_is_dir, jdev, jino, err) || !jobs_exists || !jobs_is_dir) {
            return fail_cg("CGROUP_JOBS_CHECK_FAILED", "Failed verifying newly created oj-jobs directory");
        }
    }

    // Verify controllers inside oj-jobs and enable subtree_control
    if (!ops_.read_file(jobs_parent_path_ + "/cgroup.controllers", ctrl_raw, err_no, err) ||
        !parse_cgroup_controllers_list(ctrl_raw, avail, err) ||
        !has_all_req(avail)) {
        return fail_cg("CGROUP_MISSING_CONTROLLERS", "oj-jobs missing required cpu/memory/pids controllers");
    }
    if (!ops_.read_file(jobs_parent_path_ + "/cgroup.subtree_control", subctrl_raw, err_no, err) ||
        !parse_cgroup_controllers_list(subctrl_raw, subctrls, err)) {
        return fail_cg("CGROUP_CONTROLLERS_UNREADABLE", "Failed reading oj-jobs cgroup.subtree_control");
    }
    if (!has_all_req(subctrls)) {
        if (!ops_.write_file(jobs_parent_path_ + "/cgroup.subtree_control", "+cpu +memory +pids\n", err)) {
            return fail_cg("CGROUP_SUBTREE_CONTROL_FAILED", "Failed enabling controllers on oj-jobs: " + err);
        }
    }

    // Set/verify aggregate oj-jobs limits ONCE during initialization
    const auto& agg = azure_small_profile().aggregate_cgroup;
    if (initialize_aggregate_limits) {
        if (!ops_.write_file(jobs_parent_path_ + "/memory.max", std::to_string(agg.memory_max_bytes) + "\n", err) ||
            !ops_.write_file(jobs_parent_path_ + "/memory.swap.max", std::to_string(agg.memory_swap_max_bytes) + "\n", err) ||
            !ops_.write_file(jobs_parent_path_ + "/pids.max", std::to_string(agg.pids_max) + "\n", err)) {
            return fail_cg("CGROUP_LIMIT_INIT_FAILED", "Failed writing oj-jobs aggregate limits: " + err);
        }
    }
    const CgroupResult agg_ok = check_aggregate_limits_readonly();
    if (!agg_ok.ok) {
        return agg_ok;
    }

    // Verify broker service and oj-daemon telemetry baseline readability (daemon required!)
    MemoryEventsSnapshot svc_ev;
    if (!read_required_memory_events(ops_, broker_service_path_, "memory.events.local", svc_ev, err)) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Failed reading broker service memory.events.local: " + err);
    }
    MemoryEventsSnapshot daemon_ev;
    if (!read_required_memory_events(ops_, daemon_path_, "memory.events.local", daemon_ev, err)) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Failed reading oj-daemon memory.events.local: " + err);
    }

    daemon_dev_ = ddev;
    daemon_ino_ = dino;
    jobs_dev_ = jdev;
    jobs_ino_ = jino;
    initialized_ = true;
    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::verify_ready_for_admission() {
    if (!initialized_) {
        return fail_cg("CGROUP_NOT_INITIALIZED", "Cgroup hierarchy not initialized");
    }
    const CgroupResult slice_ok = check_slice_limits_readonly();
    if (!slice_ok.ok) return slice_ok;

    // For actual execution admission, HTTP runner scope MUST be present and verified (never missing or vanished)
    const CgroupResult runner_ok = check_runner_scope_invariant(false);
    if (!runner_ok.ok) return runner_ok;

    // Verify oj-daemon still exists with matching (dev, ino)
    bool d_exists = false, d_dir = false;
    uint64_t dd = 0, di = 0;
    std::string err;
    if (!ops_.stat_dir(daemon_path_, d_exists, d_dir, dd, di, err) || !d_exists || !d_dir ||
        dd != daemon_dev_ || di != daemon_ino_) {
        return fail_cg("CGROUP_DAEMON_DISAPPEARED", "oj-daemon cgroup missing, unreadable, or recreated");
    }

    // Verify oj-jobs still exists with matching (dev, ino) and aggregate limits intact
    bool j_exists = false, j_dir = false;
    uint64_t jd = 0, ji = 0;
    if (!ops_.stat_dir(jobs_parent_path_, j_exists, j_dir, jd, ji, err) || !j_exists || !j_dir ||
        jd != jobs_dev_ || ji != jobs_ino_) {
        return fail_cg("CGROUP_JOBS_CHECK_FAILED", "oj-jobs cgroup missing, unreadable, or recreated");
    }

    // Verify (never reset) oj-jobs aggregate limits on subsequent admission checks
    const CgroupResult agg_ok = check_aggregate_limits_readonly();
    if (!agg_ok.ok) return agg_ok;

    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::verify_clean_state() const {
    if (!initialized_) {
        return fail_cg("CGROUP_NOT_INITIALIZED", "Cgroup hierarchy not initialized");
    }
    if (active_phase_.has_value()) {
        return fail_cg("CGROUP_DIRTY_STATE", "Active phase cgroup still registered");
    }
    const CgroupResult slice_ok = check_slice_limits_readonly();
    if (!slice_ok.ok) return slice_ok;

    bool d_exists = false, d_dir = false;
    uint64_t dd = 0, di = 0;
    std::string err;
    if (!ops_.stat_dir(daemon_path_, d_exists, d_dir, dd, di, err) || !d_exists || !d_dir ||
        dd != daemon_dev_ || di != daemon_ino_) {
        return fail_cg("CGROUP_DAEMON_DISAPPEARED", "oj-daemon cgroup missing, unreadable, or recreated");
    }

    bool j_exists = false, j_dir = false;
    uint64_t jd = 0, ji = 0;
    if (!ops_.stat_dir(jobs_parent_path_, j_exists, j_dir, jd, ji, err) || !j_exists || !j_dir ||
        jd != jobs_dev_ || ji != jobs_ino_) {
        return fail_cg("CGROUP_JOBS_CHECK_FAILED", "oj-jobs cgroup missing, unreadable, or recreated");
    }

    const CgroupResult agg_ok = check_aggregate_limits_readonly();
    if (!agg_ok.ok) return agg_ok;

    std::vector<std::string> job_children;
    if (!ops_.list_subdirs(jobs_parent_path_, job_children, err)) {
        return fail_cg("CGROUP_JOBS_CHECK_FAILED", "Failed listing oj-jobs directory: " + err);
    }
    if (!job_children.empty()) {
        return fail_cg("CGROUP_DIRTY_STATE", "Residual child cgroup present under oj-jobs");
    }

    std::string procs_raw;
    int err_no = 0;
    if (!ops_.read_file(jobs_parent_path_ + "/cgroup.procs", procs_raw, err_no, err)) {
        return fail_cg("CGROUP_JOBS_CHECK_FAILED", "Failed reading oj-jobs/cgroup.procs: " + err);
    }
    for (char ch : procs_raw) {
        if (ch >= '0' && ch <= '9') {
            return fail_cg("CGROUP_DIRTY_STATE", "Residual process present in oj-jobs/cgroup.procs");
        }
    }

    std::string events_raw;
    if (!ops_.read_file(jobs_parent_path_ + "/cgroup.events", events_raw, err_no, err)) {
        return fail_cg("CGROUP_JOBS_CHECK_FAILED", "Failed reading oj-jobs/cgroup.events: " + err);
    }
    if (events_raw.find("populated 0") == std::string::npos) {
        return fail_cg("CGROUP_DIRTY_STATE", "oj-jobs cgroup is still populated");
    }

    return CgroupResult{true, "", ""};
}

bool CgroupManager::is_authorized_handle(const PhaseCgroupHandle& handle, std::string& err_msg) const {
    if (!active_phase_.has_value()) {
        err_msg = "No active broker-owned phase cgroup is registered";
        return false;
    }
    if (!handle.valid()) {
        err_msg = "Phase cgroup handle is invalid";
        return false;
    }
    const auto& cur = active_phase_->id;
    if (handle.generation != cur.generation ||
        handle.job_id != cur.job_id ||
        handle.phase != cur.phase ||
        handle.phase_index != cur.phase_index ||
        handle.phase_name != cur.phase_name) {
        err_msg = "Phase cgroup handle does not match authoritative active broker phase";
        return false;
    }
    return true;
}

CgroupResult CgroupManager::prepare_phase_cgroup_for_job(
    const std::string& job_id,
    std::string_view language,
    RunPhaseKind phase,
    std::optional<uint32_t> phase_index,
    const ExecutionLimitOverrides& job_overrides,
    PhaseCgroupHandle& out_handle) {
    out_handle = PhaseCgroupHandle{};
    PhaseResourceLimits resolved;
    std::string ec, em;
    const bool ok = (phase == RunPhaseKind::Compile)
        ? resolve_compile_limits(config_.profile_name, language, resolved, ec, em)
        : resolve_effective_execution_limits(config_.profile_name, language, job_overrides, resolved, ec, em);
    if (!ok) {
        return fail_cg(ec.empty() ? "ERR_INVALID_LIMIT" : ec, em.empty() ? "Failed resolving phase limits" : em);
    }
    return prepare_phase_cgroup(job_id, phase, phase_index, resolved, out_handle);
}

CgroupResult CgroupManager::prepare_phase_cgroup(
    const std::string& job_id,
    RunPhaseKind phase,
    std::optional<uint32_t> phase_index,
    const PhaseResourceLimits& limits,
    PhaseCgroupHandle& out_handle) {
    out_handle = PhaseCgroupHandle{};
    if (active_phase_.has_value()) {
        return fail_cg(
            "ERR_PHASE_ALREADY_ACTIVE",
            "Only one active phase cgroup is permitted at a time");
    }

    std::string lim_err;
    if (!validate_phase_limits_for_profile(config_.profile_name, phase, limits, lim_err)) {
        return fail_cg("ERR_INVALID_LIMIT", lim_err);
    }

    const CgroupResult ready = verify_ready_for_admission();
    if (!ready.ok) {
        return ready;
    }

    if (phase == RunPhaseKind::Execute && !phase_index.has_value()) {
        return fail_cg("ERR_MISSING_REQUIRED_FIELD", "Execute phase requires phase_index");
    }
    const auto phase_name_opt = format_phase_cgroup_name(job_id, phase, phase_index.value_or(0));
    if (!phase_name_opt.has_value() || !is_safe_single_segment(*phase_name_opt)) {
        return fail_cg("ERR_INVALID_JOB_ID", "Invalid job_id or phase_index for cgroup naming");
    }

    const std::string phase_path = jobs_parent_path_ + "/" + *phase_name_opt;

    bool exists = false, is_dir = false;
    uint64_t dev = 0, ino = 0;
    std::string err;
    if (!ops_.stat_dir(phase_path, exists, is_dir, dev, ino, err)) {
        return fail_cg("CGROUP_PHASE_CHECK_FAILED", err);
    }
    if (exists) {
        // Pre-existing directory -> do NOT populate out_handle or active_phase_ so rollback never deletes it!
        return fail_cg("ERR_PATH_EXISTS", "Phase cgroup already exists; refusing reuse: " + *phase_name_opt);
    }
    if (!ops_.mkdir_p_single(phase_path, err)) {
        return fail_cg("CGROUP_JOB_CREATE_FAILED", "Failed creating phase cgroup: " + err);
    }

    // Exclusive mkdir succeeded! Immediately register authoritative partial ownership
    // BEFORE subsequent operations that could fail, so rollback can verify & clean it.
    ManagedPhaseRecord tracked;
    tracked.id.lifecycle = ResourceLifecycleState::Created;
    tracked.id.generation = ++next_generation_;
    tracked.id.job_id = job_id;
    tracked.id.phase_name = *phase_name_opt;
    tracked.id.phase = phase;
    tracked.id.phase_index = phase_index;
    tracked.phase_path = phase_path;
    tracked.applied_limits = limits;

    if (!ops_.stat_dir(phase_path, exists, is_dir, dev, ino, err) || !exists || !is_dir) {
        tracked.id.lifecycle = ResourceLifecycleState::Uncertain;
        active_phase_ = tracked;
        out_handle = tracked.id;
        return fail_cg("CGROUP_PHASE_CHECK_FAILED", "Failed verifying newly created phase cgroup identity");
    }
    tracked.phase_dev = dev;
    tracked.phase_ino = ino;
    tracked.id.lifecycle = ResourceLifecycleState::PartiallyInitialized;

    auto fail_partial = [&](std::string code, std::string msg) -> CgroupResult {
        active_phase_ = tracked;
        out_handle = tracked.id;
        return fail_cg(std::move(code), std::move(msg));
    };

    // Verify phase cgroup is initially empty and enable controllers for nsjail 3.4 NSJAIL.<pid> leaf
    std::string ev_raw, procs_raw, ctrl_raw;
    int err_no = 0;
    bool pop = true;
    std::vector<int64_t> pids;
    if (!ops_.read_file(phase_path + "/cgroup.events", ev_raw, err_no, err) ||
        !parse_cgroup_events_populated(ev_raw, pop, err) || pop ||
        !ops_.read_file(phase_path + "/cgroup.procs", procs_raw, err_no, err) ||
        !parse_cgroup_procs_pids(procs_raw, pids, err) || !pids.empty()) {
        return fail_partial("CGROUP_NOT_EMPTY", "Newly created phase cgroup is not empty or unreadable");
    }

    if (!ops_.read_file(phase_path + "/cgroup.controllers", ctrl_raw, err_no, err)) {
        return fail_partial("CGROUP_CONTROLLERS_UNREADABLE", err);
    }
    std::vector<std::string> avail;
    if (!parse_cgroup_controllers_list(ctrl_raw, avail, err)) {
        return fail_partial("CGROUP_CONTROLLERS_MALFORMED", err);
    }
    bool c = false, m = false, p = false;
    for (const auto& s : avail) {
        if (s == "cpu") c = true;
        if (s == "memory") m = true;
        if (s == "pids") p = true;
    }
    if (!c || !m || !p) {
        return fail_partial("CGROUP_MISSING_CONTROLLERS", "Phase cgroup missing required cpu/memory/pids controllers");
    }

    if (!ops_.write_file(phase_path + "/cgroup.subtree_control", "+cpu +memory +pids\n", err)) {
        return fail_partial("CGROUP_SUBTREE_CONTROL_FAILED", "Failed enabling controllers on phase cgroup: " + err);
    }

    // Reconcile phase-parent memory ceiling with execution leaf: keep phase memory.max=max
    // (bounded by aggregate oj-jobs=320 MiB and slice=448 MiB) and phase pids.max=max so
    // normal contestant memory exhaustion fires cleanly in NSJAIL.<pid> rather than phase parent,
    // while keeping swap=0 and cpu.max enforced on the phase parent.
    const uint64_t period_us = 100000ULL;
    const uint64_t quota_us = (static_cast<uint64_t>(limits.cpu_ms_per_sec) * period_us) / 1000ULL;
    if (!ops_.write_file(phase_path + "/memory.max", "max\n", err) ||
        !ops_.write_file(phase_path + "/memory.swap.max", "0\n", err) ||
        !ops_.write_file(phase_path + "/cpu.max", std::to_string(quota_us) + " " + std::to_string(period_us) + "\n", err)) {
        return fail_partial("CGROUP_LIMIT_WRITE_FAILED", "Failed writing phase cgroup limits: " + err);
    }

    // Strict readback verification of phase limits (memory.max=max, pids.max=max, swap=0, cpu.max)
    auto check_rb_val = [&](const std::string& path_rb, uint64_t expected) -> bool {
        std::string rb;
        int eno = 0;
        bool im = false;
        uint64_t val = 0;
        return ops_.read_file(path_rb, rb, eno, err) &&
               parse_cgroup_limit_or_max(rb, im, val, err) &&
               !im && val == expected;
    };
    auto check_rb_max = [&](const std::string& path_rb) -> bool {
        std::string rb;
        int eno = 0;
        bool im = false;
        uint64_t val = 0;
        return ops_.read_file(path_rb, rb, eno, err) &&
               parse_cgroup_limit_or_max(rb, im, val, err) &&
               im;
    };
    if (!check_rb_max(phase_path + "/memory.max") ||
        !check_rb_val(phase_path + "/memory.swap.max", 0ULL)) {
        return fail_partial("CGROUP_LIMIT_VERIFY_FAILED", "Phase cgroup limit readback verification failed");
    }
    if (!check_rb_max(phase_path + "/pids.max")) {
        return fail_partial("CGROUP_LIMIT_VERIFY_FAILED", "Phase cgroup pids.max must remain unrestricted (max) for nsjail supervisor");
    }
    std::string cpu_rb;
    bool cm = false;
    uint64_t rq = 0, rp = 0;
    if (!ops_.read_file(phase_path + "/cpu.max", cpu_rb, err_no, err) ||
        !parse_cpu_max_file(cpu_rb, cm, rq, rp, err) || cm || rq != quota_us || rp != period_us) {
        return fail_partial("CGROUP_LIMIT_VERIFY_FAILED", "Phase cpu.max readback verification failed");
    }

    // Capture full pre-execution baseline telemetry & kernel (dev, ino) identities across hierarchy
    CgroupBaselineSnapshot base;
    auto stat_identity = [&](const std::string& path_id, uint64_t& d_out, uint64_t& i_out, const char* lbl) -> bool {
        bool ex = false, isd = false;
        if (!ops_.stat_dir(path_id, ex, isd, d_out, i_out, err) || !ex || !isd) {
            err = std::string("Failed verifying identity for ") + lbl + ": " + err;
            return false;
        }
        return true;
    };

    if (!stat_identity(slice_path_, base.slice_dev, base.slice_ino, "onlinejudge.slice") ||
        !stat_identity(runner_scope_path_, base.runner_dev, base.runner_ino, "onlinejudge-runner.service") ||
        !stat_identity(broker_service_path_, base.broker_dev, base.broker_ino, "onlinejudge-broker.service") ||
        !stat_identity(daemon_path_, base.daemon_dev, base.daemon_ino, "oj-daemon") ||
        !stat_identity(jobs_parent_path_, base.jobs_dev, base.jobs_ino, "oj-jobs")) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", err);
    }
    if (base.runner_dev != runner_scope_dev_ || base.runner_ino != runner_scope_ino_ ||
        base.daemon_dev != daemon_dev_ || base.daemon_ino != daemon_ino_ ||
        base.jobs_dev != jobs_dev_ || base.jobs_ino != jobs_ino_) {
        return fail_partial("CGROUP_IDENTITY_CHANGED", "Hierarchy scope identity changed before baseline capture");
    }
    MemoryEventsSnapshot tmp;
    if (!read_required_memory_events(ops_, slice_path_, "memory.events.local", tmp, err)) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", "Failed capturing slice baseline telemetry: " + err);
    }
    base.slice_local = tmp;
    if (!read_required_memory_events(ops_, runner_scope_path_, "memory.events.local", tmp, err)) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", "Failed capturing runner scope baseline telemetry: " + err);
    }
    base.runner_service_local = tmp;
    if (!read_required_memory_events(ops_, broker_service_path_, "memory.events.local", tmp, err)) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", "Failed capturing broker service baseline telemetry: " + err);
    }
    base.broker_service_local = tmp;
    if (!read_required_memory_events(ops_, daemon_path_, "memory.events.local", tmp, err)) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", "Failed capturing daemon baseline telemetry: " + err);
    }
    base.daemon_local = tmp;
    if (!read_required_memory_events(ops_, jobs_parent_path_, "memory.events.local", tmp, err)) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", "Failed capturing oj-jobs baseline telemetry: " + err);
    }
    base.jobs_local = tmp;
    if (!read_required_memory_events(ops_, phase_path, "memory.events.local", tmp, err)) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", "Failed capturing phase local baseline telemetry: " + err);
    }
    base.phase_local = tmp;
    if (!read_required_memory_events(ops_, phase_path, "memory.events", tmp, err)) {
        return fail_partial("CGROUP_TELEMETRY_FAILED", "Failed capturing phase hierarchical baseline telemetry: " + err);
    }
    base.phase_hier = tmp;

    tracked.id.lifecycle = ResourceLifecycleState::FullyInitialized;
    tracked.baseline = base;
    active_phase_ = tracked;
    out_handle = tracked.id;
    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::attach_nsjail_leaf(const PhaseCgroupHandle& handle, pid_t child_pid) {
    if (!initialized_) {
        return fail_cg("CGROUP_NOT_INITIALIZED", "Cgroup manager not initialized");
    }
    std::string auth_err;
    if (!is_authorized_handle(handle, auth_err)) {
        return fail_cg("ERR_INVALID_PHASE_HANDLE", auth_err);
    }
    if (child_pid <= 0) {
        return fail_cg("ERR_INVALID_ARGUMENT", "Invalid child PID for NSJAIL leaf attachment");
    }
    if (active_phase_->has_attached_leaf()) {
        return fail_cg("ERR_INVALID_STATE", "Execution leaf already attached to active phase");
    }

    const std::string leaf_name = "NSJAIL." + std::to_string(static_cast<long long>(child_pid));
    if (!is_valid_nsjail_leaf_name(leaf_name)) {
        return fail_cg("ERR_UNSAFE_PATH", "Invalid NSJAIL leaf name");
    }
    const std::string leaf_path = active_phase_->phase_path + "/" + leaf_name;

    bool exists = false, is_dir = false;
    uint64_t ldev = 0, lino = 0;
    std::string err;
    if (!ops_.stat_dir(leaf_path, exists, is_dir, ldev, lino, err) || !exists || !is_dir) {
        return fail_cg("CGROUP_LEAF_NOT_FOUND", "nsjail leaf cgroup not found or unreadable: " + err);
    }

    // Verify nsjail 3.4 wrote required language sandbox limits on NSJAIL.<pid>
    std::string rb;
    int eno = 0;
    bool is_max = false;
    uint64_t val = 0;
    if (!ops_.read_file(leaf_path + "/pids.max", rb, eno, err) ||
        !parse_cgroup_limit_or_max(rb, is_max, val, err) ||
        is_max || val != active_phase_->applied_limits.pids_max) {
        return fail_cg("CGROUP_LIMIT_VERIFY_FAILED", "NSJAIL leaf pids.max verification failed");
    }
    if (!ops_.read_file(leaf_path + "/memory.max", rb, eno, err) ||
        !parse_cgroup_limit_or_max(rb, is_max, val, err) ||
        is_max || val != active_phase_->applied_limits.memory_bytes) {
        return fail_cg("CGROUP_LIMIT_VERIFY_FAILED", "NSJAIL leaf memory.max verification failed");
    }
    if (!ops_.read_file(leaf_path + "/memory.swap.max", rb, eno, err) ||
        !parse_cgroup_limit_or_max(rb, is_max, val, err) ||
        is_max || val != 0ULL) {
        return fail_cg("CGROUP_LIMIT_VERIFY_FAILED", "NSJAIL leaf memory.swap.max verification failed");
    }

    // Verify actual NSJAIL leaf cpu.max against configured CPU quota and nsjail 3.4 1000000us period
    const uint64_t expected_cpu_period_us = 1000000ULL;
    const uint64_t expected_cpu_quota_us =
        static_cast<uint64_t>(active_phase_->applied_limits.cpu_ms_per_sec) * 1000ULL;
    bool cpu_is_max = false;
    uint64_t cpu_q = 0, cpu_p = 0;
    if (!ops_.read_file(leaf_path + "/cpu.max", rb, eno, err) ||
        !parse_cpu_max_file(rb, cpu_is_max, cpu_q, cpu_p, err) ||
        cpu_is_max || cpu_q != expected_cpu_quota_us || cpu_p != expected_cpu_period_us) {
        return fail_cg("CGROUP_LIMIT_VERIFY_FAILED", "NSJAIL leaf cpu.max verification failed");
    }

    // Verify actual child_pid membership in the authoritative NSJAIL.<pid> leaf cgroup.procs
    {
        std::string procs_raw;
        if (!ops_.read_file(leaf_path + "/cgroup.procs", procs_raw, eno, err)) {
            return fail_cg("CGROUP_CHILD_NOT_CONTAINED", "Failed reading NSJAIL leaf cgroup.procs: " + err);
        }
        const std::string expected_pid = std::to_string(static_cast<long long>(child_pid));
        bool found_pid = false;
        size_t pos = 0;
        while (pos < procs_raw.size()) {
            size_t nl = procs_raw.find('\n', pos);
            if (nl == std::string::npos) {
                nl = procs_raw.size();
            }
            std::string tok = procs_raw.substr(pos, nl - pos);
            if (!tok.empty() && tok.back() == '\r') {
                tok.pop_back();
            }
            if (tok == expected_pid) {
                found_pid = true;
                break;
            }
            pos = nl + 1;
        }
        if (!found_pid) {
            return fail_cg("CGROUP_CHILD_NOT_CONTAINED",
                "Expected child PID " + expected_pid + " is not present in NSJAIL leaf cgroup.procs");
        }
    }

    MemoryEventsSnapshot l_loc, l_hier;
    if (!read_required_memory_events(ops_, leaf_path, "memory.events.local", l_loc, err) ||
        !read_required_memory_events(ops_, leaf_path, "memory.events", l_hier, err)) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Failed capturing NSJAIL leaf baseline events: " + err);
    }

    active_phase_->leaf_name = leaf_name;
    active_phase_->leaf_path = leaf_path;
    active_phase_->leaf_dev = ldev;
    active_phase_->leaf_ino = lino;
    active_phase_->baseline.leaf_local = l_loc;
    active_phase_->baseline.leaf_hier = l_hier;
    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::mark_phase_execution_completed(const PhaseCgroupHandle& handle) {
    if (!initialized_) {
        return fail_cg("CGROUP_NOT_INITIALIZED", "Cgroup manager not initialized");
    }
    std::string auth_err;
    if (!is_authorized_handle(handle, auth_err)) {
        return fail_cg("ERR_INVALID_PHASE_HANDLE", auth_err);
    }
    if (!active_phase_->has_attached_leaf()) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Cannot mark execution complete without attached NSJAIL leaf");
    }
    // Confirm recursive emptiness before marking execution complete, using a bounded
    // monotonic wait to tolerate transient kernel thread-teardown latency after leader wait4().
    auto wait_cgroup_empty_bounded = [&](const std::string& cg_dir,
                                         const char* inspect_fail_msg,
                                         const char* populated_fail_msg) -> CgroupResult {
        const uint64_t start_ms = monotonic_now_ms();
        const uint32_t timeout_ms = std::min(config_.post_exit_empty_timeout_ms, config_.kill_poll_timeout_ms);
        const uint32_t interval_ms = std::max<uint32_t>(1u, config_.kill_poll_interval_ms);
        for (size_t attempt = 0; attempt < kCgroupKillPollMaxAttempts; ++attempt) {
            std::string ev_raw, err;
            int eno = 0;
            bool populated = true;
            if (!ops_.read_file(cg_dir + "/cgroup.events", ev_raw, eno, err) ||
                !parse_cgroup_events_populated(ev_raw, populated, err)) {
                return fail_cg("CGROUP_TELEMETRY_FAILED", std::string(inspect_fail_msg) + ": " + err);
            }
            if (!populated) {
                return CgroupResult{true, "", ""};
            }
            if (monotonic_now_ms() - start_ms >= timeout_ms) {
                break;
            }
            monotonic_sleep_ms(interval_ms);
        }
        return fail_cg("CGROUP_STILL_POPULATED", populated_fail_msg);
    };

    const CgroupResult phase_empty = wait_cgroup_empty_bounded(
        active_phase_->phase_path,
        "Failed checking phase recursive emptiness",
        "Phase cgroup is still populated; cannot mark execution complete");
    if (!phase_empty.ok) {
        return phase_empty;
    }

    std::string err;
    bool lex = false, lisd = false;
    uint64_t ldev = 0, lino = 0;
    if (!ops_.stat_dir(*active_phase_->leaf_path, lex, lisd, ldev, lino, err)) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Failed inspecting NSJAIL leaf before completion: " + err);
    }
    if (lex) {
        if (!lisd || ldev != active_phase_->leaf_dev || lino != active_phase_->leaf_ino) {
            return fail_cg("CGROUP_IDENTITY_CHANGED", "NSJAIL leaf identity changed before completion");
        }
        const CgroupResult leaf_empty = wait_cgroup_empty_bounded(
            *active_phase_->leaf_path,
            "Failed checking NSJAIL leaf emptiness",
            "NSJAIL leaf cgroup is still populated; cannot mark execution complete");
        if (!leaf_empty.ok) {
            return leaf_empty;
        }
    }
    active_phase_->execution_completed = true;
    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::snapshot_nsjail_leaf_telemetry(
    const PhaseCgroupHandle& handle,
    LeafTelemetrySnapshot& out_snapshot,
    bool after_execution_exit) {
    out_snapshot = LeafTelemetrySnapshot{};
    if (!initialized_) {
        return fail_cg("CGROUP_NOT_INITIALIZED", "Cgroup manager not initialized");
    }
    std::string auth_err;
    if (!is_authorized_handle(handle, auth_err)) {
        return fail_cg("ERR_INVALID_PHASE_HANDLE", auth_err);
    }
    if (!after_execution_exit || !active_phase_->execution_completed) {
        return fail_cg("ERR_PRE_COMPLETION_SNAPSHOT",
            "Refusing leaf telemetry snapshot before verified execution completion and recursive emptiness");
    }
    if (!active_phase_->has_attached_leaf()) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "No NSJAIL execution leaf attached to phase");
    }

    bool exists = false, is_dir = false;
    uint64_t dev = 0, ino = 0;
    std::string err;
    if (!ops_.stat_dir(*active_phase_->leaf_path, exists, is_dir, dev, ino, err) || !exists || !is_dir ||
        dev != active_phase_->leaf_dev || ino != active_phase_->leaf_ino) {
        return fail_cg("CGROUP_IDENTITY_CHANGED", "NSJAIL leaf missing or identity changed before snapshot");
    }

    if (!read_required_memory_events(ops_, *active_phase_->leaf_path, "memory.events.local", out_snapshot.leaf_local, err) ||
        !read_required_memory_events(ops_, *active_phase_->leaf_path, "memory.events", out_snapshot.leaf_hier, err)) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Failed reading NSJAIL leaf memory events: " + err);
    }

    int err_no = 0;
    std::string peak_raw, curr_raw;
    if (ops_.read_file(*active_phase_->leaf_path + "/memory.peak", peak_raw, err_no, err)) {
        uint64_t pv = 0;
        if (!parse_cgroup_uint64(peak_raw, pv, err)) {
            return fail_cg("CGROUP_TELEMETRY_FAILED", "Malformed NSJAIL leaf memory.peak: " + err);
        }
        out_snapshot.memory_peak_bytes = pv;
    } else if (err_no != ENOENT) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Unreadable NSJAIL leaf memory.peak: " + err);
    }

    if (ops_.read_file(*active_phase_->leaf_path + "/memory.current", curr_raw, err_no, err)) {
        uint64_t cv = 0;
        if (!parse_cgroup_uint64(curr_raw, cv, err)) {
            return fail_cg("CGROUP_TELEMETRY_FAILED", "Malformed NSJAIL leaf memory.current: " + err);
        }
        out_snapshot.memory_current_bytes = cv;
    } else if (err_no != ENOENT) {
        return fail_cg("CGROUP_TELEMETRY_FAILED", "Unreadable NSJAIL leaf memory.current: " + err);
    }

    out_snapshot.generation = active_phase_->id.generation;
    out_snapshot.leaf_name = *active_phase_->leaf_name;
    out_snapshot.leaf_path = *active_phase_->leaf_path;
    out_snapshot.leaf_dev = dev;
    out_snapshot.leaf_ino = ino;
    out_snapshot.after_execution_exit = true;
    out_snapshot.captured = true;

    active_phase_->execution_completed = true;
    active_phase_->final_leaf_snapshot = out_snapshot;
    return CgroupResult{true, "", ""};
}

PhaseVerdictAttribution CgroupManager::evaluate_phase_telemetry(const PhaseCgroupHandle& handle) const {
    return evaluate_phase_telemetry_impl(handle, nullptr);
}

PhaseVerdictAttribution CgroupManager::evaluate_phase_telemetry(
    const PhaseCgroupHandle& handle,
    const LeafTelemetrySnapshot& captured_leaf) const {
    return evaluate_phase_telemetry_impl(handle, &captured_leaf);
}

PhaseVerdictAttribution CgroupManager::evaluate_phase_telemetry_impl(
    const PhaseCgroupHandle& handle,
    const LeafTelemetrySnapshot* external_snapshot) const {
    PhaseVerdictAttribution attr;
    if (!initialized_) {
        attr.oom_kind = OomAttributionKind::AmbiguousOrInvalid;
        attr.fatal_infrastructure_failure = true;
        attr.status = "InternalError";
        attr.error_code = "CGROUP_NOT_INITIALIZED";
        attr.detail = "Cgroup manager not initialized";
        return attr;
    }

    auto infra_fail = [&](OomAttributionKind kind, std::string code, std::string msg) {
        attr.telemetry_valid = (kind != OomAttributionKind::AmbiguousOrInvalid);
        attr.oom_kind = kind;
        attr.fatal_infrastructure_failure = true;
        attr.status = "InternalError";
        attr.error_code = std::move(code);
        attr.detail = std::move(msg);
        return attr;
    };

    std::string auth_err;
    if (!is_authorized_handle(handle, auth_err)) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "ERR_INVALID_PHASE_HANDLE", auth_err);
    }

    const ManagedPhaseRecord& rec = *active_phase_;
    if (!rec.execution_completed) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "ERR_PHASE_NOT_COMPLETED",
            "Refusing telemetry evaluation before execution completion is confirmed");
    }

    // Verify cgroup identities BEFORE collecting post-execution telemetry (detect recreation/disappearance)
    std::string err;
    auto check_id = [&](const std::string& path_id, uint64_t exp_dev, uint64_t exp_ino, const char* lbl) -> bool {
        bool ex = false, isd = false;
        uint64_t d = 0, i = 0;
        if (!ops_.stat_dir(path_id, ex, isd, d, i, err)) {
            err = std::string("Failed inspecting ") + lbl + ": " + err;
            return false;
        }
        if (!ex || !isd) {
            err = std::string(lbl) + " cgroup disappeared before telemetry collection";
            return false;
        }
        if (d != exp_dev || i != exp_ino) {
            err = std::string(lbl) + " cgroup was recreated (inode identity changed)";
            return false;
        }
        return true;
    };

    if (!check_id(slice_path_, rec.baseline.slice_dev, rec.baseline.slice_ino, "onlinejudge.slice") ||
        !check_id(runner_scope_path_, rec.baseline.runner_dev, rec.baseline.runner_ino, "onlinejudge-runner.service") ||
        !check_id(broker_service_path_, rec.baseline.broker_dev, rec.baseline.broker_ino, "onlinejudge-broker.service") ||
        !check_id(daemon_path_, rec.baseline.daemon_dev, rec.baseline.daemon_ino, "oj-daemon") ||
        !check_id(jobs_parent_path_, rec.baseline.jobs_dev, rec.baseline.jobs_ino, "oj-jobs") ||
        !check_id(rec.phase_path, rec.phase_dev, rec.phase_ino, "phase cgroup")) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED", err);
    }

    MemoryEventsDelta slice_d, runner_d, broker_d, daemon_d, jobs_d;
    if (!check_baseline_ancestor(ops_, rec.baseline.slice_local, slice_path_, "onlinejudge.slice", slice_d, err) ||
        !check_baseline_ancestor(ops_, rec.baseline.runner_service_local, runner_scope_path_, "onlinejudge-runner.service", runner_d, err) ||
        !check_baseline_ancestor(ops_, rec.baseline.broker_service_local, broker_service_path_, "onlinejudge-broker.service", broker_d, err) ||
        !check_baseline_ancestor(ops_, rec.baseline.daemon_local, daemon_path_, "oj-daemon", daemon_d, err) ||
        !check_baseline_ancestor(ops_, rec.baseline.jobs_local, jobs_parent_path_, "oj-jobs", jobs_d, err)) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED", err);
    }

    if (!rec.baseline.phase_local.has_value() || !rec.baseline.phase_hier.has_value()) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED", "Missing phase baseline telemetry");
    }
    MemoryEventsSnapshot phase_local_post, phase_hier_post;
    if (!read_required_memory_events(ops_, rec.phase_path, "memory.events.local", phase_local_post, err) ||
        !read_required_memory_events(ops_, rec.phase_path, "memory.events", phase_hier_post, err)) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED", "Missing or malformed phase memory events: " + err);
    }
    MemoryEventsDelta phase_local_d, phase_hier_d;
    if (!compute_memory_events_delta(*rec.baseline.phase_local, phase_local_post, phase_local_d, err) ||
        !compute_memory_events_delta(*rec.baseline.phase_hier, phase_hier_post, phase_hier_d, err)) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED", err);
    }

    // Acquire post-run NSJAIL.<pid> leaf telemetry from manager-owned snapshot (reject forged/stale/pre-completion)
    if (!rec.has_attached_leaf() || !rec.baseline.leaf_local.has_value() || !rec.baseline.leaf_hier.has_value()) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED",
            "Missing NSJAIL.<pid> execution leaf attachment or baseline");
    }

    LeafTelemetrySnapshot post_leaf;
    if (external_snapshot != nullptr) {
        if (!external_snapshot->captured ||
            !external_snapshot->after_execution_exit ||
            external_snapshot->generation != rec.id.generation ||
            external_snapshot->leaf_name != *rec.leaf_name ||
            external_snapshot->leaf_path != *rec.leaf_path ||
            external_snapshot->leaf_dev != rec.leaf_dev ||
            external_snapshot->leaf_ino != rec.leaf_ino) {
            return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "ERR_FORGED_SNAPSHOT",
                "External leaf snapshot rejected: stale, pre-completion, or identity mismatch");
        }
        if (rec.final_leaf_snapshot.has_value() &&
            (external_snapshot->leaf_local.oom != rec.final_leaf_snapshot->leaf_local.oom ||
             external_snapshot->leaf_local.oom_kill != rec.final_leaf_snapshot->leaf_local.oom_kill ||
             external_snapshot->leaf_hier.oom != rec.final_leaf_snapshot->leaf_hier.oom ||
             external_snapshot->leaf_hier.oom_kill != rec.final_leaf_snapshot->leaf_hier.oom_kill)) {
            return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "ERR_FORGED_SNAPSHOT",
                "External leaf snapshot does not match manager-captured final snapshot");
        }
        post_leaf = *external_snapshot;
    } else if (rec.final_leaf_snapshot.has_value() && rec.final_leaf_snapshot->captured) {
        post_leaf = *rec.final_leaf_snapshot;
    } else {
        // Fallback: live leaf must still exist with matching (dev, ino)
        bool lex = false, lisd = false;
        uint64_t ldev = 0, lino = 0;
        if (!ops_.stat_dir(*rec.leaf_path, lex, lisd, ldev, lino, err) || !lex || !lisd ||
            ldev != rec.leaf_dev || lino != rec.leaf_ino) {
            return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED",
                "Final NSJAIL leaf snapshot missing and live leaf unavailable");
        }
        if (!read_required_memory_events(ops_, *rec.leaf_path, "memory.events.local", post_leaf.leaf_local, err) ||
            !read_required_memory_events(ops_, *rec.leaf_path, "memory.events", post_leaf.leaf_hier, err)) {
            return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED",
                "Failed reading live NSJAIL leaf memory events: " + err);
        }
        int err_no = 0;
        std::string peak_raw, curr_raw;
        if (ops_.read_file(*rec.leaf_path + "/memory.peak", peak_raw, err_no, err)) {
            uint64_t pv = 0;
            if (!parse_cgroup_uint64(peak_raw, pv, err)) {
                return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED",
                    "Malformed NSJAIL leaf memory.peak: " + err);
            }
            post_leaf.memory_peak_bytes = pv;
        } else if (err_no != ENOENT) {
            return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED",
                "Unreadable NSJAIL leaf memory.peak: " + err);
        }
        if (ops_.read_file(*rec.leaf_path + "/memory.current", curr_raw, err_no, err)) {
            uint64_t cv = 0;
            if (!parse_cgroup_uint64(curr_raw, cv, err)) {
                return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED",
                    "Malformed NSJAIL leaf memory.current: " + err);
            }
            post_leaf.memory_current_bytes = cv;
        } else if (err_no != ENOENT) {
            return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED",
                "Unreadable NSJAIL leaf memory.current: " + err);
        }
    }

    attr.memory_peak_bytes = post_leaf.memory_peak_bytes;
    attr.memory_current_bytes = post_leaf.memory_current_bytes;

    MemoryEventsDelta leaf_local_d, leaf_hier_d;
    if (!compute_memory_events_delta(*rec.baseline.leaf_local, post_leaf.leaf_local, leaf_local_d, err) ||
        !compute_memory_events_delta(*rec.baseline.leaf_hier, post_leaf.leaf_hier, leaf_hier_d, err)) {
        return infra_fail(OomAttributionKind::AmbiguousOrInvalid, "CGROUP_TELEMETRY_FAILED", err);
    }

    // Rule 6: Reconcile hierarchical vs local deltas for structural consistency before trusting any user verdict
    auto check_hier_consistent = [](uint64_t p_hier, uint64_t p_loc, uint64_t l_hier, uint64_t l_loc) -> bool {
        if (l_hier < l_loc) return false;
        if (p_hier < p_loc) return false;
        if (p_hier < l_hier) return false;
        if (p_hier < p_loc + l_loc) return false;
        return true;
    };
    if (!check_hier_consistent(phase_hier_d.oom, phase_local_d.oom, leaf_hier_d.oom, leaf_local_d.oom) ||
        !check_hier_consistent(phase_hier_d.oom_kill, phase_local_d.oom_kill, leaf_hier_d.oom_kill, leaf_local_d.oom_kill) ||
        !check_hier_consistent(phase_hier_d.oom_group_kill, phase_local_d.oom_group_kill, leaf_hier_d.oom_group_kill, leaf_local_d.oom_group_kill) ||
        !check_hier_consistent(phase_hier_d.max, phase_local_d.max, leaf_hier_d.max, leaf_local_d.max)) {
        return infra_fail(
            OomAttributionKind::AmbiguousOrInvalid,
            "CGROUP_TELEMETRY_INCONSISTENT",
            "Inconsistent local vs hierarchical cgroup memory.events deltas");
    }

    // Rule 1: Any infrastructure-local OOM at slice / runner / broker / daemon / jobs takes strict precedence
    if (delta_has_oom_signal(slice_d)) {
        return infra_fail(OomAttributionKind::SliceOom, "SLICE_CGROUP_OOM",
            "Shared onlinejudge.slice memory.events.local OOM detected");
    }
    if (delta_has_oom_signal(runner_d)) {
        return infra_fail(OomAttributionKind::RunnerServiceOom, "RUNNER_SERVICE_CGROUP_OOM",
            "HTTP runner scope memory.events.local OOM detected");
    }
    if (delta_has_oom_signal(broker_d) || delta_has_oom_signal(daemon_d)) {
        return infra_fail(OomAttributionKind::DaemonOrServiceOom, "DAEMON_CGROUP_OOM",
            "Broker service or oj-daemon memory.events.local OOM detected");
    }
    if (delta_has_oom_signal(jobs_d)) {
        return infra_fail(OomAttributionKind::AggregateJobsOom, "AGGREGATE_CGROUP_OOM",
            "Aggregate oj-jobs memory.events.local OOM detected");
    }

    // Rule 2: Phase-parent local OOM must NEVER be overridden by simultaneous leaf OOM evidence
    if (delta_has_oom_signal(phase_local_d)) {
        return infra_fail(
            OomAttributionKind::PhaseParentOom,
            "PHASE_PARENT_CGROUP_OOM",
            "Phase parent local OOM detected; refusing to attribute to sandbox leaf");
    }

    // Rule 3 & Rule 5: Unexplained victim counter (e.g. oom_kill > 0 or hier OOM without leaf_local.oom > 0)
    if (leaf_local_d.oom == 0ULL &&
        (leaf_local_d.oom_kill > 0ULL || leaf_local_d.oom_group_kill > 0ULL ||
         delta_has_oom_signal(leaf_hier_d) || delta_has_oom_signal(phase_hier_d))) {
        return infra_fail(
            OomAttributionKind::HierarchicalVictimOom,
            "HIERARCHICAL_OOM_VICTIM",
            "Victim kill or hierarchical OOM observed without leaf-local oom origination");
    }

    attr.telemetry_valid = true;
    if (leaf_local_d.oom > 0ULL) {
        // Rule 4: Confirmed NSJAIL.<pid> leaf-local exhaustion (with or without oom_kill) and clean ancestors
        attr.oom_kind = OomAttributionKind::SandboxLocalOom;
        attr.fatal_infrastructure_failure = false;
        attr.status = (rec.id.phase == RunPhaseKind::Compile)
            ? "CompilationResourceLimitExceeded"
            : "MemoryLimitExceeded";
        return attr;
    }

    attr.oom_kind = OomAttributionKind::None;
    attr.fatal_infrastructure_failure = false;
    attr.status = "Success";
    return attr;
}

CgroupResult CgroupManager::cleanup_phase_cgroup(
    const PhaseCgroupHandle& handle,
    const ProcessSupervisionResult& process_supervision) {
    if (!initialized_) {
        return fail_cg("CGROUP_NOT_INITIALIZED", "Cgroup manager not initialized for cleanup");
    }
    if (!process_supervision.terminated_and_reaped) {
        return fail_cg(
            "ERR_CLEANUP_PRECONDITION_UNMET",
            "Refusing cgroup cleanup without verified process termination/reaping");
    }
    std::string auth_err;
    if (!is_authorized_handle(handle, auth_err)) {
        return fail_cg("ERR_INVALID_PHASE_HANDLE", auth_err);
    }
    const ManagedPhaseRecord& rec = *active_phase_;
    if (!is_safe_single_segment(rec.id.phase_name)) {
        return fail_cg("ERR_INVALID_JOB_ID", "Invalid phase cgroup name for cleanup");
    }

    const std::string expected_phase = jobs_parent_path_ + "/" + rec.id.phase_name;
    if (rec.phase_path != expected_phase) {
        return fail_cg("ERR_UNSAFE_PATH", "Phase cgroup path does not match delegated broker subtree");
    }

    std::string err;
    int err_no = 0;

    auto kill_and_wait_empty = [&](const std::string& dir, std::optional<std::pair<uint64_t, uint64_t>> expected_id) -> CgroupResult {
        bool exists = false, is_dir = false;
        uint64_t dev = 0, ino = 0;
        if (!ops_.stat_dir(dir, exists, is_dir, dev, ino, err)) {
            return fail_cg("CGROUP_CLEANUP_FAILED", err);
        }
        if (!exists) {
            return CgroupResult{true, "", ""};
        }
        if (!is_dir) {
            return fail_cg("CGROUP_CLEANUP_FAILED", "Expected cgroup directory during cleanup");
        }
        if (expected_id.has_value() && (dev != expected_id->first || ino != expected_id->second)) {
            return fail_cg("CGROUP_IDENTITY_CHANGED", "Cgroup identity changed before cgroup.kill cleanup");
        }

        // Recursive termination via cgroup.kill ONLY within verified broker-owned phase resources
        if (!ops_.write_file(dir + "/cgroup.kill", "1\n", err)) {
            return fail_cg("CGROUP_KILL_FAILED", "Failed triggering cgroup.kill on " + dir + ": " + err);
        }

        const uint64_t start_ms = monotonic_now_ms();
        bool populated = true;
        for (size_t attempt = 0; attempt < kCgroupKillPollMaxAttempts; ++attempt) {
            std::string ev_raw;
            if (!ops_.read_file(dir + "/cgroup.events", ev_raw, err_no, err)) {
                return fail_cg("CGROUP_CLEANUP_FAILED", "Failed reading cgroup.events during cleanup: " + err);
            }
            if (!parse_cgroup_events_populated(ev_raw, populated, err)) {
                return fail_cg("CGROUP_CLEANUP_FAILED", "Malformed cgroup.events during cleanup: " + err);
            }
            if (!populated) {
                return CgroupResult{true, "", ""};
            }
            if (monotonic_now_ms() - start_ms >= config_.kill_poll_timeout_ms) {
                break;
            }
            monotonic_sleep_ms(config_.kill_poll_interval_ms);
        }
        return fail_cg("CGROUP_STILL_POPULATED", "cgroup.events remained populated=1 after cgroup.kill: " + dir);
    };

    // 1. Inspect phase directory identity and remove known/residual descendants bottom-up
    bool p_exists = false, p_is_dir = false;
    uint64_t pd = 0, pi = 0;
    if (!ops_.stat_dir(expected_phase, p_exists, p_is_dir, pd, pi, err)) {
        return fail_cg("CGROUP_CLEANUP_FAILED", err);
    }
    if (p_exists) {
        if (!p_is_dir) {
            return fail_cg("CGROUP_CLEANUP_FAILED", "Phase cgroup path is not a directory");
        }
        if (pd != rec.phase_dev || pi != rec.phase_ino) {
            return fail_cg("CGROUP_IDENTITY_CHANGED", "Phase cgroup (dev, ino) changed before cleanup");
        }

        std::vector<std::string> children;
        if (!ops_.list_subdirs(expected_phase, children, err)) {
            return fail_cg("CGROUP_CLEANUP_FAILED", err);
        }
        for (const auto& child : children) {
            if (!is_safe_single_segment(child) || !is_valid_nsjail_leaf_name(child)) {
                return fail_cg("CGROUP_UNEXPECTED_CHILD",
                    "Unexpected or unverified child cgroup inside phase directory: " + child);
            }
            if (rec.leaf_name.has_value() && child != *rec.leaf_name) {
                return fail_cg("CGROUP_UNEXPECTED_CHILD",
                    "Child cgroup name does not match tracked NSJAIL leaf identity: " + child);
            }
            const std::string child_path = expected_phase + "/" + child;
            std::optional<std::pair<uint64_t, uint64_t>> child_id;
            if (rec.has_attached_leaf() && child == *rec.leaf_name) {
                child_id = std::make_pair(rec.leaf_dev, rec.leaf_ino);
            }
            const CgroupResult ck = kill_and_wait_empty(child_path, child_id);
            if (!ck.ok) return ck;
            if (!ops_.rmdir_dir(child_path, err)) {
                return fail_cg("CGROUP_CLEANUP_FAILED", "Failed removing NSJAIL leaf cgroup: " + err);
            }
        }

        const CgroupResult pk = kill_and_wait_empty(expected_phase, std::make_pair(rec.phase_dev, rec.phase_ino));
        if (!pk.ok) return pk;
        if (!ops_.rmdir_dir(expected_phase, err)) {
            return fail_cg("CGROUP_CLEANUP_FAILED", "Failed removing phase cgroup: " + err);
        }
    }

    // Verify phase subtree is absent afterward
    bool still_exists = false, still_dir = false;
    uint64_t fd_dev = 0, fd_ino = 0;
    if (!ops_.stat_dir(expected_phase, still_exists, still_dir, fd_dev, fd_ino, err) || still_exists) {
        return fail_cg("CGROUP_CLEANUP_FAILED", "Phase cgroup subtree remained present or unverified after cleanup");
    }

    // Ensure aggregate oj-jobs configuration stayed intact before releasing active_phase_
    const CgroupResult agg_ok = check_aggregate_limits_readonly();
    if (!agg_ok.ok) {
        return agg_ok;
    }

    active_phase_.reset();
    return CgroupResult{true, "", ""};
}

CgroupResult CgroupManager::kill_phase_cgroup(const PhaseCgroupHandle& handle) {
    std::string auth_err;
    if (!is_authorized_handle(handle, auth_err)) {
        return CgroupResult{false, "ERR_INVALID_PHASE_HANDLE", auth_err};
    }
    const ManagedPhaseRecord& rec = *active_phase_;
    std::string err;
    if (rec.has_attached_leaf()) {
        bool lex = false, lisd = false;
        uint64_t ldev = 0, lino = 0;
        if (ops_.stat_dir(*rec.leaf_path, lex, lisd, ldev, lino, err) && lex && lisd &&
            ldev == rec.leaf_dev && lino == rec.leaf_ino) {
            (void)ops_.write_file(*rec.leaf_path + "/cgroup.kill", "1\n", err);
        }
    }
    bool pex = false, pisd = false;
    uint64_t pdev = 0, pino = 0;
    if (!ops_.stat_dir(rec.phase_path, pex, pisd, pdev, pino, err) || !pex || !pisd ||
        pdev != rec.phase_dev || pino != rec.phase_ino) {
        return CgroupResult{false, "CGROUP_IDENTITY_MISMATCH", "Phase cgroup identity changed before cgroup.kill"};
    }
    if (!ops_.write_file(rec.phase_path + "/cgroup.kill", "1\n", err)) {
        return CgroupResult{false, "CGROUP_KILL_FAILED", "Failed writing cgroup.kill on phase cgroup: " + err};
    }
    return CgroupResult{true, "", ""};
}

}  // namespace oj::broker
