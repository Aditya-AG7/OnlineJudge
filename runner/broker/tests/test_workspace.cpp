#include "../workspace.hpp"
#include "../state.hpp"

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

bool write_raw(const std::string& path, const std::string& data, mode_t mode) {
    const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, mode);
    if (fd < 0) return false;
    size_t off = 0;
    while (off < data.size()) {
        const ssize_t n = ::write(fd, data.data() + off, data.size() - off);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            ::close(fd);
            return false;
        }
        off += static_cast<size_t>(n);
    }
    ::fchmod(fd, mode);
    ::close(fd);
    return true;
}

WorkspaceConfig make_ws_cfg(const std::string& jobs_root) {
    WorkspaceConfig cfg;
    cfg.jobs_root = jobs_root;
    cfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    cfg.expected_owner_uid = ::geteuid();
    cfg.expected_artifact_uid = ::geteuid();
    cfg.expected_artifact_gid = ::getegid();
    return cfg;
}

StateConfig make_state_cfg(const std::string& state_root) {
    StateConfig cfg;
    cfg.state_root = state_root;
    cfg.profile = "azure-small";
    cfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    cfg.use_current_euid = true;
    return cfg;
}

bool test_workspace_creation_permissions_and_marker_gate() {
    TempDirGuard base("oj-ws-create");
    EXPECT_TRUE(!base.path.empty());

    const std::string state_root = base.path + "/state";
    const std::string jobs_root = base.path + "/jobs";
    const StateConfig scfg = make_state_cfg(state_root);
    const WorkspaceConfig wcfg = make_ws_cfg(jobs_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);

    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    const std::string jid_unpub = "job-11111111-2222-4333-8444-555555555555";
    JobWorkspaceHandle ws_fail;
    // Must refuse workspace creation BEFORE durable active marker is published
    const WorkspaceResult pre_res = create_job_workspace(wcfg, store, jid_unpub, "cpp", "int main(){return 0;}\n", ws_fail);
    EXPECT_TRUE(!pre_res.ok);
    EXPECT_EQ(pre_res.error_code, "ERR_MISSING_ACTIVE_MARKER");

    // Verify all 5 languages create expected filenames and exact compatibility permissions
    struct LangExpect {
        const char* lang;
        const char* filename;
        const char* code;
    };
    const LangExpect cases[] = {
        {"c", "main.c", "int main(void){return 0;}\n"},
        {"cpp", "main.cpp", "int main(){return 0;}\n"},
        {"python", "main.py", "print('hi')\r\n"},
        {"javascript", "main.js", "console.log(1);\n"},
        {"java", "Main.java", "public class Main { public static void main(String[] a){} }\n"},
    };

    for (int i = 0; i < 5; ++i) {
        const auto jid_opt = generate_broker_job_id();
        EXPECT_TRUE(jid_opt.has_value());
        const std::string jid = *jid_opt;
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);

        JobWorkspaceHandle ws;
        const WorkspaceResult cr = create_job_workspace(wcfg, store, jid, cases[i].lang, cases[i].code, ws);
        EXPECT_TRUE(cr.ok);
        EXPECT_EQ(ws.source_filename, cases[i].filename);

        struct stat st{};
        EXPECT_EQ(::lstat(jobs_root.c_str(), &st), 0);
        EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0711u);
        EXPECT_EQ(::lstat((jobs_root + "/" + jid).c_str(), &st), 0);
        EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0711u);
        EXPECT_EQ(::lstat((jobs_root + "/" + jid + "/src").c_str(), &st), 0);
        EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0755u);
        EXPECT_EQ(::lstat((jobs_root + "/" + jid + "/src/" + cases[i].filename).c_str(), &st), 0);
        EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0644u);
        EXPECT_EQ(::lstat((jobs_root + "/" + jid + "/build").c_str(), &st), 0);
        EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0733u);
        EXPECT_EQ(::lstat((jobs_root + "/" + jid + "/meta").c_str(), &st), 0);
        EXPECT_EQ(static_cast<unsigned int>(st.st_mode & 0777), 0700u);

        // Source-byte preservation (including \r\n for python)
        std::string read_back;
        EXPECT_TRUE(read_pinned_regular_file(ws.src_dir, cases[i].filename, 4096u, read_back).ok);
        EXPECT_EQ(read_back, std::string(cases[i].code));

        // Exclusive creation refuses reusing existing job dir
        JobWorkspaceHandle dup_ws;
        const WorkspaceResult dup_res = create_job_workspace(wcfg, store, jid, cases[i].lang, cases[i].code, dup_ws);
        EXPECT_TRUE(!dup_res.ok);
        EXPECT_EQ(dup_res.error_code, "ERR_PATH_EXISTS");

        // Cleanup requires confirmed termination & recursive cgroup emptiness
        EXPECT_TRUE(!cleanup_job_workspace(wcfg, jid, CleanupPreconditions{false, true}).ok);
        EXPECT_TRUE(!cleanup_job_workspace(wcfg, jid, CleanupPreconditions{true, false}).ok);
        EXPECT_TRUE(cleanup_job_workspace(wcfg, jid, CleanupPreconditions{true, true}).ok);
        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    EXPECT_TRUE(store.publish_clean_shutdown().ok);
    return true;
}

bool test_build_artifact_verification_and_safe_cleanup() {
    TempDirGuard base("oj-ws-art");
    EXPECT_TRUE(!base.path.empty());

    const std::string state_root = base.path + "/state";
    const std::string jobs_root = base.path + "/jobs";
    const StateConfig scfg = make_state_cfg(state_root);
    const WorkspaceConfig wcfg = make_ws_cfg(jobs_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);

    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    // 1. C++ artifact verification: valid regular exec binary vs missing vs symlink vs hardlink
    {
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        JobWorkspaceHandle ws;
        EXPECT_TRUE(create_job_workspace(wcfg, store, jid, "cpp", "int main(){return 0;}\n", ws).ok);

        EXPECT_TRUE(!verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, true}).ok);  // missing
        const std::string bin_path = jobs_root + "/" + jid + "/build/main";
        EXPECT_TRUE(write_raw(bin_path, "ELF-compiled-bin", 0755));
        // Missing termination/cgroup-empty preconditions rejected
        EXPECT_EQ(verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{false, true}).error_code, "ERR_CLEANUP_PRECONDITION_UNMET");
        EXPECT_EQ(verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, false}).error_code, "ERR_CLEANUP_PRECONDITION_UNMET");
        EXPECT_TRUE(verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, true}).ok);

        // Hardlink inside build rejected
        EXPECT_EQ(::link(bin_path.c_str(), (base.path + "/hl_main").c_str()), 0);
        EXPECT_EQ(verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, true}).error_code, "ERR_HARDLINK_FORBIDDEN");
        EXPECT_EQ(::unlink((base.path + "/hl_main").c_str()), 0);

        // Setuid / setgid permission bits rejected
        EXPECT_EQ(::chmod(bin_path.c_str(), 04755), 0);
        EXPECT_EQ(verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, true}).error_code, "ERR_INVALID_PERMISSIONS");
        EXPECT_EQ(::chmod(bin_path.c_str(), 0755), 0);

        // Default production artifact UID/GID (65534:65534) vs broker UID rejection
        if (::geteuid() != 65534) {
            WorkspaceConfig prod_art = wcfg;
            prod_art.expected_artifact_uid = 65534;
            prod_art.expected_artifact_gid = 65534;
            EXPECT_EQ(verify_compiled_artifacts(prod_art, ws, ArtifactVerifyPreconditions{true, true}).error_code, "ERR_INVALID_PERMISSIONS");
        }

        // Symlink inside build rejected
        EXPECT_EQ(::unlink(bin_path.c_str()), 0);
        EXPECT_EQ(::symlink("/bin/sh", bin_path.c_str()), 0);
        EXPECT_TRUE(!verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, true}).ok);

        EXPECT_TRUE(cleanup_job_workspace(wcfg, jid, CleanupPreconditions{true, true}).ok);
        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    // 2. Java allows Main.class + legitimate Helper.class, rejects symlinks or unexpected non-class artifacts
    {
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        JobWorkspaceHandle ws;
        EXPECT_TRUE(create_job_workspace(wcfg, store, jid, "java", "class Main {}\n", ws).ok);

        const std::string bdir = jobs_root + "/" + jid + "/build";
        EXPECT_TRUE(write_raw(bdir + "/Main.class", "\xCA\xFE\xBA\xBEtest", 0644));
        EXPECT_TRUE(write_raw(bdir + "/Main$Helper.class", "\xCA\xFE\xBA\xBEh", 0644));
        EXPECT_TRUE(verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, true}).ok);

        EXPECT_TRUE(write_raw(bdir + "/stray.txt", "bad", 0644));
        EXPECT_TRUE(!verify_compiled_artifacts(wcfg, ws, ArtifactVerifyPreconditions{true, true}).ok);

        // Test safe cleanup with permission-constrained subdirs (0500 and inaccessible 0000 nested dir!),
        // symlink (without touching target!), and external hard-linked file (without chmod/chowning target!)
        const std::string victim_target = base.path + "/external_target.txt";
        EXPECT_TRUE(write_raw(victim_target, "do-not-delete-or-chmod", 0444));
        EXPECT_EQ(::unlink((bdir + "/stray.txt").c_str()), 0);
        EXPECT_EQ(::symlink(victim_target.c_str(), (bdir + "/sym_out").c_str()), 0);
        EXPECT_EQ(::link(victim_target.c_str(), (bdir + "/hl_out").c_str()), 0);
        EXPECT_EQ(::mkdir((bdir + "/locked").c_str(), 0700), 0);
        EXPECT_EQ(::mkdir((bdir + "/locked/inaccessible").c_str(), 0700), 0);
        EXPECT_TRUE(write_raw(bdir + "/locked/inaccessible/deep.txt", "x", 0600));
        EXPECT_EQ(::chmod((bdir + "/locked/inaccessible").c_str(), 0000), 0);
        EXPECT_EQ(::chmod((bdir + "/locked").c_str(), 0500), 0);

        EXPECT_TRUE(cleanup_job_workspace(wcfg, jid, CleanupPreconditions{true, true}).ok);

        // jobs_root permissions remain strictly 0711 (never escalated during cleanup)
        struct stat jst{};
        EXPECT_EQ(::lstat(jobs_root.c_str(), &jst), 0);
        EXPECT_EQ(static_cast<unsigned int>(jst.st_mode & 0777), 0711u);

        // Verify external target untouched and mode still 0444
        struct stat tst{};
        EXPECT_EQ(::lstat(victim_target.c_str(), &tst), 0);
        EXPECT_EQ(static_cast<unsigned int>(tst.st_mode & 0777), 0444u);
        std::string vdata;
        PinnedDir base_pd;
        RootPinOptions bo;
        bo.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        bo.expected_root_uid = ::geteuid();
        bo.reject_group_or_world_write_on_root = false;
        EXPECT_TRUE(pin_trusted_root_dir(base.path, bo, base_pd).ok);
        EXPECT_TRUE(read_pinned_regular_file(base_pd, "external_target.txt", 1024, vdata).ok);
        EXPECT_EQ(vdata, "do-not-delete-or-chmod");

        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    // 3. Bounded entry cap during cleanup fails closed without unbounded traversal
    {
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        JobWorkspaceHandle ws;
        EXPECT_TRUE(create_job_workspace(wcfg, store, jid, "python", "print(1)\n", ws).ok);
        WorkspaceConfig tiny = wcfg;
        tiny.max_cleanup_entries = 2u;  // < 4 (src, build, meta + main.py)
        const WorkspaceResult lim = cleanup_job_workspace(tiny, jid, CleanupPreconditions{true, true});
        EXPECT_TRUE(!lim.ok);
        EXPECT_EQ(lim.error_code, "ERR_CLEANUP_ENTRIES_EXCEEDED");

        // Full config cleans cleanly
        EXPECT_TRUE(cleanup_job_workspace(wcfg, jid, CleanupPreconditions{true, true}).ok);
        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    EXPECT_TRUE(store.publish_clean_shutdown().ok);
    return true;
}

bool test_partial_workspace_tracking_and_ownership_separation() {
    TempDirGuard base("oj-ws-c21");
    EXPECT_TRUE(!base.path.empty());

    const std::string state_root = base.path + "/state";
    const std::string jobs_root = base.path + "/jobs";
    const StateConfig scfg = make_state_cfg(state_root);
    const WorkspaceConfig wcfg = make_ws_cfg(jobs_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);

    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    // 1. Tracked partial creation retains ResourceLifecycleState and cleans partial dirs at every stage
    const WorkspaceSetupFaultStage stages[] = {
        WorkspaceSetupFaultStage::AfterJobDirCreate,
        WorkspaceSetupFaultStage::AfterSrcDirCreate,
        WorkspaceSetupFaultStage::AfterBuildDirCreate,
        WorkspaceSetupFaultStage::AfterMetaDirCreate,
        WorkspaceSetupFaultStage::AfterSourceWrite,
    };
    for (WorkspaceSetupFaultStage stg : stages) {
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        JobWorkspaceRecord rec;
        const WorkspaceResult cr = create_job_workspace_tracked(
            wcfg, store, jid, "cpp", "int main(){return 0;}\n", rec, stg);
        EXPECT_TRUE(!cr.ok);
        EXPECT_EQ(cr.error_code, "ERR_INJECTED_FAULT");
        EXPECT_TRUE(rec.has_created_resources());
        EXPECT_EQ(rec.lifecycle, ResourceLifecycleState::PartiallyInitialized);
        EXPECT_TRUE(rec.job_dir.valid());

        // Coordinated rollback removes all partially created subdirectories/files cleanly
        EXPECT_TRUE(cleanup_job_workspace_record(wcfg, rec, CleanupPreconditions{true, true}).ok);
        EXPECT_EQ(rec.lifecycle, ResourceLifecycleState::CleanupVerified);
        struct stat st{};
        EXPECT_TRUE(::lstat((jobs_root + "/" + jid).c_str(), &st) != 0 && errno == ENOENT);
        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    // 2. EEXIST failure leaves JobWorkspaceRecord NotCreated and NEVER deletes pre-existing resource
    {
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        const std::string pre_dir = jobs_root + "/" + jid;
        EXPECT_EQ(::mkdir(pre_dir.c_str(), 0711), 0);
        EXPECT_TRUE(write_raw(pre_dir + "/keep.txt", "do-not-delete", 0644));

        JobWorkspaceRecord rec;
        const WorkspaceResult dup = create_job_workspace_tracked(
            wcfg, store, jid, "python", "print(1)\n", rec, WorkspaceSetupFaultStage::None);
        EXPECT_TRUE(!dup.ok);
        EXPECT_EQ(dup.error_code, "ERR_PATH_EXISTS");
        EXPECT_EQ(rec.lifecycle, ResourceLifecycleState::NotCreated);
        EXPECT_TRUE(!rec.has_created_resources());
        EXPECT_TRUE(cleanup_job_workspace_record(wcfg, rec, CleanupPreconditions{true, true}).ok);

        struct stat keep_st{};
        EXPECT_EQ(::lstat((pre_dir + "/keep.txt").c_str(), &keep_st), 0);
        EXPECT_TRUE(cleanup_job_workspace(wcfg, jid, CleanupPreconditions{true, true}).ok);
        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    // 3. When running as root in isolated /tmp fixture, verify 65534:65534 compiler artifact ownership
    if (::geteuid() == 0) {
        const std::string jid = *generate_broker_job_id();
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        WorkspaceConfig root_ws;
        root_ws.jobs_root = jobs_root;
        root_ws.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        root_ws.expected_owner_uid = 0;
        root_ws.expected_artifact_uid = 65534;
        root_ws.expected_artifact_gid = 65534;

        JobWorkspaceRecord rec;
        EXPECT_TRUE(create_job_workspace_tracked(
            root_ws, store, jid, "c", "int main(){return 0;}\n", rec, WorkspaceSetupFaultStage::None).ok);
        const std::string main_bin = jobs_root + "/" + jid + "/build/main";
        EXPECT_TRUE(write_raw(main_bin, "ELF-sandbox-compiled", 0755));
        // Owned by root (0:0) MUST fail when expected_artifact_uid=65534
        EXPECT_EQ(verify_compiled_artifacts(root_ws, rec, ArtifactVerifyPreconditions{true, true}).error_code, "ERR_INVALID_PERMISSIONS");
        // Chown to 65534:65534 (nsjail --user 65534:65534:1) succeeds
        EXPECT_EQ(::chown(main_bin.c_str(), 65534, 65534), 0);
        EXPECT_TRUE(verify_compiled_artifacts(root_ws, rec, ArtifactVerifyPreconditions{true, true}).ok);

        EXPECT_TRUE(cleanup_job_workspace_record(root_ws, rec, CleanupPreconditions{true, true}).ok);
        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    EXPECT_TRUE(store.publish_clean_shutdown().ok);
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

    run_one("test_workspace_creation_permissions_and_marker_gate", test_workspace_creation_permissions_and_marker_gate);
    run_one("test_build_artifact_verification_and_safe_cleanup", test_build_artifact_verification_and_safe_cleanup);
    run_one("test_partial_workspace_tracking_and_ownership_separation", test_partial_workspace_tracking_and_ownership_separation);

    std::cout << "SUMMARY: " << (g_tests_run - g_tests_failed) << "/" << g_tests_run << " passed\n";
    return g_tests_failed == 0 ? 0 : 1;
}
