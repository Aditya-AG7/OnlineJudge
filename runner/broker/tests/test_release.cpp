#include "../release.hpp"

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

bool mk_dir_mode(const std::string& p, mode_t m) {
    if (::mkdir(p.c_str(), m) != 0 && errno != EEXIST) {
        return false;
    }
    return ::chmod(p.c_str(), m) == 0;
}

bool write_file_mode(const std::string& p, const std::string& body, mode_t m) {
    const int fd = ::open(p.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, m);
    if (fd < 0) return false;
    size_t off = 0;
    while (off < body.size()) {
        const ssize_t n = ::write(fd, body.data() + off, body.size() - off);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            ::close(fd);
            return false;
        }
        off += static_cast<size_t>(n);
    }
    ::fchmod(fd, m);
    ::close(fd);
    return true;
}

bool create_synthetic_release(const std::string& rel_dir) {
    if (!mk_dir_mode(rel_dir, 0755)) return false;
    if (!mk_dir_mode(rel_dir + "/bin", 0755)) return false;
    if (!write_file_mode(rel_dir + "/bin/nsjail", "#!/bin/sh\nexit 0\n", 0755)) return false;
    if (!write_file_mode(rel_dir + "/bin/oj-broker", "#!/bin/sh\nexit 0\n", 0755)) return false;

    if (!mk_dir_mode(rel_dir + "/runner", 0755)) return false;
    if (!mk_dir_mode(rel_dir + "/runner/config", 0755)) return false;
    if (!mk_dir_mode(rel_dir + "/runner/config/seccomp", 0755)) return false;
    for (const char* p : {"compile", "c", "cpp", "python", "java", "javascript"}) {
        if (!write_file_mode(rel_dir + "/runner/config/seccomp/" + p + ".kafel", "POLICY test { ALLOW { read } }\n", 0644)) {
            return false;
        }
    }

    if (!mk_dir_mode(rel_dir + "/rootfs", 0755)) return false;
    if (!mk_dir_mode(rel_dir + "/toolchains", 0755)) return false;

    struct LangBin {
        const char* lang;
        const char* bin;
    };
    const LangBin items[] = {
        {"c", "gcc"},
        {"cpp", "g++"},
        {"python", "python3"},
        {"java", "javac"},
        {"javascript", "node"},
    };
    for (const auto& item : items) {
        const std::string rfs = rel_dir + "/rootfs/" + item.lang;
        if (!mk_dir_mode(rfs, 0755)) return false;
        if (!mk_dir_mode(rfs + "/etc", 0755)) return false;
        if (!write_file_mode(rfs + "/etc/passwd", "root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/false\n", 0644)) return false;
        if (std::string(item.lang) == "java") {
            if (!mk_dir_mode(rfs + "/etc/java-17-openjdk", 0755)) return false;
        }
        if (!mk_dir_mode(rfs + "/usr", 0755)) return false;
        if (!mk_dir_mode(rfs + "/usr/bin", 0755)) return false;
        if (!mk_dir_mode(rfs + "/usr/sbin", 0755)) return false;
        if (!mk_dir_mode(rfs + "/usr/lib", 0755)) return false;
        if (!mk_dir_mode(rfs + "/usr/lib64", 0755)) return false;
        if (!mk_dir_mode(rfs + "/usr/lib/x86_64-linux-gnu", 0755)) return false;
        if (!write_file_mode(rfs + "/usr/lib/x86_64-linux-gnu/libc.so.6", "ELF-stub", 0755)) return false;
        if (::symlink("usr/bin", (rfs + "/bin").c_str()) != 0) return false;
        if (::symlink("usr/sbin", (rfs + "/sbin").c_str()) != 0) return false;
        if (::symlink("usr/lib", (rfs + "/lib").c_str()) != 0) return false;
        if (::symlink("usr/lib64", (rfs + "/lib64").c_str()) != 0) return false;
        if (::symlink("sandbox/tmp", (rfs + "/tmp").c_str()) != 0) return false;
        if (::symlink((std::string("/opt/toolchain/bin/") + item.bin).c_str(), (rfs + "/usr/bin/" + item.bin).c_str()) != 0) {
            return false;
        }

        const std::string tc = rel_dir + "/toolchains/" + item.lang;
        if (!mk_dir_mode(tc, 0755)) return false;
        if (!mk_dir_mode(tc + "/bin", 0755)) return false;
        if (!mk_dir_mode(tc + "/lib", 0755)) return false;
        if (!write_file_mode(tc + "/bin/" + item.bin, "ELF-bin", 0755)) return false;
        // Legitimate internal relative toolchain symlink within toolchains/<lang>
        if (!write_file_mode(tc + "/lib/libreal.so.1", "ELF-so", 0644)) return false;
        if (::symlink("libreal.so.1", (tc + "/lib/libreal.so").c_str()) != 0) return false;
        if (std::string(item.lang) == "c") {
            if (!write_file_mode(tc + "/bin/as", "ELF-as", 0755)) return false;
            if (!write_file_mode(tc + "/bin/ld", "ELF-ld", 0755)) return false;
        } else if (std::string(item.lang) == "cpp") {
            // Test legitimate relative symlink chain inside toolchains/cpp/bin/
            if (!write_file_mode(tc + "/bin/x86_64-linux-gnu-gcc", "ELF-gcc", 0755)) return false;
            if (::symlink("x86_64-linux-gnu-gcc", (tc + "/bin/gcc").c_str()) != 0) return false;
            if (!write_file_mode(tc + "/bin/as", "ELF-as", 0755)) return false;
            if (!write_file_mode(tc + "/bin/ld", "ELF-ld", 0755)) return false;
        } else if (std::string(item.lang) == "java") {
            if (!write_file_mode(tc + "/bin/java", "ELF-java", 0755)) return false;
        }
    }
    return true;
}

ReleaseVerifyOptions test_release_opts() {
    ReleaseVerifyOptions opts;
    opts.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    opts.expected_owner_uid = ::geteuid();
    opts.require_broker_binary = true;
    return opts;
}

bool test_valid_release_pinning_and_one_time_symlink_resolution() {
    TempDirGuard base("oj-rel-valid");
    EXPECT_TRUE(!base.path.empty());
    const std::string releases = base.path + "/releases";
    const std::string rel1 = releases + "/rel-20261222-abc";
    const std::string rel2 = releases + "/rel-20261222-def";
    EXPECT_TRUE(mk_dir_mode(releases, 0755));
    EXPECT_TRUE(create_synthetic_release(rel1));
    EXPECT_TRUE(create_synthetic_release(rel2));

    const std::string cur_link = base.path + "/current";
    EXPECT_EQ(::symlink("releases/rel-20261222-abc", cur_link.c_str()), 0);

    PinnedRelease pinned;
    const ReleaseResult r1 = resolve_symlink_and_pin_release_once(cur_link, releases, test_release_opts(), pinned);
    EXPECT_TRUE(r1.ok);
    EXPECT_TRUE(pinned.valid());
    EXPECT_EQ(pinned.release_id, "rel-20261222-abc");
    EXPECT_EQ(pinned.canonical_path, rel1);
    EXPECT_TRUE((::fcntl(pinned.nsjail_exec_fd.get(), F_GETFD) & FD_CLOEXEC) != 0);
    EXPECT_EQ(pinned.seccomp_policies.size(), 6u);

    // Mutate current symlink afterward; pinned release must remain bound to original release_id and fd
    EXPECT_EQ(::unlink(cur_link.c_str()), 0);
    EXPECT_EQ(::symlink("releases/rel-20261222-def", cur_link.c_str()), 0);
    EXPECT_EQ(pinned.release_id, "rel-20261222-abc");
    EXPECT_EQ(pinned.canonical_path, rel1);
    return true;
}

bool test_release_rejections_integrity_and_symlinks() {
    TempDirGuard base("oj-rel-rej");
    EXPECT_TRUE(!base.path.empty());
    const std::string releases = base.path + "/releases";
    EXPECT_TRUE(mk_dir_mode(releases, 0755));

    // 1. Writable rootfs/toolchains path rejected
    {
        const std::string rdir = releases + "/rel-writable";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::chmod((rdir + "/toolchains/c/bin/gcc").c_str(), 0775), 0);
        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-writable", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_INVALID_PERMISSIONS");
    }

    // 2. Unallowlisted symlink inside rootfs rejected
    {
        const std::string rdir = releases + "/rel-bad-rfs-link";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::symlink("/etc/shadow", (rdir + "/rootfs/python/sneaky").c_str()), 0);
        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-bad-rfs-link", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
    }

    // 3. Escaping '..' symlink inside toolchains rejected
    {
        const std::string rdir = releases + "/rel-bad-tc-link";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::symlink("../../../etc/passwd", (rdir + "/toolchains/cpp/lib/escape").c_str()), 0);
        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-bad-tc-link", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
    }

    // 4. Forbidden .env inside runner payload or missing seccomp policy rejected
    {
        const std::string rdir = releases + "/rel-env";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_TRUE(write_file_mode(rdir + "/runner/.env.prod", "SECRET=1\n", 0600));
        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-env", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_RELEASE_FORBIDDEN_FILE");
    }
    {
        const std::string rdir = releases + "/rel-seccomp";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::unlink((rdir + "/runner/config/seccomp/compile.kafel").c_str()), 0);
        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-seccomp", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_MISSING_PATH");
    }

    // 5. Current symlink pointing outside releases/ rejected
    {
        const std::string rdir = releases + "/rel-good";
        EXPECT_TRUE(create_synthetic_release(rdir));
        const std::string evil_link = base.path + "/current_evil";
        EXPECT_EQ(::symlink("/tmp", evil_link.c_str()), 0);
        PinnedRelease out;
        const ReleaseResult r = resolve_symlink_and_pin_release_once(evil_link, releases, test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_UNSAFE_PATH");
    }

    // 6. Symlinked bin/nsjail rejected
    {
        const std::string rdir = releases + "/rel-sym-nsjail";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::unlink((rdir + "/bin/nsjail").c_str()), 0);
        EXPECT_EQ(::symlink("oj-broker", (rdir + "/bin/nsjail").c_str()), 0);
        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-sym-nsjail", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
    }

    // 7. Setuid binary bit rejected (04755), language root permissions validated, dangling & symlink loop rejected
    {
        const std::string rdir = releases + "/rel-suid";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::chmod((rdir + "/bin/nsjail").c_str(), 04755), 0);
        PinnedRelease out;
        EXPECT_EQ(verify_and_pin_release(releases, "rel-suid", test_release_opts(), out).error_code, "ERR_INVALID_PERMISSIONS");
    }
    {
        const std::string rdir = releases + "/rel-langdir-write";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::chmod((rdir + "/rootfs/python").c_str(), 0775), 0);
        PinnedRelease out;
        EXPECT_EQ(verify_and_pin_release(releases, "rel-langdir-write", test_release_opts(), out).error_code, "ERR_INVALID_PERMISSIONS");
    }
    {
        const std::string rdir = releases + "/rel-loop";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::symlink("b", (rdir + "/toolchains/c/lib/a").c_str()), 0);
        EXPECT_EQ(::symlink("a", (rdir + "/toolchains/c/lib/b").c_str()), 0);
        PinnedRelease out;
        EXPECT_EQ(verify_and_pin_release(releases, "rel-loop", test_release_opts(), out).error_code, "ERR_SYMLINK_DETECTED");
    }
    {
        const std::string rdir = releases + "/rel-dangling";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::symlink("does_not_exist.so", (rdir + "/toolchains/python/lib/broken").c_str()), 0);
        PinnedRelease out;
        EXPECT_EQ(verify_and_pin_release(releases, "rel-dangling", test_release_opts(), out).error_code, "ERR_SYMLINK_DETECTED");
    }
    {
        const std::string rdir = releases + "/rel-missing-ld";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::unlink((rdir + "/toolchains/c/bin/ld").c_str()), 0);
        PinnedRelease out;
        EXPECT_EQ(verify_and_pin_release(releases, "rel-missing-ld", test_release_opts(), out).error_code, "ERR_MISSING_PATH");
    }

    return true;
}

bool test_phase_e4_packaging_and_symlink_diagnostics() {
    TempDirGuard base("oj-rel-e4");
    const std::string releases = base.path + "/releases";
    EXPECT_EQ(::mkdir(releases.c_str(), 0755), 0);

    // 1. Missing GCC versioned library target (dangling compiler support symlink)
    {
        const std::string rdir = releases + "/rel-gcc-dangling";
        EXPECT_TRUE(create_synthetic_release(rdir));
        const std::string gcc_dir = rdir + "/toolchains/c/lib/gcc/x86_64-linux-gnu/13";
        EXPECT_EQ(::mkdir((rdir + "/toolchains/c/lib/gcc").c_str(), 0755), 0);
        EXPECT_EQ(::mkdir((rdir + "/toolchains/c/lib/gcc/x86_64-linux-gnu").c_str(), 0755), 0);
        EXPECT_EQ(::mkdir(gcc_dir.c_str(), 0755), 0);
        EXPECT_EQ(::symlink("../../../x86_64-linux-gnu/libasan.so.8", (gcc_dir + "/libasan.so").c_str()), 0);

        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-gcc-dangling", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
        EXPECT_TRUE(r.error_message.find("DANGLING_TARGET") != std::string::npos);
        EXPECT_TRUE(r.error_message.find("lang=c") != std::string::npos);
        EXPECT_TRUE(r.error_message.find("scope=toolchains") != std::string::npos);
    }

    // 2. Self-contained compiler library link & self-contained C++ libstdc++.so.6 pass
    {
        const std::string rdir = releases + "/rel-self-contained";
        EXPECT_TRUE(create_synthetic_release(rdir));
        const std::string gcc_dir = rdir + "/toolchains/c/lib/gcc/x86_64-linux-gnu/13";
        const std::string x86_dir = rdir + "/toolchains/c/lib/x86_64-linux-gnu";
        EXPECT_EQ(::mkdir((rdir + "/toolchains/c/lib/gcc").c_str(), 0755), 0);
        EXPECT_EQ(::mkdir((rdir + "/toolchains/c/lib/gcc/x86_64-linux-gnu").c_str(), 0755), 0);
        EXPECT_EQ(::mkdir(gcc_dir.c_str(), 0755), 0);
        EXPECT_EQ(::mkdir(x86_dir.c_str(), 0755), 0);
        EXPECT_TRUE(write_file_mode(x86_dir + "/libasan.so.8.0.0", "ELF", 0644));
        EXPECT_EQ(::symlink("libasan.so.8.0.0", (x86_dir + "/libasan.so.8").c_str()), 0);
        EXPECT_EQ(::symlink("../../../x86_64-linux-gnu/libasan.so.8", (gcc_dir + "/libasan.so").c_str()), 0);

        const std::string cpp_x86 = rdir + "/toolchains/cpp/lib/x86_64-linux-gnu";
        EXPECT_EQ(::mkdir(cpp_x86.c_str(), 0755), 0);
        EXPECT_TRUE(write_file_mode(cpp_x86 + "/libstdc++.so.6.0.33", "ELF", 0644));
        EXPECT_EQ(::symlink("libstdc++.so.6.0.33", (cpp_x86 + "/libstdc++.so.6").c_str()), 0);

        PinnedRelease out;
        EXPECT_TRUE(verify_and_pin_release(releases, "rel-self-contained", test_release_opts(), out).ok);
    }

    // 3. C++ libstdc++.so.6 absolute link is rejected with UNEXPECTED_ABSOLUTE_LINK
    {
        const std::string rdir = releases + "/rel-cpp-abs";
        EXPECT_TRUE(create_synthetic_release(rdir));
        const std::string cpp_x86 = rdir + "/toolchains/cpp/lib/x86_64-linux-gnu";
        EXPECT_EQ(::mkdir(cpp_x86.c_str(), 0755), 0);
        EXPECT_EQ(::symlink("/usr/lib/x86_64-linux-gnu/libstdc++.so.6", (cpp_x86 + "/libstdc++.so.6").c_str()), 0);

        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-cpp-abs", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
        EXPECT_TRUE(r.error_message.find("UNEXPECTED_ABSOLUTE_LINK") != std::string::npos);
        EXPECT_TRUE(r.error_message.find("lang=cpp") != std::string::npos);
        EXPECT_TRUE(r.error_message.find("scope=toolchains") != std::string::npos);
    }

    // 4. Python distribution-specific absolute link rejected
    {
        const std::string rdir = releases + "/rel-py-abs";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::mkdir((rdir + "/toolchains/python/lib/python3.12").c_str(), 0755), 0);
        EXPECT_EQ(::symlink("/etc/python3.12/sitecustomize.py", (rdir + "/toolchains/python/lib/python3.12/sitecustomize.py").c_str()), 0);

        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-py-abs", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
        EXPECT_TRUE(r.error_message.find("UNEXPECTED_ABSOLUTE_LINK") != std::string::npos);
        EXPECT_TRUE(r.error_message.find("lang=python") != std::string::npos);
    }

    // 5. Java config/cert absolute link rejected; materialized regular file passes
    {
        const std::string rdir = releases + "/rel-java-abs";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::mkdir((rdir + "/toolchains/java/lib/security").c_str(), 0755), 0);
        EXPECT_EQ(::symlink("/etc/ssl/certs/java/cacerts", (rdir + "/toolchains/java/lib/security/cacerts").c_str()), 0);

        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-java-abs", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
        EXPECT_TRUE(r.error_message.find("UNEXPECTED_ABSOLUTE_LINK") != std::string::npos);
        EXPECT_TRUE(r.error_message.find("lang=java") != std::string::npos);

        EXPECT_EQ(::unlink((rdir + "/toolchains/java/lib/security/cacerts").c_str()), 0);
        EXPECT_TRUE(write_file_mode(rdir + "/toolchains/java/lib/security/cacerts", "CERTS", 0644));
        EXPECT_TRUE(verify_and_pin_release(releases, "rel-java-abs", test_release_opts(), out).ok);
    }

    // 6. Relative path escape rejected with PATH_ESCAPE
    {
        const std::string rdir = releases + "/rel-escape";
        EXPECT_TRUE(create_synthetic_release(rdir));
        EXPECT_EQ(::symlink("../../../../etc/passwd", (rdir + "/toolchains/c/lib/escape").c_str()), 0);

        PinnedRelease out;
        const ReleaseResult r = verify_and_pin_release(releases, "rel-escape", test_release_opts(), out);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
        EXPECT_TRUE(r.error_message.find("PATH_ESCAPE") != std::string::npos);
        EXPECT_TRUE(r.error_message.find("lang=c") != std::string::npos);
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

    run_one("test_valid_release_pinning_and_one_time_symlink_resolution", test_valid_release_pinning_and_one_time_symlink_resolution);
    run_one("test_release_rejections_integrity_and_symlinks", test_release_rejections_integrity_and_symlinks);
    run_one("test_phase_e4_packaging_and_symlink_diagnostics", test_phase_e4_packaging_and_symlink_diagnostics);

    std::cout << "SUMMARY: " << (g_tests_run - g_tests_failed) << "/" << g_tests_run << " passed\n";
    return g_tests_failed == 0 ? 0 : 1;
}
