#include "release.hpp"

#include "limits.hpp"

#include <array>
#include <cerrno>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/openat2.h>
#include <set>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace oj::broker {

namespace {

ReleaseResult fail_rel(std::string code, std::string msg) {
    return ReleaseResult{false, std::move(code), std::move(msg)};
}

bool check_readlink_exact(int dirfd, const char* name, std::string_view expected_target, std::string& err_msg) {
    std::array<char, PATH_MAX> buf{};
    const ssize_t n = ::readlinkat(dirfd, name, buf.data(), buf.size() - 1u);
    if (n < 0) {
        err_msg = std::string("Missing or invalid required symlink: ") + name;
        return false;
    }
    const std::string_view actual(buf.data(), static_cast<size_t>(n));
    if (actual != expected_target) {
        err_msg = std::string("Unexpected symlink target for ") + name;
        return false;
    }
    return true;
}

bool validate_nonwritable_regular_or_dir(
    const struct stat& st,
    uid_t expected_uid,
    bool expect_dir,
    bool require_exec,
    std::string& err_msg) {
    if (expect_dir && !S_ISDIR(st.st_mode)) {
        err_msg = "Expected non-symlink directory";
        return false;
    }
    if (!expect_dir && !S_ISREG(st.st_mode)) {
        err_msg = "Expected non-symlink regular file";
        return false;
    }
    if (st.st_uid != expected_uid) {
        err_msg = "Unexpected owner UID inside release";
        return false;
    }
    if ((st.st_mode & (S_ISUID | S_ISGID)) != 0) {
        err_msg = "Forbidden setuid/setgid bit inside release";
        return false;
    }
    if ((st.st_mode & 0022) != 0) {
        err_msg = "Group or world writable path forbidden inside release";
        return false;
    }
    if (require_exec && (st.st_mode & 0111) == 0) {
        err_msg = "Required binary is not executable";
        return false;
    }
    return true;
}

bool check_fd_mount_match(int fd, const PinnedDir& anchor) noexcept {
    if (!anchor.has_mnt_id) return true;
    uint64_t mnt = 0;
    return query_fd_mnt_id(fd, mnt) && mnt == anchor.mnt_id;
}

bool check_at_mount_match(int dirfd, const char* name, const PinnedDir& anchor) noexcept {
    if (!anchor.has_mnt_id) return true;
    uint64_t mnt = 0;
    return query_at_mnt_id(dirfd, name, mnt) && mnt == anchor.mnt_id;
}

bool check_pinned_dir_integrity(const PinnedDir& dir, uid_t expected_uid, dev_t expected_dev, bool has_expected_mnt, uint64_t expected_mnt, const char* label, ReleaseResult& err_out) {
    if (!dir.valid()) {
        err_out = fail_rel("ERR_RELEASE_VERIFY_FAILED", std::string("Invalid directory descriptor for ") + label);
        return false;
    }
    if (dir.uid != expected_uid || (dir.mode & (S_ISUID | S_ISGID | 0022)) != 0) {
        err_out = fail_rel("ERR_INVALID_PERMISSIONS", std::string(label) + " must be non-writable, zero-privilege, owned by expected UID");
        return false;
    }
    if (dir.dev != expected_dev) {
        err_out = fail_rel("ERR_MOUNT_CROSSING", std::string(label) + " crossed device boundary");
        return false;
    }
    if (has_expected_mnt) {
        if (!dir.has_mnt_id || dir.mnt_id != expected_mnt) {
            err_out = fail_rel("ERR_MOUNT_CROSSING", std::string(label) + " crossed mount boundary");
            return false;
        }
    }
    return true;
}

ReleaseResult open_executable_pinned(
    const PinnedDir& bin_dir,
    const char* name,
    uid_t expected_uid,
    UniqueFd& out_fd) {
    out_fd.reset();
    UniqueFd fd;
    const FsResult orr = open_beneath_pinned(bin_dir.fd.get(), name, O_RDONLY | O_NONBLOCK | O_CLOEXEC, 0, fd);
    if (!orr.ok) {
        return fail_rel(orr.error_code, std::string("Missing or unsafe binary bin/") + name + ": " + orr.error_message);
    }
    struct stat st{};
    if (::fstat(fd.get(), &st) != 0) {
        return fail_rel("ERR_RELEASE_VERIFY_FAILED", std::string("fstat failed on bin/") + name);
    }
    std::string err_msg;
    if (!validate_nonwritable_regular_or_dir(st, expected_uid, false, true, err_msg) ||
        st.st_dev != bin_dir.dev || st.st_nlink != 1) {
        const std::string code =
            (st.st_uid != expected_uid || (st.st_mode & (S_ISUID | S_ISGID | 0022)) != 0)
                ? "ERR_INVALID_PERMISSIONS"
                : "ERR_RELEASE_INVALID_BINARY";
        return fail_rel(code, std::string("Invalid bin/") + name + ": " + err_msg);
    }
    if (!check_fd_mount_match(fd.get(), bin_dir)) {
        return fail_rel("ERR_MOUNT_CROSSING", std::string("Executable bin/") + name + " crossed bind-mount boundary");
    }
    out_fd = std::move(fd);
    return ReleaseResult{true, "", ""};
}

enum class TreeKind {
    RootfsLang,
    ToolchainLang,
    RunnerPayload,
};

bool compute_relative_normalized_path(
    std::string_view from_rel_file,
    std::string_view raw_target,
    std::string& out_rel) {
    out_rel.clear();
    if (raw_target.empty() || raw_target.front() == '/' ||
        raw_target.find('\0') != std::string_view::npos ||
        raw_target.find('\\') != std::string_view::npos) {
        return false;
    }

    std::vector<std::string> stack;
    const size_t last_slash = from_rel_file.rfind('/');
    if (last_slash != std::string_view::npos) {
        const std::string_view parent = from_rel_file.substr(0, last_slash);
        size_t pos = 0;
        while (pos < parent.size()) {
            const size_t next = parent.find('/', pos);
            const std::string_view seg = (next == std::string_view::npos)
                ? parent.substr(pos)
                : parent.substr(pos, next - pos);
            if (!seg.empty()) {
                stack.emplace_back(seg);
            }
            if (next == std::string_view::npos) break;
            pos = next + 1u;
        }
    }

    size_t pos = 0;
    while (pos < raw_target.size()) {
        const size_t next = raw_target.find('/', pos);
        const std::string_view seg = (next == std::string_view::npos)
            ? raw_target.substr(pos)
            : raw_target.substr(pos, next - pos);
        if (seg.empty()) {
            if (next == std::string_view::npos || next + 1u == raw_target.size()) {
                break;
            }
            return false;
        }
        if (seg == ".") {
            // stays at current dir
        } else if (seg == "..") {
            if (stack.empty()) {
                return false;  // Escapes scope root!
            }
            stack.pop_back();
        } else {
            if (!is_safe_single_segment(seg)) {
                return false;
            }
            stack.emplace_back(seg);
        }
        if (next == std::string_view::npos) break;
        pos = next + 1u;
    }

    for (size_t i = 0; i < stack.size(); ++i) {
        if (i > 0) out_rel.push_back('/');
        out_rel.append(stack[i]);
    }
    return true;
}

bool normalize_abs_subpath(std::string_view rel_tail, std::string& out_rel) {
    out_rel.clear();
    if (rel_tail.find('\0') != std::string_view::npos || rel_tail.find('\\') != std::string_view::npos) {
        return false;
    }
    std::vector<std::string> stack;
    size_t pos = 0;
    while (pos < rel_tail.size()) {
        const size_t next = rel_tail.find('/', pos);
        const std::string_view seg = (next == std::string_view::npos)
            ? rel_tail.substr(pos)
            : rel_tail.substr(pos, next - pos);
        if (seg.empty() || seg == ".") {
            // ignore redundant slashes / dots inside /opt/toolchain/...
        } else if (seg == "..") {
            if (stack.empty()) return false;
            stack.pop_back();
        } else {
            if (!is_safe_single_segment(seg)) return false;
            stack.emplace_back(seg);
        }
        if (next == std::string_view::npos) break;
        pos = next + 1u;
    }
    for (size_t i = 0; i < stack.size(); ++i) {
        if (i > 0) out_rel.push_back('/');
        out_rel.append(stack[i]);
    }
    return true;
}

/**
 * Resolves a symlink resolution chain starting inside either RootfsLang or ToolchainLang
 * without following symlinks on the host outside those pinned roots.
 * Detects host escapes, loops, dangling targets, cross-mount jumps, wrong owners, and S_ISUID/S_ISGID.
 */
ReleaseResult resolve_release_symlink_chain(
    const PinnedDir& rfs_lang,
    const PinnedDir& tc_lang,
    std::string_view lang,
    TreeKind start_scope,
    const std::string& start_rel,
    std::string_view initial_target,
    uid_t expected_uid,
    dev_t expected_dev,
    bool has_expected_mnt,
    uint64_t expected_mnt,
    bool require_executable_final,
    std::string_view lang_bin_hint) {
    auto scope_label = [](TreeKind k) -> const char* {
        return (k == TreeKind::RootfsLang) ? "rootfs" : "toolchains";
    };
    auto fail_sym = [&](const std::string& code, std::string_view classification, const std::string& target, const std::string& detail = "") {
        std::string msg = "[" + std::string(classification) + "] lang=" + std::string(lang) +
                          " scope=" + scope_label(start_scope) +
                          " symlink=" + start_rel +
                          " target=" + target;
        if (!detail.empty()) {
            msg += " (" + detail + ")";
        }
        return fail_rel(code, msg);
    };

    // Allow special container mount-point symlink rootfs/<lang>/tmp -> sandbox/tmp
    if (start_scope == TreeKind::RootfsLang && start_rel == "tmp") {
        if (initial_target == "sandbox/tmp") {
            return ReleaseResult{true, "", ""};
        }
        return fail_sym("ERR_SYMLINK_DETECTED", "DISALLOWED_TMP_TARGET", std::string(initial_target));
    }
    // Optional merged-usr compatibility symlinks at top of rootfs/<lang>
    if (start_scope == TreeKind::RootfsLang && start_rel == "sbin" && initial_target != "usr/sbin") {
        return fail_sym("ERR_SYMLINK_DETECTED", "DISALLOWED_SBIN_TARGET", std::string(initial_target));
    }
    if (start_scope == TreeKind::RootfsLang &&
        start_rel == (std::string("usr/bin/") + std::string(lang_bin_hint))) {
        const std::string expected_tc = "/opt/toolchain/bin/" + std::string(lang_bin_hint);
        if (initial_target != expected_tc &&
            initial_target.rfind("/opt/toolchain/", 0) != 0) {
            return fail_sym("ERR_SYMLINK_DETECTED", "DISALLOWED_PRIMARY_BINARY_TARGET", std::string(initial_target));
        }
    }

    auto scope_key = [](TreeKind k, const std::string& rel) -> std::string {
        return std::string(k == TreeKind::RootfsLang ? "R:" : "T:") + rel;
    };

    std::set<std::string> visited;
    visited.insert(scope_key(start_scope, start_rel));

    TreeKind cur_scope = start_scope;
    std::string cur_rel = start_rel;
    std::string cur_target(initial_target);

    for (size_t hop = 0; hop < kMaxReleaseSymlinkHops; ++hop) {
        TreeKind next_scope = cur_scope;
        std::string next_rel;

        if (!cur_target.empty() && cur_target.front() == '/') {
            if (cur_scope == TreeKind::RootfsLang && cur_target.rfind("/opt/toolchain/", 0) == 0) {
                next_scope = TreeKind::ToolchainLang;
                if (!normalize_abs_subpath(std::string_view(cur_target).substr(15u), next_rel)) {
                    return fail_sym("ERR_SYMLINK_DETECTED", "PATH_ESCAPE", cur_target, "escaping /opt/toolchain target");
                }
            } else if (cur_scope == TreeKind::RootfsLang && cur_target == "/opt/toolchain") {
                next_scope = TreeKind::ToolchainLang;
                next_rel.clear();
            } else {
                return fail_sym("ERR_SYMLINK_DETECTED", "UNEXPECTED_ABSOLUTE_LINK", cur_target);
            }
        } else {
            if (!compute_relative_normalized_path(cur_rel, cur_target, next_rel)) {
                return fail_sym("ERR_SYMLINK_DETECTED", "PATH_ESCAPE", cur_target, "relative target escapes scope");
            }
        }

        if (next_scope == TreeKind::RootfsLang && next_rel == "tmp") {
            return fail_sym("ERR_SYMLINK_DETECTED", "DISALLOWED_TMP_TARGET", cur_target);
        }

        const PinnedDir& scope_dir = (next_scope == TreeKind::RootfsLang) ? rfs_lang : tc_lang;

        // If resolving directly to scope root directory
        if (next_rel.empty()) {
            if (require_executable_final) {
                return fail_rel("ERR_RELEASE_INVALID_BINARY", "Expected executable target, symlink resolved to directory root");
            }
            return ReleaseResult{true, "", ""};
        }

        // Walk segments beneath scope_dir without following symlinks on intermediate directories
        std::vector<std::string> segs;
        size_t pos = 0;
        while (pos < next_rel.size()) {
            const size_t slash = next_rel.find('/', pos);
            segs.emplace_back(slash == std::string::npos
                ? next_rel.substr(pos)
                : next_rel.substr(pos, slash - pos));
            if (slash == std::string::npos) break;
            pos = slash + 1u;
        }

        UniqueFd cur_dir;
        const FsResult root_dup = openat2_strict(
            scope_dir.fd.get(),
            ".",
            O_RDONLY | O_DIRECTORY | O_CLOEXEC,
            0,
            RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
            cur_dir);
        if (!root_dup.ok) {
            return fail_rel(root_dup.error_code, root_dup.error_message);
        }

        for (size_t i = 0; i + 1u < segs.size(); ++i) {
            UniqueFd sub;
            const FsResult step = open_beneath_pinned(
                cur_dir.get(), segs[i], O_RDONLY | O_DIRECTORY | O_CLOEXEC, 0, sub);
            if (!step.ok) {
                if (step.err_no == ENOENT) {
                    return fail_sym("ERR_SYMLINK_DETECTED", "DANGLING_TARGET", cur_target,
                        "missing intermediate " + segs[i] + " in " + next_rel);
                }
                if (step.err_no == ELOOP) {
                    return fail_sym("ERR_SYMLINK_DETECTED", "SYMLINK_LOOP", cur_target,
                        "intermediate " + segs[i] + " in " + next_rel);
                }
                return fail_sym(step.error_code, "INTERMEDIATE_ERROR", cur_target, step.error_message);
            }
            struct stat ist{};
            if (::fstat(sub.get(), &ist) != 0 ||
                ist.st_dev != expected_dev ||
                ist.st_uid != expected_uid ||
                (ist.st_mode & (S_ISUID | S_ISGID | 0022)) != 0) {
                return fail_rel("ERR_INVALID_PERMISSIONS", "Unsafe intermediate directory in symlink chain: " + next_rel);
            }
            if (has_expected_mnt) {
                uint64_t imnt = 0;
                if (!query_fd_mnt_id(sub.get(), imnt) || imnt != expected_mnt) {
                    return fail_rel("ERR_MOUNT_CROSSING", "Intermediate symlink component crossed mount boundary");
                }
            }
            cur_dir = std::move(sub);
        }

        const std::string& leaf = segs.back();
        struct stat lst{};
        if (::fstatat(cur_dir.get(), leaf.c_str(), &lst, AT_SYMLINK_NOFOLLOW) != 0) {
            if (errno == ENOENT) {
                return fail_sym("ERR_SYMLINK_DETECTED", "DANGLING_TARGET", cur_target, "resolved=" + next_rel);
            }
            return fail_sym("ERR_RELEASE_VERIFY_FAILED", "STAT_FAILED", cur_target, "resolved=" + next_rel);
        }
        if (lst.st_dev != expected_dev) {
            return fail_sym("ERR_MOUNT_CROSSING", "CROSS_DEVICE", cur_target, "resolved=" + next_rel);
        }
        if (has_expected_mnt) {
            uint64_t lmnt = 0;
            if (!query_at_mnt_id(cur_dir.get(), leaf.c_str(), lmnt) || lmnt != expected_mnt) {
                return fail_sym("ERR_MOUNT_CROSSING", "CROSS_MOUNT", cur_target, "resolved=" + next_rel);
            }
        }
        if (lst.st_uid != expected_uid) {
            return fail_sym("ERR_INVALID_PERMISSIONS", "OWNER_MISMATCH", cur_target, "resolved=" + next_rel);
        }

        if (S_ISLNK(lst.st_mode)) {
            if (!visited.insert(scope_key(next_scope, next_rel)).second) {
                return fail_sym("ERR_SYMLINK_DETECTED", "SYMLINK_LOOP", cur_target, "resolved=" + next_rel);
            }
            std::array<char, PATH_MAX> nbuf{};
            const ssize_t nlen = ::readlinkat(cur_dir.get(), leaf.c_str(), nbuf.data(), nbuf.size() - 1u);
            if (nlen <= 0) {
                return fail_rel("ERR_SYMLINK_DETECTED", "Failed reading intermediate symlink: " + next_rel);
            }
            cur_scope = next_scope;
            cur_rel = std::move(next_rel);
            cur_target.assign(nbuf.data(), static_cast<size_t>(nlen));
            continue;
        }

        if (S_ISDIR(lst.st_mode)) {
            if (require_executable_final) {
                return fail_rel("ERR_RELEASE_INVALID_BINARY", "Expected executable, symlink resolved to directory: " + next_rel);
            }
            if ((lst.st_mode & (S_ISUID | S_ISGID | 0022)) != 0) {
                return fail_rel("ERR_INVALID_PERMISSIONS", "Symlink target directory has writable/setid permissions: " + next_rel);
            }
            return ReleaseResult{true, "", ""};
        }
        if (S_ISREG(lst.st_mode)) {
            if ((lst.st_mode & (S_ISUID | S_ISGID | 0022)) != 0) {
                return fail_rel("ERR_INVALID_PERMISSIONS", "Symlink target file has writable/setid permissions: " + next_rel);
            }
            if (require_executable_final && (lst.st_mode & 0111) == 0) {
                return fail_rel("ERR_RELEASE_INVALID_BINARY", "Symlink target executable lacks execute bit: " + next_rel);
            }
            return ReleaseResult{true, "", ""};
        }
        return fail_rel("ERR_INVALID_PERMISSIONS", "Symlink resolved to forbidden special file: " + next_rel);
    }

    return fail_rel("ERR_SYMLINK_DETECTED", "Symlink chain exceeded maximum hop bound (" + std::to_string(kMaxReleaseSymlinkHops) + ")");
}

ReleaseResult open_toolchain_tool_pinned(
    const PinnedDir& rfs_lang,
    const PinnedDir& tc_lang,
    std::string_view lang,
    const char* tool_name,
    uid_t expected_uid,
    dev_t expected_dev,
    bool has_expected_mnt,
    uint64_t expected_mnt,
    std::string_view lang_bin_hint) {
    PinnedDir tc_bin;
    if (!open_pinned_subdir(tc_lang, "bin", tc_bin).ok) {
        return fail_rel("ERR_RELEASE_VERIFY_FAILED", "Missing toolchains/<lang>/bin directory");
    }
    struct stat st{};
    if (::fstatat(tc_bin.fd.get(), tool_name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
        return fail_rel("ERR_MISSING_PATH", std::string("Missing required toolchain executable bin/") + tool_name);
    }
    if (S_ISLNK(st.st_mode)) {
        if (st.st_uid != expected_uid) {
            return fail_rel("ERR_INVALID_PERMISSIONS", std::string("Toolchain binary symlink owner mismatch: bin/") + tool_name);
        }
        if (!check_at_mount_match(tc_bin.fd.get(), tool_name, tc_bin)) {
            return fail_rel("ERR_MOUNT_CROSSING", std::string("Toolchain binary symlink crossed mount boundary: bin/") + tool_name);
        }
        std::array<char, PATH_MAX> lbuf{};
        const ssize_t ln = ::readlinkat(tc_bin.fd.get(), tool_name, lbuf.data(), lbuf.size() - 1u);
        if (ln <= 0) {
            return fail_rel("ERR_SYMLINK_DETECTED", std::string("Unreadable symlink for bin/") + tool_name);
        }
        return resolve_release_symlink_chain(
            rfs_lang,
            tc_lang,
            lang,
            TreeKind::ToolchainLang,
            std::string("bin/") + tool_name,
            std::string_view(lbuf.data(), static_cast<size_t>(ln)),
            expected_uid,
            expected_dev,
            has_expected_mnt,
            expected_mnt,
            true,
            lang_bin_hint);
    }
    UniqueFd tool_fd;
    return open_executable_pinned(tc_bin, tool_name, expected_uid, tool_fd);
}

ReleaseResult audit_tree_bounded(
    const PinnedDir& tree_root,
    const PinnedDir& rfs_lang,
    const PinnedDir& tc_lang,
    std::string_view lang,
    TreeKind kind,
    std::string_view lang_bin,
    uid_t expected_uid,
    dev_t expected_dev,
    bool has_expected_mnt,
    uint64_t expected_mnt,
    size_t max_entries,
    size_t max_depth,
    size_t depth,
    size_t& visited_count,
    const std::string& rel_prefix,
    bool check_no_env_or_backend = false) {
    if (depth > max_depth) {
        return fail_rel("ERR_RELEASE_DEPTH_EXCEEDED", "Release subtree exceeds bounded verification depth");
    }

    UniqueFd scan_fd;
    const FsResult op = openat2_strict(
        tree_root.fd.get(),
        ".",
        O_RDONLY | O_DIRECTORY | O_CLOEXEC,
        0,
        RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
        scan_fd);
    if (!op.ok) {
        return fail_rel(op.error_code, op.error_message);
    }

    DIR* dirp = ::fdopendir(scan_fd.release());
    if (!dirp) {
        return fail_rel("ERR_RELEASE_VERIFY_FAILED", "fdopendir failed during release verification");
    }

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
                return fail_rel("ERR_RELEASE_VERIFY_FAILED", "readdir failed during release verification");
            }
            break;
        }
        const std::string_view name(ent->d_name);
        if (name == "." || name == "..") {
            continue;
        }
        if (!is_safe_single_segment(name)) {
            return fail_rel("ERR_RELEASE_UNSAFE_NAME", "Unsafe filename inside release tree");
        }
        if (++visited_count > max_entries) {
            return fail_rel("ERR_RELEASE_TOO_MANY_ENTRIES", "Release verification exceeded entry audit bound");
        }

        const std::string child_rel = rel_prefix.empty() ? std::string(name) : (rel_prefix + "/" + std::string(name));

        if (check_no_env_or_backend) {
            if (name == "backend" || name.rfind(".env", 0) == 0) {
                return fail_rel("ERR_RELEASE_FORBIDDEN_FILE", "Forbidden backend or .env file inside release payload: " + child_rel);
            }
        }

        struct stat st{};
        if (::fstatat(tree_root.fd.get(), ent->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            return fail_rel("ERR_RELEASE_VERIFY_FAILED", "fstatat failed during release verification: " + child_rel);
        }
        if (st.st_dev != expected_dev) {
            return fail_rel("ERR_MOUNT_CROSSING", "Unexpected mount crossing inside release: " + child_rel);
        }
        if (!check_at_mount_match(tree_root.fd.get(), ent->d_name, tree_root)) {
            return fail_rel("ERR_MOUNT_CROSSING", "Unexpected same-device bind mount inside release: " + child_rel);
        }
        if (st.st_uid != expected_uid) {
            return fail_rel("ERR_INVALID_PERMISSIONS", "Non-owner file inside release: " + child_rel);
        }

        if (S_ISLNK(st.st_mode)) {
            if (check_no_env_or_backend) {
                return fail_rel("ERR_SYMLINK_DETECTED", "Unexpected symlink inside runner payload: " + child_rel);
            }
            std::array<char, PATH_MAX> lbuf{};
            const ssize_t ln = ::readlinkat(tree_root.fd.get(), ent->d_name, lbuf.data(), lbuf.size() - 1u);
            if (ln <= 0) {
                return fail_rel("ERR_SYMLINK_DETECTED", "Unreadable symlink inside release: " + child_rel);
            }
            const std::string_view target(lbuf.data(), static_cast<size_t>(ln));
            const ReleaseResult chain_res = resolve_release_symlink_chain(
                rfs_lang,
                tc_lang,
                lang,
                kind,
                child_rel,
                target,
                expected_uid,
                expected_dev,
                has_expected_mnt,
                expected_mnt,
                false,
                lang_bin);
            if (!chain_res.ok) {
                return chain_res;
            }
            continue;
        }

        if (S_ISDIR(st.st_mode)) {
            if ((st.st_mode & (S_ISUID | S_ISGID | 0022)) != 0) {
                return fail_rel("ERR_INVALID_PERMISSIONS", "Writable or setid directory inside release: " + child_rel);
            }
            PinnedDir sub;
            const FsResult sub_res = open_pinned_subdir(tree_root, name, sub);
            if (!sub_res.ok) {
                return fail_rel(sub_res.error_code, sub_res.error_message);
            }
            const ReleaseResult rec = audit_tree_bounded(
                sub,
                rfs_lang,
                tc_lang,
                lang,
                kind,
                lang_bin,
                expected_uid,
                expected_dev,
                has_expected_mnt,
                expected_mnt,
                max_entries,
                max_depth,
                depth + 1u,
                visited_count,
                child_rel,
                check_no_env_or_backend);
            if (!rec.ok) return rec;
            continue;
        }

        if (S_ISREG(st.st_mode)) {
            if ((st.st_mode & (S_ISUID | S_ISGID | 0022)) != 0) {
                return fail_rel("ERR_INVALID_PERMISSIONS", "Writable or setid regular file inside release: " + child_rel);
            }
            continue;
        }

        return fail_rel("ERR_INVALID_PERMISSIONS", "Special file (FIFO/device/socket) forbidden inside release: " + child_rel);
    }

    return ReleaseResult{true, "", ""};
}

}  // namespace

ReleaseResult verify_and_pin_release(
    const std::string& releases_root,
    const std::string& release_id,
    const ReleaseVerifyOptions& opts,
    PinnedRelease& out_release) {
    out_release = PinnedRelease{};
    if (!is_safe_single_segment(release_id)) {
        return fail_rel("ERR_UNSAFE_PATH", "Invalid release_id segment");
    }

    RootPinOptions root_opts;
    root_opts.ancestor_policy = opts.ancestor_policy;
    root_opts.expected_root_uid = opts.expected_owner_uid;
    root_opts.reject_group_or_world_write_on_root = true;

    PinnedDir releases_dir;
    const FsResult r_pin = pin_trusted_root_dir(releases_root, root_opts, releases_dir);
    if (!r_pin.ok) {
        return fail_rel(r_pin.error_code, r_pin.error_message);
    }

    PinnedDir rel_dir;
    const FsResult sub_pin = open_pinned_subdir(releases_dir, release_id, rel_dir);
    if (!sub_pin.ok) {
        return fail_rel(sub_pin.error_code, sub_pin.error_message);
    }

    if (rel_dir.uid != opts.expected_owner_uid || (rel_dir.mode & (S_ISUID | S_ISGID | 0022)) != 0) {
        return fail_rel("ERR_INVALID_PERMISSIONS", "Release directory must be non-writable and owned by expected UID");
    }
    const bool has_expected_mnt = rel_dir.has_mnt_id;
    const uint64_t expected_mnt = rel_dir.mnt_id;
    ReleaseResult dir_chk;

    // 1. Verify bin/nsjail (and bin/oj-broker when required)
    PinnedDir bin_dir;
    const FsResult bin_res = open_pinned_subdir(rel_dir, "bin", bin_dir);
    if (!bin_res.ok) {
        return fail_rel(bin_res.error_code, "Missing or invalid release bin/ directory");
    }
    if (!check_pinned_dir_integrity(bin_dir, opts.expected_owner_uid, rel_dir.dev, has_expected_mnt, expected_mnt, "bin/", dir_chk)) {
        return dir_chk;
    }

    UniqueFd nsjail_fd;
    const ReleaseResult nj_res = open_executable_pinned(bin_dir, "nsjail", opts.expected_owner_uid, nsjail_fd);
    if (!nj_res.ok) {
        return nj_res;
    }

    UniqueFd broker_fd;
    if (opts.require_broker_binary) {
        const ReleaseResult br_res = open_executable_pinned(bin_dir, "oj-broker", opts.expected_owner_uid, broker_fd);
        if (!br_res.ok) {
            return br_res;
        }
    }

    // 2. Verify runner/ payload (no .env*, no backend/, and all 6 required seccomp .kafel policies)
    PinnedDir runner_dir;
    const FsResult run_res = open_pinned_subdir(rel_dir, "runner", runner_dir);
    if (!run_res.ok) {
        return fail_rel(run_res.error_code, "Missing or invalid release runner/ directory");
    }
    if (!check_pinned_dir_integrity(runner_dir, opts.expected_owner_uid, rel_dir.dev, has_expected_mnt, expected_mnt, "runner/", dir_chk)) {
        return dir_chk;
    }
    {
        size_t visited = 0;
        const ReleaseResult r_audit = audit_tree_bounded(
            runner_dir,
            runner_dir,
            runner_dir,
            "runner",
            TreeKind::RunnerPayload,
            "",
            opts.expected_owner_uid,
            rel_dir.dev,
            has_expected_mnt,
            expected_mnt,
            opts.max_audit_entries,
            opts.max_audit_depth,
            0,
            visited,
            "",
            true);
        if (!r_audit.ok) {
            return r_audit;
        }
    }

    PinnedDir seccomp_dir;
    const FsResult sec_res = open_pinned_subdir(runner_dir, "config/seccomp", seccomp_dir);
    if (!sec_res.ok) {
        return fail_rel(sec_res.error_code, "Missing or invalid runner/config/seccomp directory");
    }
    if (!check_pinned_dir_integrity(seccomp_dir, opts.expected_owner_uid, rel_dir.dev, has_expected_mnt, expected_mnt, "runner/config/seccomp", dir_chk)) {
        return dir_chk;
    }

    std::unordered_map<std::string, std::string> policies;
    for (const char* key : {"compile", "c", "cpp", "python", "java", "javascript"}) {
        const std::string fname = std::string(key) + ".kafel";
        std::string policy_text;
        const FsResult pf = read_pinned_regular_file(
            seccomp_dir,
            fname,
            kMaxSeccompPolicyBytes,
            policy_text,
            opts.expected_owner_uid,
            true,
            true);
        if (!pf.ok) {
            return fail_rel(pf.error_code, "Missing or invalid seccomp policy runner/config/seccomp/" + fname + ": " + pf.error_message);
        }
        if (policy_text.empty()) {
            return fail_rel("ERR_EMPTY_SECCOMP_POLICY", "Empty seccomp policy: " + fname);
        }
        policies.emplace(key, std::move(policy_text));
    }

    // 3. Verify rootfs/ and toolchains/ for all 5 languages
    PinnedDir rootfs_dir;
    const FsResult rfs_res = open_pinned_subdir(rel_dir, "rootfs", rootfs_dir);
    if (!rfs_res.ok) {
        return fail_rel(rfs_res.error_code.empty() ? "ERR_RELEASE_VERIFY_FAILED" : rfs_res.error_code,
            "Missing or invalid release rootfs/ directory: " + rfs_res.error_message);
    }
    if (!check_pinned_dir_integrity(rootfs_dir, opts.expected_owner_uid, rel_dir.dev, has_expected_mnt, expected_mnt, "rootfs/", dir_chk)) {
        return dir_chk;
    }

    PinnedDir toolchains_dir;
    const FsResult tc_res = open_pinned_subdir(rel_dir, "toolchains", toolchains_dir);
    if (!tc_res.ok) {
        return fail_rel(tc_res.error_code.empty() ? "ERR_RELEASE_VERIFY_FAILED" : tc_res.error_code,
            "Missing or invalid release toolchains/ directory: " + tc_res.error_message);
    }
    if (!check_pinned_dir_integrity(toolchains_dir, opts.expected_owner_uid, rel_dir.dev, has_expected_mnt, expected_mnt, "toolchains/", dir_chk)) {
        return dir_chk;
    }

    size_t audit_entries = 0;
    for (const char* lang : {"c", "cpp", "python", "java", "javascript"}) {
        const auto spec = language_spec_for_profile(ResourceProfileKind::AzureSmall, lang);
        if (!spec.has_value()) {
            return fail_rel("INTERNAL_ERROR", "Missing language spec");
        }

        PinnedDir rfs_lang;
        const FsResult rl = open_pinned_subdir(rootfs_dir, lang, rfs_lang);
        if (!rl.ok) {
            return fail_rel(rl.error_code, std::string("Missing rootfs/") + lang + ": " + rl.error_message);
        }
        const std::string rfs_label = std::string("rootfs/") + lang;
        if (!check_pinned_dir_integrity(rfs_lang, opts.expected_owner_uid, rel_dir.dev, has_expected_mnt, expected_mnt, rfs_label.c_str(), dir_chk)) {
            return dir_chk;
        }

        PinnedDir tc_lang;
        const FsResult tl = open_pinned_subdir(toolchains_dir, lang, tc_lang);
        if (!tl.ok) {
            return fail_rel(tl.error_code, std::string("Missing toolchains/") + lang + ": " + tl.error_message);
        }
        const std::string tc_label = std::string("toolchains/") + lang;
        if (!check_pinned_dir_integrity(tc_lang, opts.expected_owner_uid, rel_dir.dev, has_expected_mnt, expected_mnt, tc_label.c_str(), dir_chk)) {
            return dir_chk;
        }

        std::string passwd_data;
        const FsResult pw = read_pinned_regular_file(
            rfs_lang, "etc/passwd", 65536u, passwd_data, opts.expected_owner_uid, false, true);
        if (!pw.ok) {
            return fail_rel(pw.error_code, std::string("Missing rootfs/") + lang + "/etc/passwd");
        }

        // Required rootfs compatibility symlinks (verified via safe chain resolution; optional sbin checked if present)
        std::string sym_err;
        if (!check_readlink_exact(rfs_lang.fd.get(), "bin", "usr/bin", sym_err) ||
            !check_readlink_exact(rfs_lang.fd.get(), "lib", "usr/lib", sym_err) ||
            !check_readlink_exact(rfs_lang.fd.get(), "lib64", "usr/lib64", sym_err) ||
            !check_readlink_exact(rfs_lang.fd.get(), "tmp", "sandbox/tmp", sym_err)) {
            return fail_rel("ERR_SYMLINK_DETECTED", std::string("rootfs/") + lang + ": " + sym_err);
        }
        struct stat sbin_st{};
        if (::fstatat(rfs_lang.fd.get(), "sbin", &sbin_st, AT_SYMLINK_NOFOLLOW) == 0) {
            if (!S_ISLNK(sbin_st.st_mode) || !check_readlink_exact(rfs_lang.fd.get(), "sbin", "usr/sbin", sym_err)) {
                return fail_rel("ERR_SYMLINK_DETECTED", std::string("rootfs/") + lang + ": unexpected sbin link");
            }
        }

        PinnedDir rfs_usr_bin;
        if (!open_pinned_subdir(rfs_lang, "usr/bin", rfs_usr_bin).ok) {
            return fail_rel("ERR_RELEASE_VERIFY_FAILED", std::string("Missing rootfs/") + lang + "/usr/bin");
        }
        // Verify primary language binary symlink resolves through /opt/toolchain to real executable
        const ReleaseResult rfs_bin_chain = resolve_release_symlink_chain(
            rfs_lang,
            tc_lang,
            lang,
            TreeKind::RootfsLang,
            "usr/bin/" + spec->toolchain_primary_bin,
            std::string("/opt/toolchain/bin/") + spec->toolchain_primary_bin,
            opts.expected_owner_uid,
            rel_dir.dev,
            has_expected_mnt,
            expected_mnt,
            true,
            spec->toolchain_primary_bin);
        if (!rfs_bin_chain.ok) {
            return rfs_bin_chain;
        }
        const std::string expected_tc_target = "/opt/toolchain/bin/" + spec->toolchain_primary_bin;
        if (!check_readlink_exact(rfs_usr_bin.fd.get(), spec->toolchain_primary_bin.c_str(), expected_tc_target, sym_err)) {
            return fail_rel("ERR_SYMLINK_DETECTED", std::string("rootfs/") + lang + "/usr/bin: " + sym_err);
        }

        // Verify libc.so.6 exists in rootfs/<lang>/usr/lib/x86_64-linux-gnu/
        PinnedDir rfs_lib64;
        if (!open_pinned_subdir(rfs_lang, "usr/lib/x86_64-linux-gnu", rfs_lib64).ok) {
            return fail_rel("ERR_RELEASE_VERIFY_FAILED", std::string("Missing libc directory in rootfs/") + lang);
        }
        struct stat libc_st{};
        if (::fstatat(rfs_lib64.fd.get(), "libc.so.6", &libc_st, AT_SYMLINK_NOFOLLOW) != 0 ||
            (!S_ISREG(libc_st.st_mode) && !S_ISLNK(libc_st.st_mode))) {
            return fail_rel("ERR_RELEASE_VERIFY_FAILED", std::string("Missing libc.so.6 in rootfs/") + lang);
        }

        if (std::string_view(lang) == "java") {
            PinnedDir java_etc;
            if (!open_pinned_subdir(rfs_lang, "etc/java-17-openjdk", java_etc).ok) {
                return fail_rel("ERR_RELEASE_VERIFY_FAILED", "Missing rootfs/java/etc/java-17-openjdk");
            }
        }

        const ReleaseResult rfs_audit = audit_tree_bounded(
            rfs_lang,
            rfs_lang,
            tc_lang,
            lang,
            TreeKind::RootfsLang,
            spec->toolchain_primary_bin,
            opts.expected_owner_uid,
            rel_dir.dev,
            has_expected_mnt,
            expected_mnt,
            opts.max_audit_entries,
            opts.max_audit_depth,
            0,
            audit_entries,
            "");
        if (!rfs_audit.ok) {
            return rfs_audit;
        }

        // Verify complete required compiler/runtime executable set per build-rootfs.sh
        std::vector<const char*> required_tools;
        const std::string_view lsv(lang);
        if (lsv == "c") {
            required_tools = {"gcc", "as", "ld"};
        } else if (lsv == "cpp") {
            required_tools = {"g++", "gcc", "as", "ld"};
        } else if (lsv == "python") {
            required_tools = {"python3"};
        } else if (lsv == "java") {
            required_tools = {"javac", "java"};
        } else if (lsv == "javascript") {
            required_tools = {"node"};
        }
        for (const char* tool : required_tools) {
            const ReleaseResult t_res = open_toolchain_tool_pinned(
                rfs_lang,
                tc_lang,
                lang,
                tool,
                opts.expected_owner_uid,
                rel_dir.dev,
                has_expected_mnt,
                expected_mnt,
                spec->toolchain_primary_bin);
            if (!t_res.ok) {
                return fail_rel(t_res.error_code,
                    std::string("Invalid toolchain binary toolchains/") + lang + "/bin/" + tool + ": " + t_res.error_message);
            }
        }

        const ReleaseResult tc_audit = audit_tree_bounded(
            tc_lang,
            rfs_lang,
            tc_lang,
            lang,
            TreeKind::ToolchainLang,
            spec->toolchain_primary_bin,
            opts.expected_owner_uid,
            rel_dir.dev,
            has_expected_mnt,
            expected_mnt,
            opts.max_audit_entries,
            opts.max_audit_depth,
            0,
            audit_entries,
            "");
        if (!tc_audit.ok) {
            return tc_audit;
        }
    }

    out_release.release_id = release_id;
    out_release.canonical_path = rel_dir.resolved_path;
    out_release.release_root = std::move(rel_dir);
    out_release.nsjail_exec_fd = std::move(nsjail_fd);
    out_release.broker_exec_fd = std::move(broker_fd);
    out_release.seccomp_policies = std::move(policies);
    return ReleaseResult{true, "", ""};
}

ReleaseResult resolve_symlink_and_pin_release_once(
    const std::string& symlink_path,
    const std::string& expected_releases_root,
    const ReleaseVerifyOptions& opts,
    PinnedRelease& out_release) {
    out_release = PinnedRelease{};
    if (symlink_path.empty() || symlink_path.front() != '/' ||
        expected_releases_root.empty() || expected_releases_root.front() != '/') {
        return fail_rel("ERR_UNSAFE_PATH", "Release symlink and expected releases root must be absolute paths");
    }

    const size_t slash = symlink_path.rfind('/');
    if (slash == std::string::npos || slash == 0u || slash + 1u >= symlink_path.size()) {
        return fail_rel("ERR_UNSAFE_PATH", "Invalid release symlink parent path");
    }
    const std::string parent_path = symlink_path.substr(0, slash);
    const std::string link_name = symlink_path.substr(slash + 1u);
    if (!is_safe_single_segment(link_name)) {
        return fail_rel("ERR_UNSAFE_PATH", "Invalid release symlink name");
    }

    RootPinOptions parent_opts;
    parent_opts.ancestor_policy = opts.ancestor_policy;
    parent_opts.expected_root_uid = opts.expected_owner_uid;
    parent_opts.reject_group_or_world_write_on_root = true;

    PinnedDir link_parent;
    const FsResult lp = pin_trusted_root_dir(parent_path, parent_opts, link_parent);
    if (!lp.ok) {
        return fail_rel(lp.error_code, lp.error_message);
    }

    struct stat lst{};
    if (::fstatat(link_parent.fd.get(), link_name.c_str(), &lst, AT_SYMLINK_NOFOLLOW) != 0) {
        return fail_rel("ERR_MISSING_PATH", "Release symlink missing");
    }
    if (!S_ISLNK(lst.st_mode) || lst.st_uid != opts.expected_owner_uid) {
        return fail_rel("ERR_INVALID_PERMISSIONS", "Release pointer must be an owner-controlled symbolic link");
    }

    std::array<char, PATH_MAX> raw_target{};
    const ssize_t n = ::readlinkat(link_parent.fd.get(), link_name.c_str(), raw_target.data(), raw_target.size() - 1u);
    if (n <= 0) {
        return fail_rel("ERR_SYMLINK_DETECTED", "Failed reading release symlink target");
    }
    std::string target(raw_target.data(), static_cast<size_t>(n));
    while (target.size() > 1u && target.back() == '/') {
        target.pop_back();
    }

    std::string norm_releases = expected_releases_root;
    while (norm_releases.size() > 1u && norm_releases.back() == '/') {
        norm_releases.pop_back();
    }

    std::string release_id;
    if (target.front() == '/') {
        const std::string prefix = norm_releases + "/";
        if (target.rfind(prefix, 0) != 0) {
            return fail_rel("ERR_UNSAFE_PATH", "Release symlink target points outside expected releases directory");
        }
        release_id = target.substr(prefix.size());
    } else {
        // Support relative target like "releases/<id>" when parent is /opt/onlinejudge
        if (target.rfind("releases/", 0) == 0 && (parent_path + "/releases") == norm_releases) {
            release_id = target.substr(9u);
        } else {
            return fail_rel("ERR_UNSAFE_PATH", "Disallowed relative release symlink target");
        }
    }

    if (!is_safe_single_segment(release_id)) {
        return fail_rel("ERR_UNSAFE_PATH", "Resolved release target must be a direct single segment beneath releases/");
    }

    return verify_and_pin_release(norm_releases, release_id, opts, out_release);
}

}  // namespace oj::broker
