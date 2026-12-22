#include "../state.hpp"

#include <cerrno>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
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
        if (p.empty()) {
            return;
        }
        struct stat st{};
        if (::lstat(p.c_str(), &st) != 0) {
            return;
        }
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

std::string read_text_file(const std::string& path) {
    std::ifstream ifs(path, std::ios::in | std::ios::binary);
    if (!ifs.is_open()) {
        return {};
    }
    std::ostringstream oss;
    oss << ifs.rdbuf();
    return oss.str();
}

bool write_text_file_0600(const std::string& path, const std::string& content) {
    const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) {
        return false;
    }
    size_t off = 0;
    while (off < content.size()) {
        const ssize_t n = ::write(fd, content.data() + off, content.size() - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            ::close(fd);
            return false;
        }
        off += static_cast<size_t>(n);
    }
    ::chmod(path.c_str(), 0600);
    ::close(fd);
    return true;
}

StateConfig make_config(const std::string& root) {
    StateConfig cfg;
    cfg.state_root = root;
    cfg.profile = "azure-small";
    cfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    cfg.use_current_euid = true;
    return cfg;
}

CleanupVerification all_cleanup_ok() {
    CleanupVerification v;
    v.child_terminated_and_reaped = true;
    v.cgroup_recursively_empty = true;
    v.cgroup_removed = true;
    v.workspace_removed = true;
    v.no_infrastructure_or_verification_failures = true;
    return v;
}

CleanupVerification noop_partial_clean_ok(const std::string&) {
    return all_cleanup_ok();
}

bool noop_setup_ok(const std::string&, const std::string&, const ExecutionLimitOverrides&, std::string&) {
    return true;
}

bool test_init_empty_and_refuse_unexpected_existing() {
    TempDirGuard base("oj-state-init");
    EXPECT_TRUE(!base.path.empty());

    const std::string root = base.path + "/state";
    const StateConfig cfg = make_config(root);

    // 1. Explicit initialization of newly created isolated root succeeds
    const StateResult res1 = initialize_state_root(cfg);
    EXPECT_TRUE(res1.ok);

    struct stat st{};
    EXPECT_EQ(::lstat(root.c_str(), &st), 0);
    EXPECT_TRUE(S_ISDIR(st.st_mode));
    EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0700u);

    EXPECT_EQ(::lstat((root + "/active").c_str(), &st), 0);
    EXPECT_TRUE(S_ISDIR(st.st_mode));
    EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0700u);

    EXPECT_EQ(::lstat((root + "/initialized.json").c_str(), &st), 0);
    EXPECT_TRUE(S_ISREG(st.st_mode));
    EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0600u);

    EXPECT_EQ(::lstat((root + "/session.json").c_str(), &st), 0);
    EXPECT_TRUE(S_ISREG(st.st_mode));
    EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0600u);

    InitializedRecord init_rec;
    std::string perr;
    EXPECT_TRUE(parse_initialized_record(read_text_file(root + "/initialized.json"), init_rec, perr));
    EXPECT_EQ(init_rec.version, kStateSchemaVersion);
    EXPECT_EQ(init_rec.profile, "azure-small");

    SessionRecord sess_rec;
    EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), sess_rec, perr));
    EXPECT_EQ(sess_rec.state, SessionMarkerState::Clean);

    // 2. Refuses to re-initialize existing state root
    const StateResult res2 = initialize_state_root(cfg);
    EXPECT_TRUE(!res2.ok);
    EXPECT_EQ(res2.error_code, "ERR_STATE_ALREADY_EXISTS");

    // 3. Refuses pre-existing non-empty directory or symlinked state root
    const std::string dirty_root = base.path + "/dirty_state";
    EXPECT_EQ(::mkdir(dirty_root.c_str(), 0700), 0);
    EXPECT_TRUE(write_text_file_0600(dirty_root + "/stray.txt", "hello"));
    const StateResult res3 = initialize_state_root(make_config(dirty_root));
    EXPECT_TRUE(!res3.ok);
    EXPECT_EQ(res3.error_code, "ERR_STATE_ALREADY_EXISTS");

    const std::string link_root = base.path + "/link_state";
    EXPECT_EQ(::symlink(dirty_root.c_str(), link_root.c_str()), 0);
    const StateResult res4 = initialize_state_root(make_config(link_root));
    EXPECT_TRUE(!res4.ok);
    EXPECT_EQ(res4.error_code, "ERR_SYMLINK_DETECTED");

    return true;
}

bool test_lock_contention_and_stale_lock_inode() {
    TempDirGuard base("oj-state-lock");
    EXPECT_TRUE(!base.path.empty());
    const std::string root = base.path + "/state";
    const StateConfig cfg = make_config(root);
    EXPECT_TRUE(initialize_state_root(cfg).ok);

    // Start first store to acquire exclusive broker.lock
    BrokerStateStore store1(cfg);
    EXPECT_TRUE(store1.startup([](std::string&) { return true; }).ok);
    EXPECT_TRUE(store1.is_ready_for_admission());

    // Second store sees ERR_STATE_LOCK_HELD
    BrokerStateStore store2(cfg);
    const StateResult r2 = store2.startup([](std::string&) { return true; });
    EXPECT_TRUE(!r2.ok);
    EXPECT_EQ(r2.error_code, "ERR_STATE_LOCK_HELD");
    EXPECT_TRUE(!store2.is_ready_for_admission());

    EXPECT_TRUE(store1.publish_clean_shutdown().ok);

    // Pre-existing unheld broker.lock inode must NOT be treated as active lock contention
    {
        const int stale_fd = ::open((root + "/broker.lock").c_str(), O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
        EXPECT_TRUE(stale_fd >= 0);
        ::close(stale_fd);
    }
    BrokerStateStore store3(cfg);
    EXPECT_TRUE(store3.startup([](std::string&) { return true; }).ok);
    EXPECT_TRUE(store3.publish_clean_shutdown().ok);

    // Contention from a separate process holding flock(LOCK_EX)
    int ready_pipe[2] = {-1, -1};
    EXPECT_EQ(::pipe(ready_pipe), 0);
    const pid_t pid = ::fork();
    EXPECT_TRUE(pid >= 0);
    if (pid == 0) {
        ::close(ready_pipe[0]);
        const int lfd = ::open((root + "/broker.lock").c_str(), O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (lfd >= 0 && ::flock(lfd, LOCK_EX | LOCK_NB) == 0) {
            const char c = '1';
            const ssize_t ignored = ::write(ready_pipe[1], &c, 1);
            (void)ignored;
            ::close(ready_pipe[1]);
            for (;;) {
                ::pause();
            }
        }
        ::_exit(2);
    }
    ::close(ready_pipe[1]);
    char buf = 0;
    EXPECT_EQ(::read(ready_pipe[0], &buf, 1), 1);
    ::close(ready_pipe[0]);

    BrokerStateStore store4(cfg);
    const StateResult r4 = store4.startup([](std::string&) { return true; });
    EXPECT_TRUE(!r4.ok);
    EXPECT_EQ(r4.error_code, "ERR_STATE_LOCK_HELD");

    ::kill(pid, SIGKILL);
    int status = 0;
    EXPECT_EQ(::waitpid(pid, &status, 0), pid);

    BrokerStateStore store5(cfg);
    EXPECT_TRUE(store5.startup([](std::string&) { return true; }).ok);
    EXPECT_TRUE(store5.publish_clean_shutdown().ok);
    return true;
}

bool test_missing_corrupt_symlink_version_and_permission_checks() {
    TempDirGuard base("oj-state-valid");
    EXPECT_TRUE(!base.path.empty());

    // 1. Missing uninitialized state_root must never be implicitly initialized
    {
        const std::string uninit = base.path + "/uninitialized";
        BrokerStateStore store(make_config(uninit));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_MISSING_STATE");
        struct stat st{};
        EXPECT_TRUE(::lstat(uninit.c_str(), &st) != 0);
    }

    // 2. Missing initialized.json, session.json, active/
    for (const char* missing_target : {"initialized.json", "session.json", "active"}) {
        const std::string root = base.path + "/miss_" + missing_target;
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        if (std::string(missing_target) == "active") {
            EXPECT_EQ(::rmdir((root + "/active").c_str()), 0);
        } else {
            EXPECT_EQ(::unlink((root + "/" + missing_target).c_str()), 0);
        }
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_MISSING_STATE");
    }

    // 3. Corrupted JSON, duplicate keys, unsupported versions, OPEN missing required fields
    {
        const std::string root = base.path + "/corrupt_sess";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_TRUE(write_text_file_0600(root + "/session.json", "{\"version\":1"));
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_INVALID_STATE");
    }
    {
        const std::string root = base.path + "/ver2";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_TRUE(write_text_file_0600(
            root + "/initialized.json",
            R"({"version":2,"profile":"azure-small","initialized_at":"2026-01-01T00:00:00.000Z"})"));
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_INVALID_STATE");
    }
    {
        std::string err;
        ActiveJobMarker ajm;
        EXPECT_TRUE(!parse_active_job_marker(
            R"({"version":2,"job_id":"job-11111111-2222-4333-8444-555555555555","broker_instance_id":"brk-1","admitted_at":"2026-01-01T00:00:00.000Z","admission_state":"JOB_ADMITTED"})",
            ajm,
            err));
        SessionRecord sr;
        EXPECT_TRUE(!parse_session_record(
            R"({"version":1,"state":"OPEN","broker_instance_id":null,"boot_id":"boot-1","started_at":"2026-01-01T00:00:00.000Z","closed_at":null})",
            sr,
            err));
        CleanupFailureRecord cf;
        EXPECT_TRUE(!parse_cleanup_failure_record(
            R"({"version":1,"version":1,"cleanup_failed":true,"source":"execution","code":"ERR_CLEANUP_FAILED","reason":"dup","broker_instance_id":"brk-1","job_id":null,"failed_at":"2026-01-01T00:00:00.000Z"})",
            cf,
            err));
    }

    // 4. Symlinked state files / directories rejected
    {
        const std::string decoy = base.path + "/decoy.json";
        EXPECT_TRUE(write_text_file_0600(
            decoy,
            R"({"version":1,"profile":"azure-small","initialized_at":"2026-01-01T00:00:00.000Z"})"));
        const std::string root = base.path + "/symlink_init";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_EQ(::unlink((root + "/initialized.json").c_str()), 0);
        EXPECT_EQ(::symlink(decoy.c_str(), (root + "/initialized.json").c_str()), 0);
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
    }
    {
        const std::string decoy_dir = base.path + "/decoy_dir";
        EXPECT_EQ(::mkdir(decoy_dir.c_str(), 0700), 0);
        const std::string root = base.path + "/symlink_active";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_EQ(::rmdir((root + "/active").c_str()), 0);
        EXPECT_EQ(::symlink(decoy_dir.c_str(), (root + "/active").c_str()), 0);
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
    }
    {
        const std::string decoy = base.path + "/decoy_cf.json";
        EXPECT_TRUE(write_text_file_0600(decoy, "{}"));
        const std::string root = base.path + "/symlink_cf";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_EQ(::symlink(decoy.c_str(), (root + "/cleanup-failure.json").c_str()), 0);
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_CLEANUP_FAILED");
    }
    {
        // Calling record_cleanup_failure when cleanup-failure.json was replaced with a symlink fails closed
        const std::string decoy = base.path + "/decoy_cf2.json";
        EXPECT_TRUE(write_text_file_0600(decoy, "{}"));
        const std::string root = base.path + "/symlink_cf_runtime";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        BrokerStateStore store(make_config(root));
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        EXPECT_EQ(::symlink(decoy.c_str(), (root + "/cleanup-failure.json").c_str()), 0);
        const StateResult r = store.record_cleanup_failure("execution", "ERR_CLEANUP_FAILED", "fail");
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_SYMLINK_DETECTED");
        EXPECT_TRUE(!store.is_ready_for_admission());
    }

    // 5. Invalid permissions rejected (0755 root, 0644 file) and unexpected root artifact rejected
    {
        const std::string root = base.path + "/perm_root";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_EQ(::chmod(root.c_str(), 0755), 0);
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_INVALID_PERMISSIONS");
    }
    {
        const std::string root = base.path + "/perm_file";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_EQ(::chmod((root + "/session.json").c_str(), 0644), 0);
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_INVALID_PERMISSIONS");
    }
    {
        const std::string root = base.path + "/unexpected_tmp";
        EXPECT_TRUE(initialize_state_root(make_config(root)).ok);
        EXPECT_TRUE(write_text_file_0600(root + "/session.json.tmp.999.1", "partial"));
        BrokerStateStore store(make_config(root));
        const StateResult r = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_UNEXPECTED_STATE_ARTIFACT");
    }

    return true;
}

bool test_clean_startup_failure_before_open_and_eintr_partial_writes() {
    TempDirGuard base("oj-state-startup");
    EXPECT_TRUE(!base.path.empty());

    // 1. Clean-resource verification failing before OPEN session publication keeps session CLEAN and blocks admission
    {
        const std::string root = base.path + "/verify_fail";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        const StateResult sr = store.startup([](std::string& why) {
            why = "residual cgroup still populated";
            return false;
        });
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_RESOURCE_VERIFICATION_FAILED");
        EXPECT_TRUE(!store.is_open());
        EXPECT_TRUE(!store.is_ready_for_admission());

        SessionRecord rec;
        std::string perr;
        EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), rec, perr));
        EXPECT_EQ(rec.state, SessionMarkerState::Clean);

        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        const auto adm = coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(!adm.ok);
        EXPECT_TRUE(!adm.setup_callback_invoked);
    }

    // 2. Partial writes + EINTR on openat/write/fsync succeed cleanly and write complete OPEN session
    {
        const std::string root = base.path + "/eintr_partial";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        FsOps fs = default_fs_ops();
        int eintr_open_budget = 1;
        int eintr_write_budget = 2;
        int eintr_fsync_budget = 2;
        fs.openat_fn = [&](int dirfd, const char* path, int flags, mode_t mode) -> int {
            if (std::string(path).find(".tmp.") != std::string::npos && eintr_open_budget-- > 0) {
                errno = EINTR;
                return -1;
            }
            return ::openat(dirfd, path, flags, mode);
        };
        fs.write_fn = [&](int fd, const void* buf, size_t count) -> ssize_t {
            if (eintr_write_budget-- > 0) {
                errno = EINTR;
                return -1;
            }
            const size_t chunk = count > 7u ? 7u : count;
            return ::write(fd, buf, chunk);
        };
        fs.fsync_fn = [&](int fd) -> int {
            if (eintr_fsync_budget-- > 0) {
                errno = EINTR;
                return -1;
            }
            return ::fsync(fd);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        EXPECT_TRUE(store.is_open());
        EXPECT_TRUE(store.is_ready_for_admission());

        SessionRecord rec;
        std::string perr;
        EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), rec, perr));
        EXPECT_EQ(rec.state, SessionMarkerState::Open);
        EXPECT_TRUE(rec.broker_instance_id.has_value());
        EXPECT_TRUE(rec.boot_id.has_value());
        EXPECT_TRUE(rec.started_at.has_value());
        EXPECT_TRUE(!rec.closed_at.has_value());
        EXPECT_TRUE(store.publish_clean_shutdown().ok);
    }

    // 3. Failure during write (EIO) before OPEN publication fails closed and leaves session.json CLEAN
    {
        const std::string root = base.path + "/eio_open";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        FsOps fs = default_fs_ops();
        fs.write_fn = [](int, const void*, size_t) -> ssize_t {
            errno = EIO;
            return -1;
        };
        BrokerStateStore store(cfg, fs);
        const StateResult sr = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_DURABILITY_FAILED");
        EXPECT_TRUE(store.is_durability_failed());
        EXPECT_TRUE(!store.is_ready_for_admission());

        SessionRecord rec;
        std::string perr;
        EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), rec, perr));
        EXPECT_EQ(rec.state, SessionMarkerState::Clean);
    }

    return true;
}

bool test_atomic_write_fault_injections_and_admission_gate() {
    TempDirGuard base("oj-state-faults");
    EXPECT_TRUE(!base.path.empty());

    // 1. Failure before active-job publication (renameat2 failure) -> setup callback NEVER runs
    {
        const std::string root = base.path + "/fail_marker_rename";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool fail_active_rename = false;
        FsOps fs = default_fs_ops();
        fs.renameat2_fn = [&](int olddirfd, const char* oldp, int newdirfd, const char* newp, unsigned int flags) -> int {
            if (fail_active_rename) {
                errno = EIO;
                return -1;
            }
            return ::renameat2(olddirfd, oldp, newdirfd, newp, flags);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

        fail_active_rename = true;
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        bool setup_called = false;
        const auto adm = coord.admit_job("python", false, {}, [&](const std::string&, const std::string&, const ExecutionLimitOverrides&, std::string&) {
            setup_called = true;
            return true;
        }, noop_partial_clean_ok);
        EXPECT_TRUE(!adm.ok);
        EXPECT_EQ(adm.error_code, "ERR_DURABILITY_FAILED");
        EXPECT_TRUE(!adm.setup_callback_invoked);
        EXPECT_TRUE(!setup_called);
        EXPECT_TRUE(store.is_durability_failed());
        EXPECT_TRUE(!store.is_ready_for_admission());

        // Subsequent admission and clean shutdown are refused
        const auto adm2 = coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(!adm2.ok);
        const StateResult sd = coord.graceful_shutdown();
        EXPECT_TRUE(!sd.ok);

        // No stray temp files in active/
        std::string reason;
        EXPECT_TRUE(store.active_directory_is_empty(reason));
    }

    // 2. File fsync failure during active-job publication
    {
        const std::string root = base.path + "/fail_file_fsync";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool fail_file_fsync = false;
        FsOps fs = default_fs_ops();
        fs.fsync_fn = [&](int fd) -> int {
            struct stat st{};
            if (fail_file_fsync && ::fstat(fd, &st) == 0 && S_ISREG(st.st_mode)) {
                errno = EIO;
                return -1;
            }
            return ::fsync(fd);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        fail_file_fsync = true;

        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        bool setup_called = false;
        const auto adm = coord.admit_job("cpp", true, {}, [&](const std::string&, const std::string&, const ExecutionLimitOverrides&, std::string&) {
            setup_called = true;
            return true;
        }, noop_partial_clean_ok);
        EXPECT_TRUE(!adm.ok);
        EXPECT_EQ(adm.error_code, "ERR_DURABILITY_FAILED");
        EXPECT_TRUE(!setup_called);
        EXPECT_TRUE(store.is_durability_failed());
        std::string reason;
        EXPECT_TRUE(store.active_directory_is_empty(reason));
    }

    // 3. Directory fsync failure after rename -> ERR_UNCERTAIN_DURABILITY latches and blocks admission/clean shutdown
    {
        const std::string root = base.path + "/fail_dir_fsync";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool fail_dir_fsync = false;
        FsOps fs = default_fs_ops();
        fs.fsync_fn = [&](int fd) -> int {
            struct stat st{};
            if (fail_dir_fsync && ::fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)) {
                errno = EIO;
                return -1;
            }
            return ::fsync(fd);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        fail_dir_fsync = true;

        const StateResult pub = store.publish_active_job_marker("job-11111111-2222-4333-8444-555555555555");
        EXPECT_TRUE(!pub.ok);
        EXPECT_EQ(pub.error_code, "ERR_UNCERTAIN_DURABILITY");
        EXPECT_TRUE(store.is_durability_failed());
        EXPECT_TRUE(!store.is_ready_for_admission());
        EXPECT_TRUE(!store.publish_clean_shutdown().ok);
    }

    // 4. RENAME_NOREPLACE refuses overwriting existing active marker
    {
        const std::string root = base.path + "/no_replace";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        const std::string jid = "job-11111111-2222-4333-8444-555555555555";
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        const StateResult dup = store.publish_active_job_marker(jid);
        EXPECT_TRUE(!dup.ok);
        EXPECT_EQ(dup.error_code, "ERR_STATE_ALREADY_EXISTS");
        EXPECT_TRUE(!store.is_ready_for_admission());

        // Original active marker preserved on disk
        ActiveJobMarker parsed;
        std::string perr;
        EXPECT_TRUE(parse_active_job_marker(read_text_file(root + "/active/" + jid + ".json"), parsed, perr));
        EXPECT_EQ(parsed.job_id, jid);
    }

    return true;
}

bool test_cleanup_verification_failures_and_infra_latching() {
    TempDirGuard base("oj-state-cleanup");
    EXPECT_TRUE(!base.path.empty());

    // 1. Partial cleanup verification failure keeps active marker, persists cleanup-failure.json, blocks admission & clean shutdown
    {
        const std::string root = base.path + "/partial_ver";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);

        const auto adm = coord.admit_job("python", false, {}, [](const std::string&, const std::string&, const ExecutionLimitOverrides&, std::string&) {
            return true;
        }, noop_partial_clean_ok);
        EXPECT_TRUE(adm.ok);
        EXPECT_TRUE(lm.begin_execute(adm.job_id, 0).ok);
        EXPECT_TRUE(lm.complete_execute(adm.job_id, 0).ok);

        const auto clean = coord.cleanup_job(adm.job_id, false, [](const std::string&) {
            CleanupVerification v = all_cleanup_ok();
            v.cgroup_recursively_empty = false;
            v.failure_reason = "cgroup still populated";
            return v;
        });
        EXPECT_TRUE(!clean.ok);
        EXPECT_EQ(clean.state, BrokerState::CleanupFailed);
        EXPECT_TRUE(!clean.marker_removed);
        EXPECT_TRUE(clean.failure_record_persisted);
        EXPECT_TRUE(store.cleanup_failure_exists());
        EXPECT_TRUE(store.is_cleanup_failure_latched());

        // Active marker evidence AND cleanup-failure.json must both be preserved
        struct stat st{};
        EXPECT_EQ(::lstat((root + "/active/" + adm.job_id + ".json").c_str(), &st), 0);
        const std::string orig_cf = read_text_file(root + "/cleanup-failure.json");
        CleanupFailureRecord rec;
        std::string perr;
        EXPECT_TRUE(parse_cleanup_failure_record(orig_cf, rec, perr));
        EXPECT_EQ(rec.reason, "cgroup still populated");

        // Second record_cleanup_failure must NEVER overwrite original evidence
        EXPECT_TRUE(store.record_cleanup_failure("shutdown", "ERR_CLEANUP_FAILED", "second error", adm.job_id).ok);
        EXPECT_EQ(read_text_file(root + "/cleanup-failure.json"), orig_cf);

        // Graceful shutdown refused and session stays OPEN
        EXPECT_TRUE(!coord.graceful_shutdown().ok);
        SessionRecord sr;
        EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), sr, perr));
        EXPECT_EQ(sr.state, SessionMarkerState::Open);
    }

    // 2. Marker removal failure (unlinkat EIO) latches cleanup failure and persists evidence
    {
        const std::string root = base.path + "/unlink_fail";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool fail_active_unlink = false;
        FsOps fs = default_fs_ops();
        fs.unlinkat_fn = [&](int dirfd, const char* pathname, int flags) -> int {
            if (fail_active_unlink && std::string(pathname).find("job-") == 0) {
                errno = EIO;
                return -1;
            }
            return ::unlinkat(dirfd, pathname, flags);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        const auto adm = coord.admit_job("javascript", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(adm.ok);

        fail_active_unlink = true;
        const auto clean = coord.cleanup_job(adm.job_id, false, [](const std::string&) { return all_cleanup_ok(); });
        EXPECT_TRUE(!clean.ok);
        EXPECT_EQ(clean.error_code, "ERR_CLEANUP_FAILED");
        EXPECT_TRUE(!clean.marker_removed);
        EXPECT_TRUE(clean.failure_record_persisted);
        EXPECT_TRUE(store.is_cleanup_failure_latched());
        EXPECT_TRUE(store.cleanup_failure_exists());

        // Marker still exists on disk
        struct stat st{};
        EXPECT_EQ(::lstat((root + "/active/" + adm.job_id + ".json").c_str(), &st), 0);
    }

    // 3. Failure to persist cleanup-failure.json MUST still fail closed in current process
    {
        const std::string root = base.path + "/cf_persist_fail";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool block_cf_rename = false;
        FsOps fs = default_fs_ops();
        fs.renameat2_fn = [&](int olddirfd, const char* oldp, int newdirfd, const char* newp, unsigned int flags) -> int {
            if (block_cf_rename && std::string(newp) == "cleanup-failure.json") {
                errno = EIO;
                return -1;
            }
            return ::renameat2(olddirfd, oldp, newdirfd, newp, flags);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        const auto adm = coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(adm.ok);

        block_cf_rename = true;
        const auto clean = coord.cleanup_job(adm.job_id, false, [](const std::string&) {
            CleanupVerification v = all_cleanup_ok();
            v.workspace_removed = false;
            v.failure_reason = "workspace EBUSY";
            return v;
        });
        EXPECT_TRUE(!clean.ok);
        EXPECT_TRUE(!clean.failure_record_persisted);
        EXPECT_TRUE(store.has_latched_failure());
        EXPECT_TRUE(store.is_cleanup_failure_latched());
        EXPECT_TRUE(!store.is_ready_for_admission());
        EXPECT_TRUE(!coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok).ok);
        EXPECT_TRUE(!coord.graceful_shutdown().ok);
    }

    // 4. Successful cleanup followed by durable marker removal allows next admission and clean shutdown
    {
        const std::string root = base.path + "/clean_job";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);

        const auto adm1 = coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(adm1.ok);
        EXPECT_TRUE(lm.begin_execute(adm1.job_id, 0).ok);
        EXPECT_TRUE(lm.complete_execute(adm1.job_id, 0).ok);
        const auto cl1 = coord.cleanup_job(adm1.job_id, false, [](const std::string&) { return all_cleanup_ok(); });
        EXPECT_TRUE(cl1.ok);
        EXPECT_TRUE(cl1.marker_removed);
        EXPECT_EQ(cl1.state, BrokerState::Idle);

        std::string reason;
        EXPECT_TRUE(store.active_directory_is_empty(reason));
        EXPECT_TRUE(!store.cleanup_failure_exists());

        const auto adm2 = coord.admit_job("javascript", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(adm2.ok);
        // Shutdown while job is active must be blocked/fail
        EXPECT_TRUE(!coord.graceful_shutdown().ok);
        EXPECT_TRUE(lm.is_shutdown_requested());

        const auto cl2 = coord.cleanup_job(adm2.job_id, true, [](const std::string&) { return all_cleanup_ok(); });
        EXPECT_TRUE(cl2.ok);
        EXPECT_EQ(cl2.state, BrokerState::ShuttingDown);
        EXPECT_TRUE(lm.is_clean_shutdown_complete());
        EXPECT_TRUE(store.publish_clean_shutdown().ok);

        SessionRecord sr;
        std::string perr;
        EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), sr, perr));
        EXPECT_EQ(sr.state, SessionMarkerState::Clean);
        EXPECT_TRUE(sr.closed_at.has_value());

        // Restart on same cleanly shut-down root succeeds
        BrokerStateStore restarted(cfg);
        EXPECT_TRUE(restarted.startup([](std::string&) { return true; }).ok);
        EXPECT_TRUE(restarted.publish_clean_shutdown().ok);
    }

    // 5. Fatal infrastructure failure (artifact verification failed) followed by successful physical cleanup remains LATCHED
    {
        const std::string root = base.path + "/fatal_infra";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        {
            BrokerStateStore store(cfg);
            EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
            LifecycleMachine lm;
            BrokerAdmissionCoordinator coord(lm, store);

            const auto adm = coord.admit_job("cpp", true, {}, noop_setup_ok, noop_partial_clean_ok);
            EXPECT_TRUE(adm.ok);
            EXPECT_TRUE(lm.begin_compile(adm.job_id).ok);
            const auto comp = lm.complete_compile(adm.job_id, true, false);
            EXPECT_TRUE(comp.ok && comp.infrastructure_failure);
            EXPECT_EQ(comp.error_code, "ERR_ARTIFACT_VERIFICATION_FAILED");

            const auto cl = coord.cleanup_job(adm.job_id, false, [](const std::string&) { return all_cleanup_ok(); });
            EXPECT_TRUE(!cl.ok);
            EXPECT_TRUE(!cl.marker_removed);
            EXPECT_EQ(cl.state, BrokerState::CleanupFailed);
            EXPECT_EQ(cl.error_code, "ERR_ARTIFACT_VERIFICATION_FAILED");
            EXPECT_TRUE(cl.failure_record_persisted);
            EXPECT_TRUE(lm.is_fatal_infrastructure_failure());
            EXPECT_TRUE(store.cleanup_failure_exists());
            EXPECT_TRUE(store.has_active_job_marker(adm.job_id));

            // Further admission and clean shutdown are both refused
            EXPECT_TRUE(!coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok).ok);
            EXPECT_TRUE(!coord.graceful_shutdown().ok);
        }

        // Restart also refuses admission due to persisted cleanup-failure.json
        BrokerStateStore restarted(cfg);
        const StateResult r_res = restarted.startup([](std::string&) { return true; });
        EXPECT_TRUE(!r_res.ok);
        EXPECT_EQ(r_res.error_code, "ERR_CLEANUP_FAILED");
    }

    return true;
}

bool test_subprocess_sigkill_crash_recovery() {
    TempDirGuard base("oj-state-crash");
    EXPECT_TRUE(!base.path.empty());

    // 1. Subprocess abruptly killed (SIGKILL) while session is OPEN -> restart refuses admission (ERR_DIRTY_SESSION)
    {
        const std::string root = base.path + "/crash_open";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        int pfd[2] = {-1, -1};
        EXPECT_EQ(::pipe(pfd), 0);
        const pid_t pid = ::fork();
        EXPECT_TRUE(pid >= 0);
        if (pid == 0) {
            ::close(pfd[0]);
            BrokerStateStore child_store(cfg);
            if (!child_store.startup([](std::string&) { return true; }).ok) {
                ::_exit(2);
            }
            const char msg[] = "OPEN\n";
            const ssize_t ignored = ::write(pfd[1], msg, sizeof(msg) - 1);
            (void)ignored;
            ::close(pfd[1]);
            for (;;) {
                ::pause();
            }
        }

        ::close(pfd[1]);
        char buf[16]{};
        const ssize_t n = ::read(pfd[0], buf, sizeof(buf) - 1);
        ::close(pfd[0]);
        EXPECT_TRUE(n > 0);
        EXPECT_EQ(std::string(buf), "OPEN\n");

        ::kill(pid, SIGKILL);
        int status = 0;
        EXPECT_EQ(::waitpid(pid, &status, 0), pid);
        EXPECT_TRUE(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);

        // Restart detects dirty OPEN session and fails closed, preserving OPEN session.json
        BrokerStateStore restart(cfg);
        const StateResult sr = restart.startup([](std::string&) { return true; });
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_DIRTY_SESSION");
        EXPECT_TRUE(!restart.is_ready_for_admission());

        SessionRecord rec;
        std::string perr;
        EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), rec, perr));
        EXPECT_EQ(rec.state, SessionMarkerState::Open);
    }

    // 2. Subprocess abruptly killed (SIGKILL) right after active-job publication -> restart refuses admission (ERR_DIRTY_ACTIVE_STATE)
    {
        const std::string root = base.path + "/crash_active";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        int pfd[2] = {-1, -1};
        EXPECT_EQ(::pipe(pfd), 0);
        const pid_t pid = ::fork();
        EXPECT_TRUE(pid >= 0);
        if (pid == 0) {
            ::close(pfd[0]);
            BrokerStateStore child_store(cfg);
            if (!child_store.startup([](std::string&) { return true; }).ok) {
                ::_exit(2);
            }
            LifecycleMachine child_lm;
            BrokerAdmissionCoordinator coord(child_lm, child_store);
            const auto adm = coord.admit_job(
                "cpp",
                true,
                ExecutionLimitOverrides{2500u, 134217728ULL},
                noop_setup_ok,
                noop_partial_clean_ok);
            if (!adm.ok) {
                ::_exit(3);
            }
            const std::string line = adm.job_id + "\n";
            const ssize_t ignored = ::write(pfd[1], line.data(), line.size());
            (void)ignored;
            ::close(pfd[1]);
            for (;;) {
                ::pause();
            }
        }

        ::close(pfd[1]);
        char buf[128]{};
        const ssize_t n = ::read(pfd[0], buf, sizeof(buf) - 1);
        ::close(pfd[0]);
        EXPECT_TRUE(n > 5);
        std::string child_job_id(buf, static_cast<size_t>(n));
        if (!child_job_id.empty() && child_job_id.back() == '\n') {
            child_job_id.pop_back();
        }
        EXPECT_TRUE(is_valid_broker_job_id(child_job_id));

        ::kill(pid, SIGKILL);
        int status = 0;
        EXPECT_EQ(::waitpid(pid, &status, 0), pid);
        EXPECT_TRUE(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);

        // Verify marker and OPEN session exist before restart
        const std::string marker_path = root + "/active/" + child_job_id + ".json";
        ActiveJobMarker ajm;
        std::string perr;
        EXPECT_TRUE(parse_active_job_marker(read_text_file(marker_path), ajm, perr));
        EXPECT_EQ(ajm.job_id, child_job_id);

        // Restart fails closed with ERR_DIRTY_ACTIVE_STATE and preserves both evidence files
        BrokerStateStore restart(cfg);
        const StateResult sr = restart.startup([](std::string&) { return true; });
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_DIRTY_ACTIVE_STATE");
        EXPECT_TRUE(!restart.is_ready_for_admission());

        EXPECT_TRUE(parse_active_job_marker(read_text_file(marker_path), ajm, perr));
        SessionRecord rec;
        EXPECT_TRUE(parse_session_record(read_text_file(root + "/session.json"), rec, perr));
        EXPECT_EQ(rec.state, SessionMarkerState::Open);
    }

    return true;
}

bool test_phase_c2_persistent_state_corrections() {
    TempDirGuard base("oj-state-c2fix");
    EXPECT_TRUE(!base.path.empty());

    // 1. Missing startup verification callback and missing setup callback must both fail closed
    {
        const std::string root = base.path + "/missing_cbs";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore bad_start(cfg);
        const StateResult sr = bad_start.startup(CleanResourceVerifyFn{});
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_RESOURCE_VERIFICATION_FAILED");
        EXPECT_TRUE(!bad_start.is_ready_for_admission());

        BrokerStateStore ok_start(cfg);
        EXPECT_TRUE(ok_start.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, ok_start);
        const auto adm = coord.admit_job("python", false, {}, SetupJobResourcesFn{}, noop_partial_clean_ok);
        EXPECT_TRUE(!adm.ok);
        EXPECT_EQ(adm.error_code, "ERR_INVALID_ARGUMENT");
        EXPECT_TRUE(lm.state() == BrokerState::Idle);
        const auto adm_no_clean = coord.admit_job("python", false, {}, noop_setup_ok);
        EXPECT_TRUE(!adm_no_clean.ok);
        EXPECT_EQ(adm_no_clean.error_code, "ERR_INVALID_ARGUMENT");
        EXPECT_TRUE(ok_start.publish_clean_shutdown().ok);
    }

    // 2. inspect_cleanup_failure distinguishes Absent/Present/InspectionFailed, and unexpected fstatat blocks CLEAN shutdown
    {
        const std::string root = base.path + "/fstatat_fail";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool fail_cf_stat = false;
        FsOps fs = default_fs_ops();
        fs.fstatat_fn = [&](int dirfd, const char* path, struct stat* st, int flags) -> int {
            if (fail_cf_stat && std::string(path) == "cleanup-failure.json") {
                errno = EIO;
                return -1;
            }
            return ::fstatat(dirfd, path, st, flags);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        EXPECT_EQ(store.inspect_cleanup_failure().presence, FilePresence::Absent);

        fail_cf_stat = true;
        const auto insp = store.inspect_cleanup_failure();
        EXPECT_EQ(insp.presence, FilePresence::InspectionFailed);
        EXPECT_EQ(insp.err_no, EIO);

        const StateResult sd = store.publish_clean_shutdown();
        EXPECT_TRUE(!sd.ok);
        EXPECT_EQ(sd.error_code, "ERR_STATE_UNREADABLE");
        EXPECT_TRUE(store.is_open());
    }

    // 3. FIFO state file, hard-linked state file (nlink != 1), and mount crossing rejected without blocking
    {
        const std::string root = base.path + "/fifo_state";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);
        EXPECT_EQ(::unlink((root + "/initialized.json").c_str()), 0);
        EXPECT_EQ(::mkfifo((root + "/initialized.json").c_str(), 0600), 0);
        BrokerStateStore store(cfg);
        const StateResult sr = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_INVALID_PERMISSIONS");
    }
    {
        const std::string root = base.path + "/hardlink_state";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);
        EXPECT_EQ(::link((root + "/session.json").c_str(), (base.path + "/outside_link.json").c_str()), 0);
        BrokerStateStore store(cfg);
        const StateResult sr = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_INVALID_PERMISSIONS");
    }
    {
        const std::string root = base.path + "/mount_cross";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);
        FsOps fs = default_fs_ops();
        fs.fstat_fn = [&](int fd, struct stat* st) -> int {
            const int rc = ::fstat(fd, st);
            if (rc == 0 && S_ISREG(st->st_mode)) {
                st->st_dev += 1;  // Simulated cross-device regular state file
            }
            return rc;
        };
        BrokerStateStore store(cfg, fs);
        const StateResult sr = store.startup([](std::string&) { return true; });
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_INVALID_PERMISSIONS");
    }

    // 4. Resource setup failure AND thrown exception preserve active marker, latch fatal infra,
    //    write cleanup-failure.json, invoke partial cleanup once, and refuse further admission
    {
        const std::string root = base.path + "/setup_fail_throw";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);

        int partial_clean_calls = 0;
        const auto adm = coord.admit_job(
            "cpp",
            true,
            {},
            [](const std::string&, const std::string&, const ExecutionLimitOverrides&, std::string&) -> bool {
                throw std::runtime_error("cgroup mkdir EACCES");
            },
            [&](const std::string&) {
                ++partial_clean_calls;
                return all_cleanup_ok();
            });
        EXPECT_TRUE(!adm.ok);
        EXPECT_TRUE(adm.setup_callback_invoked);
        EXPECT_EQ(adm.error_code, "INTERNAL_ERROR");
        EXPECT_EQ(adm.state, BrokerState::CleanupFailed);
        EXPECT_EQ(partial_clean_calls, 1);
        EXPECT_TRUE(lm.is_fatal_infrastructure_failure());
        EXPECT_TRUE(store.is_cleanup_failure_latched());
        EXPECT_EQ(store.inspect_cleanup_failure().presence, FilePresence::Present);

        // Active marker must remain preserved on disk after setup failure
        struct stat st{};
        EXPECT_EQ(::lstat((root + "/active/" + adm.job_id + ".json").c_str(), &st), 0);

        // Repeated cleanup or admission cannot rerun cleanup or admit new work
        EXPECT_TRUE(!coord.cleanup_job(adm.job_id, false, [&](const std::string&) {
            ++partial_clean_calls;
            return all_cleanup_ok();
        }).ok);
        EXPECT_EQ(partial_clean_calls, 1);
        EXPECT_TRUE(!coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok).ok);
    }

    // 5. Post-unlink active/ dir_fsync failure -> ERR_UNCERTAIN_DURABILITY, marker gone, failure latched
    {
        const std::string root = base.path + "/post_unlink_fsync_fail";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool unlinked = false;
        FsOps fs = default_fs_ops();
        fs.unlinkat_fn = [&](int dirfd, const char* path, int flags) -> int {
            const int rc = ::unlinkat(dirfd, path, flags);
            if (rc == 0 && std::string(path).find("job-") == 0) {
                unlinked = true;
            }
            return rc;
        };
        fs.fsync_fn = [&](int fd) -> int {
            struct stat st{};
            if (unlinked && ::fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)) {
                errno = EIO;
                return -1;
            }
            return ::fsync(fd);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        const auto adm = coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(adm.ok);

        const auto clean = coord.cleanup_job(adm.job_id, false, [](const std::string&) { return all_cleanup_ok(); });
        EXPECT_TRUE(!clean.ok);
        EXPECT_EQ(clean.error_code, "ERR_UNCERTAIN_DURABILITY");
        EXPECT_TRUE(!clean.marker_removed);
        EXPECT_TRUE(store.is_durability_failed());
        EXPECT_TRUE(store.is_cleanup_failure_latched());
        EXPECT_TRUE(!store.is_ready_for_admission());
    }

    // 6. Post-CLEAN-rename dir_fsync failure -> ERR_UNCERTAIN_DURABILITY, cleanup-failure.json written,
    //    store stays open & latched, does NOT release lock as though shutdown succeeded
    {
        const std::string root = base.path + "/post_clean_rename_fsync_fail";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        bool renamed_clean = false;
        bool fail_clean_dir_fsync = false;
        FsOps fs = default_fs_ops();
        fs.renameat_fn = [&](int odf, const char* op, int ndf, const char* np) -> int {
            const int rc = ::renameat(odf, op, ndf, np);
            if (rc == 0 && fail_clean_dir_fsync && std::string(np) == "session.json") {
                renamed_clean = true;
            }
            return rc;
        };
        fs.fsync_fn = [&](int fd) -> int {
            struct stat st{};
            if (renamed_clean && ::fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)) {
                errno = EIO;
                return -1;
            }
            return ::fsync(fd);
        };

        BrokerStateStore store(cfg, fs);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        fail_clean_dir_fsync = true;

        const StateResult sd = store.publish_clean_shutdown();
        EXPECT_TRUE(!sd.ok);
        EXPECT_EQ(sd.error_code, "ERR_UNCERTAIN_DURABILITY");
        EXPECT_TRUE(store.is_open());
        EXPECT_TRUE(store.is_durability_failed());
        EXPECT_TRUE(store.is_cleanup_failure_latched());
        EXPECT_EQ(store.latched_error_code(), "ERR_UNCERTAIN_DURABILITY");
        EXPECT_EQ(store.inspect_cleanup_failure().presence, FilePresence::Present);

        // Lock was NOT released cleanly on failed shutdown: concurrent store sees lock held
        BrokerStateStore concurrent(cfg);
        EXPECT_EQ(concurrent.startup([](std::string&) { return true; }).error_code, "ERR_STATE_LOCK_HELD");
    }

    return true;
}

bool test_phase_c2_1_persistent_state_lock_and_containment() {
    TempDirGuard base("oj-state-c21");
    EXPECT_TRUE(!base.path.empty());

    // 1. Competing store instance & post-shutdown store CANNOT mutate state
    {
        const std::string root = base.path + "/competing";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore owner(cfg);
        EXPECT_TRUE(owner.startup([](std::string&) { return true; }).ok);
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(owner.publish_active_job_marker(jid).ok);

        BrokerStateStore competitor(cfg);
        EXPECT_EQ(competitor.startup([](std::string&) { return true; }).error_code, "ERR_STATE_LOCK_HELD");
        EXPECT_EQ(competitor.record_cleanup_failure("execution", "ERR_CLEANUP_FAILED", "rogue write", jid).error_code, "ERR_STATE_LOCK_FAILED");
        EXPECT_EQ(competitor.remove_active_job_marker(jid).error_code, "ERR_STATE_LOCK_FAILED");
        EXPECT_EQ(competitor.publish_clean_shutdown().error_code, "ERR_STATE_LOCK_FAILED");
        EXPECT_EQ(competitor.publish_active_job_marker(*generate_broker_job_id()).error_code, "ERR_STATE_LOCK_HELD");
        EXPECT_TRUE(!owner.cleanup_failure_exists());
        EXPECT_TRUE(owner.has_active_job_marker(jid));

        EXPECT_TRUE(owner.remove_active_job_marker(jid).ok);
        EXPECT_TRUE(owner.publish_clean_shutdown().ok);

        EXPECT_EQ(owner.publish_active_job_marker(*generate_broker_job_id()).error_code, "ERR_STATE_NOT_OPEN");
        EXPECT_EQ(owner.remove_active_job_marker(jid).error_code, "ERR_STATE_LOCK_FAILED");
        EXPECT_EQ(owner.record_cleanup_failure("shutdown", "ERR_CLEANUP_FAILED", "post shutdown mutation").error_code, "ERR_STATE_LOCK_FAILED");
        EXPECT_EQ(owner.publish_clean_shutdown().error_code, "ERR_STATE_LOCK_FAILED");
        EXPECT_TRUE(!owner.cleanup_failure_exists());
    }

    // 2. Correctly locked startup failure BEFORE OPEN can persist startup failure evidence
    {
        const std::string root = base.path + "/locked_startup_fail";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        const StateResult sr = store.startup([](std::string& why) {
            why = "residual cgroup in oj-jobs";
            return false;
        });
        EXPECT_EQ(sr.error_code, "ERR_RESOURCE_VERIFICATION_FAILED");
        EXPECT_TRUE(!store.is_open());
        const StateResult cf = store.record_cleanup_failure("startup", "ERR_RESOURCE_VERIFICATION_FAILED", "startup resource check failed");
        EXPECT_TRUE(cf.ok);
        EXPECT_EQ(store.inspect_cleanup_failure().presence, FilePresence::Present);
    }

    // 3. Cleanup-verification callback throwing exception latches cleanup failure and preserves evidence
    {
        const std::string root = base.path + "/cleanup_cb_throw";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        const auto adm = coord.admit_job("python", false, {}, noop_setup_ok, noop_partial_clean_ok);
        EXPECT_TRUE(adm.ok);

        const auto cl = coord.cleanup_job(adm.job_id, false, [](const std::string&) -> CleanupVerification {
            throw std::runtime_error("unexpected verification fault");
        });
        EXPECT_TRUE(!cl.ok);
        EXPECT_EQ(cl.state, BrokerState::CleanupFailed);
        EXPECT_EQ(cl.error_code, "ERR_CLEANUP_FAILED");
        EXPECT_TRUE(cl.failure_record_persisted);
        EXPECT_TRUE(!cl.marker_removed);
        EXPECT_TRUE(store.has_active_job_marker(adm.job_id));
        EXPECT_EQ(store.inspect_cleanup_failure().presence, FilePresence::Present);
    }

    // 4. Mismatched / foreign active-job marker identity rejected
    {
        const std::string root = base.path + "/mismatch_marker";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        BrokerStateStore store(cfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        EXPECT_TRUE(store.has_active_job_marker(jid));

        EXPECT_TRUE(write_text_file_0600(
            root + "/active/" + jid + ".json",
            std::string("{\"version\":1,\"job_id\":\"") + jid +
                "\",\"broker_instance_id\":\"brk-foreign-999\",\"admitted_at\":\"2026-01-01T00:00:00.000Z\",\"admission_state\":\"JOB_ADMITTED\"}"));
        EXPECT_TRUE(!store.has_active_job_marker(jid));
        std::string verr;
        EXPECT_TRUE(!store.verify_active_job_marker(jid, verr));
        EXPECT_TRUE(!store.remove_active_job_marker(jid).ok);
    }

    // 5. Ancestor symlink & StrictRootOnly /tmp ancestor rejection
    {
        const std::string real_parent = base.path + "/real_parent";
        const std::string sym_parent = base.path + "/sym_parent";
        EXPECT_EQ(::mkdir(real_parent.c_str(), 0700), 0);
        EXPECT_EQ(::symlink(real_parent.c_str(), sym_parent.c_str()), 0);
        const std::string sym_state = sym_parent + "/state";

        StateConfig sym_cfg = make_config(sym_state);
        const StateResult init_sym = initialize_state_root(sym_cfg);
        EXPECT_TRUE(!init_sym.ok);
        EXPECT_EQ(init_sym.error_code, "ERR_SYMLINK_DETECTED");

        const std::string direct_state = real_parent + "/state";
        EXPECT_TRUE(initialize_state_root(make_config(direct_state)).ok);
        BrokerStateStore sym_store(make_config(sym_state));
        EXPECT_EQ(sym_store.startup([](std::string&) { return true; }).error_code, "ERR_SYMLINK_DETECTED");

        StateConfig strict_cfg;
        strict_cfg.state_root = direct_state;
        strict_cfg.ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
        strict_cfg.use_current_euid = true;
        BrokerStateStore strict_store(strict_cfg);
        EXPECT_EQ(strict_store.startup([](std::string&) { return true; }).error_code, "ERR_UNSAFE_ANCESTOR");
    }

    return true;
}

bool test_offline_clean_state_readonly_verification() {
    TempDirGuard base("oj-ro-verify");

    // 1. Clean initialized state passes and does NOT create broker.lock or mutate session.json
    {
        const std::string root = base.path + "/clean";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);

        const std::string before_sess = read_text_file(root + "/session.json");
        const StateResult r = verify_state_root_clean_readonly(cfg);
        EXPECT_TRUE(r.ok);
        EXPECT_EQ(read_text_file(root + "/session.json"), before_sess);

        struct stat lk_st{};
        EXPECT_TRUE(::lstat((root + "/broker.lock").c_str(), &lk_st) != 0 && errno == ENOENT);
    }

    // 2. Missing initialized.json or session.json fails
    {
        const std::string root = base.path + "/missing_init";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);
        EXPECT_EQ(::unlink((root + "/initialized.json").c_str()), 0);
        const StateResult r = verify_state_root_clean_readonly(cfg);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "ERR_MISSING_STATE");
    }

    // 3. OPEN session fails and remains OPEN (never rewritten)
    {
        const std::string root = base.path + "/open_sess";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);
        {
            BrokerStateStore store(cfg);
            EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);
            // Active lock held -> fails ERR_STATE_LOCK_HELD
            const StateResult locked_r = verify_state_root_clean_readonly(cfg);
            EXPECT_TRUE(!locked_r.ok);
            EXPECT_EQ(locked_r.error_code, "ERR_STATE_LOCK_HELD");
            // Simulate crash without shutdown by releasing lock? No, let's test OPEN without lock:
        }
        // Now lock is released, but wait - store destructor doesn't publish CLEAN, so session.json is still OPEN!
        const StateResult open_r = verify_state_root_clean_readonly(cfg);
        EXPECT_TRUE(!open_r.ok);
        EXPECT_EQ(open_r.error_code, "ERR_DIRTY_SESSION");
    }

    // 4. cleanup-failure.json fails and is preserved
    {
        const std::string root = base.path + "/cf_present";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);
        {
            int fd = ::open((root + "/cleanup-failure.json").c_str(), O_CREAT | O_WRONLY | O_TRUNC, 0600);
            EXPECT_TRUE(fd >= 0);
            const char* body = "{\"version\":1}";
            EXPECT_EQ(::write(fd, body, std::strlen(body)), static_cast<ssize_t>(std::strlen(body)));
            ::close(fd);
        }
        const StateResult cf_r = verify_state_root_clean_readonly(cfg);
        EXPECT_TRUE(!cf_r.ok);
        EXPECT_EQ(cf_r.error_code, "ERR_CLEANUP_FAILED");
        struct stat st{};
        EXPECT_EQ(::lstat((root + "/cleanup-failure.json").c_str(), &st), 0);
    }

    // 5. Active job marker fails
    {
        const std::string root = base.path + "/active_marker";
        const StateConfig cfg = make_config(root);
        EXPECT_TRUE(initialize_state_root(cfg).ok);
        int fd = ::open((root + "/active/job-00000000-0000-4000-8000-000000000001.json").c_str(), O_CREAT | O_WRONLY | O_TRUNC, 0600);
        EXPECT_TRUE(fd >= 0);
        ::close(fd);
        const StateResult act_r = verify_state_root_clean_readonly(cfg);
        EXPECT_TRUE(!act_r.ok);
        EXPECT_EQ(act_r.error_code, "ERR_DIRTY_ACTIVE_STATE");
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

    run_one("test_init_empty_and_refuse_unexpected_existing", test_init_empty_and_refuse_unexpected_existing);
    run_one("test_lock_contention_and_stale_lock_inode", test_lock_contention_and_stale_lock_inode);
    run_one("test_missing_corrupt_symlink_version_and_permission_checks", test_missing_corrupt_symlink_version_and_permission_checks);
    run_one("test_clean_startup_failure_before_open_and_eintr_partial_writes", test_clean_startup_failure_before_open_and_eintr_partial_writes);
    run_one("test_atomic_write_fault_injections_and_admission_gate", test_atomic_write_fault_injections_and_admission_gate);
    run_one("test_cleanup_verification_failures_and_infra_latching", test_cleanup_verification_failures_and_infra_latching);
    run_one("test_subprocess_sigkill_crash_recovery", test_subprocess_sigkill_crash_recovery);
    run_one("test_phase_c2_persistent_state_corrections", test_phase_c2_persistent_state_corrections);
    run_one("test_phase_c2_1_persistent_state_lock_and_containment", test_phase_c2_1_persistent_state_lock_and_containment);
    run_one("test_offline_clean_state_readonly_verification", test_offline_clean_state_readonly_verification);

    std::cout << "SUMMARY: " << (g_tests_run - g_tests_failed) << "/" << g_tests_run << " passed\n";
    return g_tests_failed == 0 ? 0 : 1;
}
