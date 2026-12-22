#include "filesystem.hpp"

#include <array>
#include <cerrno>
#include <fcntl.h>
#include <linux/openat2.h>
#include <linux/stat.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef STATX_MNT_ID
#define STATX_MNT_ID 0x00001000U
#endif
#ifndef AT_EMPTY_PATH
#define AT_EMPTY_PATH 0x1000
#endif

#ifndef RESOLVE_NO_XDEV
#define RESOLVE_NO_XDEV 0x01
#endif
#ifndef RESOLVE_NO_MAGICLINKS
#define RESOLVE_NO_MAGICLINKS 0x02
#endif
#ifndef RESOLVE_NO_SYMLINKS
#define RESOLVE_NO_SYMLINKS 0x04
#endif
#ifndef RESOLVE_BENEATH
#define RESOLVE_BENEATH 0x08
#endif

namespace oj::broker {

namespace {

int raw_openat2(int dirfd, const char* path, const struct open_how* how, size_t size) {
#ifdef SYS_openat2
    return static_cast<int>(::syscall(SYS_openat2, dirfd, path, how, size));
#elif defined(__NR_openat2)
    return static_cast<int>(::syscall(__NR_openat2, dirfd, path, how, size));
#else
    (void)dirfd;
    (void)path;
    (void)how;
    (void)size;
    errno = ENOSYS;
    return -1;
#endif
}

FsResult map_openat2_errno(int err_no, const char* context) {
    if (err_no == EXDEV) {
        return FsResult{false, err_no, "ERR_MOUNT_CROSSING", std::string(context) + ": unexpected mount or root boundary crossing"};
    }
    if (err_no == ELOOP) {
        return FsResult{false, err_no, "ERR_SYMLINK_DETECTED", std::string(context) + ": symlink or magic link rejected"};
    }
    if (err_no == ENOENT) {
        return FsResult{false, err_no, "ERR_MISSING_PATH", std::string(context) + ": path does not exist"};
    }
    if (err_no == EEXIST) {
        return FsResult{false, err_no, "ERR_PATH_EXISTS", std::string(context) + ": target already exists"};
    }
    if (err_no == ENOTDIR) {
        return FsResult{false, err_no, "ERR_NOT_DIRECTORY", std::string(context) + ": non-directory encountered"};
    }
    if (err_no == EACCES || err_no == EPERM) {
        return FsResult{false, err_no, "ERR_PERMISSION_DENIED", std::string(context) + ": permission denied"};
    }
    if (err_no == ENOSYS) {
        return FsResult{false, err_no, "ERR_PRIMITIVE_UNAVAILABLE", std::string(context) + ": openat2 kernel primitive unavailable"};
    }
    return FsResult{false, err_no, "ERR_FILESYSTEM_OP_FAILED", std::string(context) + ": openat2 failed (errno=" + std::to_string(err_no) + ")"};
}

bool check_ancestor_security(
    const struct stat& st,
    bool is_sticky_tmp_allowed,
    std::string& err_msg) {
    if (!S_ISDIR(st.st_mode)) {
        err_msg = "Ancestor path is not a directory";
        return false;
    }
    const mode_t perms = st.st_mode & 07777;
    if (is_sticky_tmp_allowed && (perms & S_ISVTX) != 0 && (perms & 0777) == 0777) {
        // Standard sticky /tmp in isolated non-root tests when Explicitly configured
        if (st.st_uid != 0 && st.st_uid != ::geteuid()) {
            err_msg = "Sticky temporary ancestor has unexpected owner";
            return false;
        }
        return true;
    }
    if ((perms & 0022) != 0) {
        err_msg = "Ancestor directory has unsafe group or world write permissions";
        return false;
    }
    return true;
}

}  // namespace

bool is_safe_single_segment(std::string_view name) noexcept {
    if (name.empty() || name.size() > 255u) {
        return false;
    }
    if (name == "." || name == "..") {
        return false;
    }
    for (char ch : name) {
        if (ch == '\0' || ch == '/' || ch == '\\') {
            return false;
        }
    }
    return true;
}

bool is_safe_relative_subpath(std::string_view rel_path) noexcept {
    if (rel_path.empty() || rel_path.size() > 4096u) {
        return false;
    }
    if (rel_path.front() == '/' || rel_path.back() == '/') {
        return false;
    }
    size_t start = 0;
    while (start < rel_path.size()) {
        const size_t slash = rel_path.find('/', start);
        const std::string_view seg = (slash == std::string_view::npos)
            ? rel_path.substr(start)
            : rel_path.substr(start, slash - start);
        if (!is_safe_single_segment(seg)) {
            return false;
        }
        if (slash == std::string_view::npos) {
            break;
        }
        start = slash + 1u;
    }
    return true;
}

bool query_fd_mnt_id(int fd, uint64_t& out_mnt_id) noexcept {
    out_mnt_id = 0;
    if (fd < 0) return false;
#ifdef SYS_statx
    struct statx sx{};
    if (::syscall(SYS_statx, fd, "", AT_EMPTY_PATH, STATX_MNT_ID, &sx) == 0 &&
        (sx.stx_mask & STATX_MNT_ID) != 0) {
        out_mnt_id = static_cast<uint64_t>(sx.stx_mnt_id);
        return true;
    }
#endif
    return false;
}

bool query_at_mnt_id(int dirfd, const char* rel_path, uint64_t& out_mnt_id) noexcept {
    out_mnt_id = 0;
    if (dirfd < 0 || rel_path == nullptr) return false;
#ifdef SYS_statx
    struct statx sx{};
    if (::syscall(SYS_statx, dirfd, rel_path, AT_SYMLINK_NOFOLLOW, STATX_MNT_ID, &sx) == 0 &&
        (sx.stx_mask & STATX_MNT_ID) != 0) {
        out_mnt_id = static_cast<uint64_t>(sx.stx_mnt_id);
        return true;
    }
#endif
    return false;
}

FsResult openat2_strict(
    int dirfd,
    const char* rel_path,
    uint64_t flags,
    uint64_t mode,
    uint64_t resolve_mask,
    UniqueFd& out_fd) {
    out_fd.reset();
    if (rel_path == nullptr || rel_path[0] == '\0') {
        return FsResult{false, EINVAL, "ERR_INVALID_PATH", "Relative path pointer is empty"};
    }

    struct open_how how{};
    how.flags = flags | static_cast<uint64_t>(O_CLOEXEC);
    how.mode = mode;
    how.resolve = resolve_mask;

    int raw = -1;
    while (true) {
        raw = raw_openat2(dirfd, rel_path, &how, sizeof(how));
        if (raw >= 0 || errno != EINTR) {
            break;
        }
    }
    if (raw < 0) {
        return map_openat2_errno(errno, "openat2");
    }
    out_fd.reset(raw);
    return FsResult{true, 0, "", ""};
}

FsResult open_beneath_pinned(
    int dirfd,
    std::string_view rel_path,
    uint64_t flags,
    uint64_t mode,
    UniqueFd& out_fd) {
    out_fd.reset();
    if (dirfd < 0) {
        return FsResult{false, EBADF, "ERR_INVALID_FD", "Invalid parent directory descriptor"};
    }
    if (!is_safe_relative_subpath(rel_path)) {
        return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Unsafe relative path rejected before syscall"};
    }
    const std::string owned(rel_path);
    const uint64_t resolve_mask =
        RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV;
    return openat2_strict(dirfd, owned.c_str(), flags, mode, resolve_mask, out_fd);
}

FsResult verify_fd_statfs(int fd, std::optional<uint64_t> expected_magic, uint64_t& out_magic) {
    out_magic = 0;
    if (fd < 0) {
        return FsResult{false, EBADF, "ERR_INVALID_FD", "Invalid fd for fstatfs"};
    }
    struct statfs sfs{};
    if (::fstatfs(fd, &sfs) != 0) {
        return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstatfs failed"};
    }
    out_magic = static_cast<uint64_t>(sfs.f_type);
    if (expected_magic.has_value() && out_magic != *expected_magic) {
        return FsResult{
            false,
            EINVAL,
            "ERR_UNEXPECTED_FS_TYPE",
            "Filesystem magic mismatch (expected=" + std::to_string(*expected_magic) +
                ", got=" + std::to_string(out_magic) + ")"};
    }
    return FsResult{true, 0, "", ""};
}

FsResult pin_trusted_root_dir(
    const std::string& abs_path,
    const RootPinOptions& opts,
    PinnedDir& out_dir) {
    out_dir = PinnedDir{};
    if (abs_path.empty() || abs_path.front() != '/' || abs_path.find('\0') != std::string::npos ||
        abs_path.find('\\') != std::string::npos) {
        return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Trusted root path must be a normalized absolute POSIX path"};
    }

    std::vector<std::string> components;
    if (abs_path.size() > 1u) {
        size_t pos = 1u;
        while (pos < abs_path.size()) {
            const size_t next = abs_path.find('/', pos);
            const std::string_view seg = (next == std::string::npos)
                ? std::string_view(abs_path).substr(pos)
                : std::string_view(abs_path).substr(pos, next - pos);
            if (!is_safe_single_segment(seg)) {
                return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Trusted root path contains unsafe or empty segment"};
            }
            components.emplace_back(seg);
            if (next == std::string::npos) {
                break;
            }
            pos = next + 1u;
        }
    }

    UniqueFd cur(::open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    if (!cur) {
        return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "Failed opening filesystem root '/'"};
    }
    struct stat root_st{};
    if (::fstat(cur.get(), &root_st) != 0) {
        return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat('/') failed"};
    }
    if (!S_ISDIR(root_st.st_mode) || root_st.st_uid != 0 || (root_st.st_mode & 0022) != 0) {
        return FsResult{false, EPERM, "ERR_UNSAFE_ANCESTOR", "Filesystem root '/' failed ownership or permission check"};
    }

    std::string built = "/";
    for (size_t i = 0; i < components.size(); ++i) {
        const std::string& seg = components[i];
        const bool is_final = (i + 1u == components.size());

        // While locating the trusted root itself, disallow symlinks/magiclinks/beneath escapes
        // without blocking legitimate mount transitions (no RESOLVE_NO_XDEV here).
        UniqueFd next_fd;
        const FsResult step = openat2_strict(
            cur.get(),
            seg.c_str(),
            O_RDONLY | O_DIRECTORY | O_CLOEXEC,
            0,
            RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
            next_fd);
        if (!step.ok) {
            return step;
        }

        struct stat st{};
        if (::fstat(next_fd.get(), &st) != 0) {
            return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat failed during root traversal"};
        }

        if (built == "/") {
            built.append(seg);
        } else {
            built.push_back('/');
            built.append(seg);
        }

        if (!is_final) {
            const size_t depth = i + 1u;  // 1-based depth below '/'
            if (opts.ancestor_policy == AncestorWritablePolicy::StrictRootOnly && st.st_uid != 0) {
                return FsResult{false, EPERM, "ERR_UNSAFE_ANCESTOR", "Ancestor directory must be owned by root"};
            } else if (opts.ancestor_policy == AncestorWritablePolicy::DelegatedCgroupBoundary) {
                const bool sticky_tmp = opts.allow_sticky_tmp_ancestor && built == "/tmp";
                if (!sticky_tmp) {
                    const size_t bound = opts.delegated_boundary_depth.value_or(components.size());
                    const uid_t d_uid = opts.delegated_owner_uid.value_or(0);
                    if (depth < bound) {
                        if (st.st_uid != 0) {
                            return FsResult{false, EPERM, "ERR_UNSAFE_ANCESTOR", "Cgroup ancestor above delegated boundary must be owned by root"};
                        }
                    } else if (depth == bound) {
                        if (st.st_uid != 0 && st.st_uid != d_uid) {
                            return FsResult{false, EPERM, "ERR_UNSAFE_ANCESTOR", "Unexpected owner at delegated cgroup boundary"};
                        }
                    } else {
                        if (st.st_uid != d_uid) {
                            return FsResult{false, EPERM, "ERR_UNSAFE_ANCESTOR", "Unexpected owner inside delegated cgroup subtree"};
                        }
                    }
                }
            }
            const bool allow_sticky_tmp =
                ((opts.ancestor_policy == AncestorWritablePolicy::AllowStickyTestTmp) ||
                 (opts.ancestor_policy == AncestorWritablePolicy::DelegatedCgroupBoundary && opts.allow_sticky_tmp_ancestor)) &&
                built == "/tmp";
            std::string sec_err;
            if (!check_ancestor_security(st, allow_sticky_tmp, sec_err)) {
                return FsResult{false, EPERM, "ERR_UNSAFE_ANCESTOR", sec_err + ": " + built};
            }
        } else {
            if (!S_ISDIR(st.st_mode)) {
                return FsResult{false, ENOTDIR, "ERR_NOT_DIRECTORY", "Trusted root target is not a directory"};
            }
            if (opts.expected_root_uid.has_value()) {
                const bool uid_ok =
                    (st.st_uid == *opts.expected_root_uid) ||
                    (opts.alt_expected_root_uid.has_value() && st.st_uid == *opts.alt_expected_root_uid);
                if (!uid_ok) {
                    return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS", "Trusted root owner UID mismatch"};
                }
            }
            if (opts.ancestor_policy == AncestorWritablePolicy::StrictRootOnly &&
                !opts.expected_root_uid.has_value() && st.st_uid != 0) {
                return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS", "Trusted root must be owned by root"};
            }
            if (opts.reject_group_or_world_write_on_root && (st.st_mode & 0022) != 0) {
                return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS", "Trusted root cannot be group or world writable"};
            }
            if (opts.required_root_mode.has_value() && (st.st_mode & 0777) != *opts.required_root_mode) {
                return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS", "Trusted root mode does not match required permissions"};
            }
        }

        cur = std::move(next_fd);
        root_st = st;
    }

    uint64_t fs_magic = 0;
    const FsResult sfs_res = verify_fd_statfs(cur.get(), opts.expected_fs_magic, fs_magic);
    if (!sfs_res.ok) {
        return sfs_res;
    }

    uint64_t root_mnt = 0;
    const bool has_mnt = query_fd_mnt_id(cur.get(), root_mnt);

    out_dir.fd = std::move(cur);
    out_dir.dev = root_st.st_dev;
    out_dir.ino = root_st.st_ino;
    out_dir.uid = root_st.st_uid;
    out_dir.mode = root_st.st_mode & 07777;
    out_dir.fs_type = fs_magic;
    out_dir.mnt_id = root_mnt;
    out_dir.has_mnt_id = has_mnt;
    out_dir.resolved_path = built;
    return FsResult{true, 0, "", ""};
}

FsResult open_pinned_subdir(
    const PinnedDir& parent,
    std::string_view child_name,
    PinnedDir& out_dir) {
    out_dir = PinnedDir{};
    if (!parent.valid()) {
        return FsResult{false, EBADF, "ERR_INVALID_FD", "Parent directory is not pinned"};
    }
    if (!is_safe_relative_subpath(child_name)) {
        return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Unsafe subdirectory name rejected"};
    }

    UniqueFd child_fd;
    const FsResult open_res = open_beneath_pinned(
        parent.fd.get(),
        child_name,
        O_RDONLY | O_DIRECTORY | O_CLOEXEC,
        0,
        child_fd);
    if (!open_res.ok) {
        return open_res;
    }

    struct stat st{};
    if (::fstat(child_fd.get(), &st) != 0) {
        return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat failed on child directory"};
    }
    if (!S_ISDIR(st.st_mode)) {
        return FsResult{false, ENOTDIR, "ERR_NOT_DIRECTORY", "Opened child is not a directory"};
    }
    if (st.st_dev != parent.dev) {
        return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING", "Unexpected mount crossing opening subdirectory"};
    }
    uint64_t child_mnt = 0;
    const bool has_mnt = query_fd_mnt_id(child_fd.get(), child_mnt);
    if (parent.has_mnt_id && has_mnt && child_mnt != parent.mnt_id) {
        return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING", "Same-device bind mount crossing detected opening subdirectory"};
    }

    uint64_t fs_magic = 0;
    const FsResult sfs_res = verify_fd_statfs(child_fd.get(), parent.fs_type, fs_magic);
    if (!sfs_res.ok) {
        return sfs_res;
    }

    out_dir.fd = std::move(child_fd);
    out_dir.dev = st.st_dev;
    out_dir.ino = st.st_ino;
    out_dir.uid = st.st_uid;
    out_dir.mode = st.st_mode & 07777;
    out_dir.fs_type = fs_magic;
    out_dir.mnt_id = child_mnt;
    out_dir.has_mnt_id = has_mnt;
    out_dir.resolved_path = parent.resolved_path == "/"
        ? ("/" + std::string(child_name))
        : (parent.resolved_path + "/" + std::string(child_name));
    return FsResult{true, 0, "", ""};
}

FsResult read_pinned_regular_file(
    const PinnedDir& parent,
    std::string_view rel_path,
    size_t max_bytes,
    std::string& out_content,
    std::optional<uid_t> expected_uid,
    bool forbid_hardlinks,
    bool forbid_group_world_write) {
    out_content.clear();
    if (!parent.valid()) {
        return FsResult{false, EBADF, "ERR_INVALID_FD", "Parent directory is not pinned"};
    }
    if (!is_safe_relative_subpath(rel_path)) {
        return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Unsafe relative file path rejected"};
    }

    // Open with O_NONBLOCK first using openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV),
    // then immediately fstat before calling read() so FIFOs/devices/sockets are never read or waited on.
    UniqueFd fd;
    const FsResult open_res = open_beneath_pinned(
        parent.fd.get(),
        rel_path,
        O_RDONLY | O_NONBLOCK | O_CLOEXEC,
        0,
        fd);
    if (!open_res.ok) {
        return open_res;
    }

    struct stat st{};
    if (::fstat(fd.get(), &st) != 0) {
        return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fstat failed on opened file"};
    }
    if (!S_ISREG(st.st_mode)) {
        return FsResult{false, EINVAL, "ERR_NOT_REGULAR_FILE", "Target is not a regular file (FIFO/device/socket rejected)"};
    }
    if (st.st_dev != parent.dev) {
        return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING", "Unexpected mount crossing reading file"};
    }
    uint64_t file_mnt = 0;
    if (parent.has_mnt_id && query_fd_mnt_id(fd.get(), file_mnt) && file_mnt != parent.mnt_id) {
        return FsResult{false, EXDEV, "ERR_MOUNT_CROSSING", "Same-device bind mount crossing detected reading file"};
    }
    if (expected_uid.has_value() && st.st_uid != *expected_uid) {
        return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS", "File ownership mismatch"};
    }
    if (forbid_hardlinks && st.st_nlink != 1) {
        return FsResult{false, EPERM, "ERR_HARDLINK_FORBIDDEN", "Unexpected hard-linked file (nlink != 1)"};
    }
    if (forbid_group_world_write && (st.st_mode & 0022) != 0) {
        return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS", "File has forbidden group or world write bits"};
    }

    std::array<char, 4096> buf{};
    while (true) {
        const ssize_t n = ::read(fd.get(), buf.data(), buf.size());
        if (n < 0) {
            if (errno == EINTR) continue;
            return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "read() failed on pinned regular file"};
        }
        if (n == 0) {
            break;
        }
        if (out_content.size() + static_cast<size_t>(n) > max_bytes) {
            out_content.clear();
            return FsResult{false, EFBIG, "ERR_FILE_TOO_LARGE", "Pinned regular file exceeded bounded read limit"};
        }
        out_content.append(buf.data(), static_cast<size_t>(n));
    }

    return FsResult{true, 0, "", ""};
}

FsResult write_pinned_exclusive_file(
    const PinnedDir& parent,
    std::string_view name,
    mode_t mode,
    std::string_view content,
    bool fsync_file) {
    if (!parent.valid()) {
        return FsResult{false, EBADF, "ERR_INVALID_FD", "Parent directory is not pinned"};
    }
    if (!is_safe_single_segment(name)) {
        return FsResult{false, EINVAL, "ERR_UNSAFE_PATH", "Exclusive file name must be a single safe segment"};
    }

    UniqueFd fd;
    const FsResult open_res = open_beneath_pinned(
        parent.fd.get(),
        name,
        O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC,
        mode,
        fd);
    if (!open_res.ok) {
        return open_res;
    }

    struct stat st{};
    if (::fstat(fd.get(), &st) != 0 || !S_ISREG(st.st_mode) || st.st_dev != parent.dev) {
        return FsResult{false, EPERM, "ERR_INVALID_PERMISSIONS", "Newly created file failed descriptor check"};
    }

    size_t offset = 0;
    while (offset < content.size()) {
        const ssize_t n = ::write(fd.get(), content.data() + offset, content.size() - offset);
        if (n < 0) {
            if (errno == EINTR) continue;
            return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "write() failed on exclusive file"};
        }
        if (n == 0) {
            return FsResult{false, EIO, "ERR_FILESYSTEM_OP_FAILED", "Zero-byte write on exclusive file"};
        }
        offset += static_cast<size_t>(n);
    }

    if (fsync_file) {
        while (::fsync(fd.get()) != 0) {
            if (errno == EINTR) continue;
            return FsResult{false, errno, "ERR_DURABILITY_FAILED", "fsync() failed writing file"};
        }
    }

    if (::fchmod(fd.get(), mode) != 0) {
        return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "fchmod() failed setting exact file mode"};
    }

    const int raw_fd = fd.release();
    if (::close(raw_fd) != 0) {
        return FsResult{false, errno, "ERR_FILESYSTEM_OP_FAILED", "close() failed writing file"};
    }
    return FsResult{true, 0, "", ""};
}

}  // namespace oj::broker
