#include "../filesystem.hpp"

#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <iostream>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace {

using namespace oj::broker;

int g_tests_run = 0;
int g_tests_failed = 0;

#define EXPECT_TRUE(cond)                                                                      \
    do {                                                                                       \
        if (!(cond)) {                                                                         \
            std::cerr << "FAIL " << __func__ << ":" << __LINE__ << " (" << #cond << ")\n";    \
            return false;                                                                      \
        }                                                                                      \
    } while (0)

#define EXPECT_EQ(a, b)                                                                        \
    do {                                                                                       \
        const auto& _va = (a);                                                                 \
        const auto& _vb = (b);                                                                 \
        if (!(_va == _vb)) {                                                                   \
            std::cerr << "FAIL " << __func__ << ":" << __LINE__ << " (" << #a << " != " << #b \
                      << ")\n";                                                                \
            return false;                                                                      \
        }                                                                                      \
    } while (0)

struct TempDirGuard {
    std::string path;

    explicit TempDirGuard(const char* prefix) {
        std::string tmpl = std::string("/tmp/") + prefix + "-XXXXXX";
        std::vector<char> buf(tmpl.begin(), tmpl.end());
        buf.push_back('\0');
        char* created = ::mkdtemp(buf.data());
        if (created != nullptr) {
            path = created;
        }
    }

    ~TempDirGuard() {
        cleanup_recursive(path);
    }

    static void cleanup_recursive(const std::string& p) {
        if (p.empty()) return;
        struct stat st{};
        if (::lstat(p.c_str(), &st) != 0) return;
        if (S_ISDIR(st.st_mode)) {
            ::chmod(p.c_str(), 0700);
            DIR* d = ::opendir(p.c_str());
            if (d != nullptr) {
                while (const struct dirent* ent = ::readdir(d)) {
                    if (std::strcmp(ent->d_name, ".") == 0 || std::strcmp(ent->d_name, "..") == 0) {
                        continue;
                    }
                    cleanup_recursive(p + "/" + ent->d_name);
                }
                ::closedir(d);
            }
            ::rmdir(p.c_str());
        } else {
            ::unlink(p.c_str());
        }
    }
};

RootPinOptions test_pin_opts(std::optional<mode_t> exact_mode = std::nullopt) {
    RootPinOptions opts;
    opts.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    opts.expected_root_uid = ::geteuid();
    opts.required_root_mode = exact_mode;
    return opts;
}

bool test_segment_and_subpath_validation() {
    EXPECT_TRUE(is_safe_single_segment("main.cpp"));
    EXPECT_TRUE(is_safe_single_segment("job-123"));
    EXPECT_TRUE(!is_safe_single_segment(""));
    EXPECT_TRUE(!is_safe_single_segment("."));
    EXPECT_TRUE(!is_safe_single_segment(".."));
    EXPECT_TRUE(!is_safe_single_segment("a/b"));
    EXPECT_TRUE(!is_safe_single_segment("a\\b"));
    EXPECT_TRUE(!is_safe_single_segment(std::string_view("a\0b", 3)));

    EXPECT_TRUE(is_safe_relative_subpath("runner/config/seccomp/cpp.kafel"));
    EXPECT_TRUE(!is_safe_relative_subpath(""));
    EXPECT_TRUE(!is_safe_relative_subpath("/etc/passwd"));
    EXPECT_TRUE(!is_safe_relative_subpath("a/"));
    EXPECT_TRUE(!is_safe_relative_subpath("a//b"));
    EXPECT_TRUE(!is_safe_relative_subpath("a/../b"));
    EXPECT_TRUE(!is_safe_relative_subpath("./main.cpp"));
    EXPECT_TRUE(!is_safe_relative_subpath("a\\b"));
    EXPECT_TRUE(!is_safe_relative_subpath(std::string_view("sub/a\0b", 7)));
    return true;
}

bool test_trusted_root_acquisition_and_ancestors() {
    TempDirGuard base("oj-fs-root");
    EXPECT_TRUE(!base.path.empty());

    // 1. Valid pinned directory beneath /tmp with AllowStickyTestTmp
    const std::string good_root = base.path + "/good";
    EXPECT_EQ(::mkdir(good_root.c_str(), 0700), 0);
    PinnedDir pinned;
    EXPECT_TRUE(pin_trusted_root_dir(good_root, test_pin_opts(0700), pinned).ok);
    EXPECT_TRUE(pinned.valid());
    EXPECT_EQ(pinned.mode, static_cast<mode_t>(0700));
    EXPECT_TRUE((::fcntl(pinned.fd.get(), F_GETFD) & FD_CLOEXEC) != 0);

    // 2. StrictRootOnly rejects /tmp because /tmp is 01777
    PinnedDir strict_fail;
    RootPinOptions strict_opts;
    strict_opts.ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
    EXPECT_TRUE(!pin_trusted_root_dir(good_root, strict_opts, strict_fail).ok);

    // 3. Symlinked ancestor and symlinked target rejected
    const std::string sym_dir = base.path + "/sym_dir";
    EXPECT_EQ(::symlink(good_root.c_str(), sym_dir.c_str()), 0);
    PinnedDir sym_fail;
    const FsResult sym_res = pin_trusted_root_dir(sym_dir, test_pin_opts(), sym_fail);
    EXPECT_TRUE(!sym_res.ok);
    EXPECT_EQ(sym_res.error_code, "ERR_SYMLINK_DETECTED");

    const std::string sym_anc_child = sym_dir + "/child";
    EXPECT_EQ(::mkdir((good_root + "/child").c_str(), 0700), 0);
    EXPECT_TRUE(!pin_trusted_root_dir(sym_anc_child, test_pin_opts(), sym_fail).ok);

    // 4. Non-sticky writable ancestor rejected
    const std::string writable_anc = base.path + "/writable_anc";
    EXPECT_EQ(::mkdir(writable_anc.c_str(), 0775), 0);
    EXPECT_EQ(::chmod(writable_anc.c_str(), 0775), 0);
    const std::string child_under_writable = writable_anc + "/leaf";
    EXPECT_EQ(::mkdir(child_under_writable.c_str(), 0700), 0);
    const FsResult w_res = pin_trusted_root_dir(child_under_writable, test_pin_opts(), sym_fail);
    EXPECT_TRUE(!w_res.ok);
    EXPECT_EQ(w_res.error_code, "ERR_UNSAFE_ANCESTOR");

    // 5. Filesystem magic check rejects tmpfs/ext4 when cgroup2 magic is required
    RootPinOptions cg_opts = test_pin_opts(0700);
    cg_opts.expected_fs_magic = kCgroup2SuperMagic;
    const FsResult magic_res = pin_trusted_root_dir(good_root, cg_opts, sym_fail);
    EXPECT_TRUE(!magic_res.ok);
    EXPECT_EQ(magic_res.error_code, "ERR_UNEXPECTED_FS_TYPE");

    return true;
}

bool test_openat2_beneath_symlinks_fifo_and_hardlinks() {
    TempDirGuard base("oj-fs-ops");
    EXPECT_TRUE(!base.path.empty());
    const std::string root = base.path + "/root";
    const std::string outside = base.path + "/outside.txt";
    EXPECT_EQ(::mkdir(root.c_str(), 0700), 0);

    {
        const int fd = ::open(outside.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
        EXPECT_TRUE(fd >= 0);
        const ssize_t n = ::write(fd, "secret", 6);
        EXPECT_EQ(n, 6);
        ::close(fd);
    }

    PinnedDir pinned;
    EXPECT_TRUE(pin_trusted_root_dir(root, test_pin_opts(0700), pinned).ok);

    // 1. Write exclusive file and verify CLOEXEC + read back
    const std::string bin_data("hello\x00world", 11u);
    EXPECT_TRUE(write_pinned_exclusive_file(pinned, "data.txt", 0644, bin_data, true).ok);
    // Exclusive overwrite refused
    EXPECT_TRUE(!write_pinned_exclusive_file(pinned, "data.txt", 0644, "dup", true).ok);

    std::string content;
    EXPECT_TRUE(read_pinned_regular_file(pinned, "data.txt", 1024, content, ::geteuid(), true, true).ok);
    EXPECT_EQ(content.size(), 11u);

    // 2. Traversal / absolute / backslash rejected
    UniqueFd bad_fd;
    EXPECT_TRUE(!open_beneath_pinned(pinned.fd.get(), "../outside.txt", O_RDONLY, 0, bad_fd).ok);
    EXPECT_TRUE(!open_beneath_pinned(pinned.fd.get(), "/etc/passwd", O_RDONLY, 0, bad_fd).ok);
    EXPECT_TRUE(!open_beneath_pinned(pinned.fd.get(), "a\\b", O_RDONLY, 0, bad_fd).ok);

    // 3. Symlink beneath pinned dir rejected by RESOLVE_NO_SYMLINKS
    EXPECT_EQ(::symlink(outside.c_str(), (root + "/link.txt").c_str()), 0);
    const FsResult sym_read = read_pinned_regular_file(pinned, "link.txt", 1024, content);
    EXPECT_TRUE(!sym_read.ok);
    EXPECT_EQ(sym_read.error_code, "ERR_SYMLINK_DETECTED");

    // 4. FIFO rejected immediately via O_NONBLOCK + fstat without blocking
    EXPECT_EQ(::mkfifo((root + "/pipe.fifo").c_str(), 0600), 0);
    const FsResult fifo_res = read_pinned_regular_file(pinned, "pipe.fifo", 1024, content);
    EXPECT_TRUE(!fifo_res.ok);
    EXPECT_EQ(fifo_res.error_code, "ERR_NOT_REGULAR_FILE");

    // 5. Hard link (nlink > 1) rejected when forbid_hardlinks=true
    EXPECT_EQ(::link((root + "/data.txt").c_str(), (base.path + "/outside_hl.txt").c_str()), 0);
    const FsResult hl_res = read_pinned_regular_file(pinned, "data.txt", 1024, content, ::geteuid(), true, true);
    EXPECT_TRUE(!hl_res.ok);
    EXPECT_EQ(hl_res.error_code, "ERR_HARDLINK_FORBIDDEN");

    // 6. Subdirectory containment & size cap
    EXPECT_EQ(::mkdir((root + "/sub").c_str(), 0700), 0);
    PinnedDir sub;
    EXPECT_TRUE(open_pinned_subdir(pinned, "sub", sub).ok);
    EXPECT_TRUE(write_pinned_exclusive_file(sub, "small.bin", 0600, "123456", false).ok);
    const FsResult big_res = read_pinned_regular_file(pinned, "sub/small.bin", 4, content);
    EXPECT_TRUE(!big_res.ok);
    EXPECT_EQ(big_res.error_code, "ERR_FILE_TOO_LARGE");

    return true;
}

bool test_delegated_cgroup_boundary_and_uid_checks() {
    TempDirGuard base("oj-fs-deleg");
    EXPECT_TRUE(!base.path.empty());

    // Simulate slice(owned by cur uid in /tmp for test)/broker_service/oj-jobs
    const uid_t my_uid = ::geteuid();
    const std::string slice = base.path + "/slice";
    const std::string broker_svc = slice + "/onlinejudge-broker.service";
    const std::string jobs = broker_svc + "/oj-jobs";
    EXPECT_EQ(::mkdir(slice.c_str(), 0755), 0);
    EXPECT_EQ(::mkdir(broker_svc.c_str(), 0755), 0);
    EXPECT_EQ(::mkdir(jobs.c_str(), 0755), 0);

    RootPinOptions opts;
    opts.ancestor_policy = AncestorWritablePolicy::DelegatedCgroupBoundary;
    opts.allow_sticky_tmp_ancestor = true;
    opts.delegated_boundary_depth = 3u;  // /tmp(1)/oj-fs-deleg-XXX(2)/slice(3) -> boundary at depth 4; wait base=depth 2, slice=depth 3, broker_svc=depth 4!
    opts.delegated_owner_uid = my_uid;
    opts.expected_root_uid = my_uid;
    opts.alt_expected_root_uid = 0;

    if (my_uid == 0) {
        // As root: test authentic uid=0 slice -> delegated uid=1000 boundary & descendant, and reject uid=1001!
        const uid_t deleg_uid = 1000;
        const uid_t rogue_uid = 1001;
        EXPECT_EQ(::chown(slice.c_str(), 0, 0), 0);
        EXPECT_EQ(::chown(broker_svc.c_str(), deleg_uid, 0), 0);
        EXPECT_EQ(::chown(jobs.c_str(), deleg_uid, 0), 0);

        opts.delegated_boundary_depth = 4u;  // base(2)/slice(3)/broker_svc(4)
        opts.delegated_owner_uid = deleg_uid;
        opts.expected_root_uid = deleg_uid;
        opts.alt_expected_root_uid = std::nullopt;

        PinnedDir pinned_jobs;
        const FsResult ok_res = pin_trusted_root_dir(jobs, opts, pinned_jobs);
        EXPECT_TRUE(ok_res.ok);
        EXPECT_EQ(pinned_jobs.uid, deleg_uid);

        // Descendant owned by root (0) when delegated_owner_uid is 1000 MUST be rejected
        const std::string phase_root = jobs + "/job-root-owned";
        EXPECT_EQ(::mkdir(phase_root.c_str(), 0755), 0);
        EXPECT_EQ(::chown(phase_root.c_str(), 0, 0), 0);
        PinnedDir bad_root;
        EXPECT_TRUE(!pin_trusted_root_dir(phase_root, opts, bad_root).ok);

        // Descendant owned by rogue third-party uid 1001 MUST be rejected
        EXPECT_EQ(::chown(phase_root.c_str(), rogue_uid, 0), 0);
        PinnedDir bad_rogue;
        EXPECT_TRUE(!pin_trusted_root_dir(phase_root, opts, bad_rogue).ok);

        // Slicing above delegated boundary with non-root owner MUST be rejected
        EXPECT_EQ(::chown(slice.c_str(), deleg_uid, 0), 0);
        PinnedDir bad_slice;
        const FsResult sr = pin_trusted_root_dir(jobs, opts, bad_slice);
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_UNSAFE_ANCESTOR");
    } else {
        // Non-root account: slice ancestor owned by non-root fails DelegatedCgroupBoundary (requires uid 0 above boundary)
        opts.delegated_boundary_depth = 4u;
        PinnedDir rejected;
        const FsResult r = pin_trusted_root_dir(jobs, opts, rejected);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_UNSAFE_ANCESTOR");

        // Real /sys/fs/cgroup is root-owned cgroup2fs: pin_trusted_root_dir succeeds read-only
        RootPinOptions cg_opts;
        cg_opts.ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
        cg_opts.expected_root_uid = 0;
        cg_opts.expected_fs_magic = kCgroup2SuperMagic;
        cg_opts.reject_group_or_world_write_on_root = false;
        PinnedDir real_cg;
        const FsResult cg_r = pin_trusted_root_dir("/sys/fs/cgroup", cg_opts, real_cg);
        EXPECT_TRUE(cg_r.ok);
        EXPECT_EQ(real_cg.fs_type, kCgroup2SuperMagic);
        EXPECT_TRUE(real_cg.has_mnt_id);
    }

    return true;
}

}  // namespace

int main() {
    auto run_one = [](const char* name, bool (*fn)()) {
        ++g_tests_run;
        if (fn()) {
            std::cout << "PASS " << name << "\n";
        } else {
            ++g_tests_failed;
            std::cerr << "FAIL " << name << "\n";
        }
    };

    run_one("test_segment_and_subpath_validation", test_segment_and_subpath_validation);
    run_one("test_trusted_root_acquisition_and_ancestors", test_trusted_root_acquisition_and_ancestors);
    run_one("test_openat2_beneath_symlinks_fifo_and_hardlinks", test_openat2_beneath_symlinks_fifo_and_hardlinks);
    run_one("test_delegated_cgroup_boundary_and_uid_checks", test_delegated_cgroup_boundary_and_uid_checks);

    std::cout << "SUMMARY: " << (g_tests_run - g_tests_failed) << "/" << g_tests_run << " passed\n";
    return g_tests_failed == 0 ? 0 : 1;
}
