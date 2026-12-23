#include "sandbox.hpp"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

using namespace oj::broker;

#define EXPECT_TRUE(cond)                                                                         \
    do {                                                                                          \
        if (!(cond)) {                                                                            \
            std::cerr << "FAIL at " << __FILE__ << ":" << __LINE__ << ": " #cond << std::endl;   \
            return false;                                                                         \
        }                                                                                         \
    } while (0)

#define EXPECT_EQ(a, b)                                                                           \
    do {                                                                                          \
        if (!((a) == (b))) {                                                                      \
            std::cerr << "FAIL at " << __FILE__ << ":" << __LINE__ << ": " #a " != " #b           \
                      << std::endl;                                                               \
            return false;                                                                         \
        }                                                                                         \
    } while (0)

namespace {

struct TempDir {
    std::string path;
    explicit TempDir(const std::string& prefix) {
        std::string tmpl = "/tmp/" + prefix + "_XXXXXX";
        std::vector<char> buf(tmpl.begin(), tmpl.end());
        buf.push_back('\0');
        char* res = ::mkdtemp(buf.data());
        if (res) {
            path = res;
        }
    }
    ~TempDir() {
        if (!path.empty()) {
            std::string cmd = "rm -rf '" + path + "' 2>/dev/null || true";
            const int rc = ::system(cmd.c_str());
            (void)rc;
        }
    }
};

struct MockCgTree {
    struct Node {
        uint64_t dev = 99;
        uint64_t ino = 1;
        uid_t uid = 0;
        gid_t gid = 0;
        std::map<std::string, std::string> files;
    };
    std::map<std::string, Node> dirs;
    std::string self_cg = "/onlinejudge.slice/onlinejudge-broker.service";
    uint64_t next_ino = 100;

    void mk(const std::string& p, std::map<std::string, std::string> f) {
        Node n;
        n.ino = next_ino++;
        n.files = std::move(f);
        dirs[p] = std::move(n);
    }

    void seed() {
        dirs.clear();
        const std::string root = "/sys/fs/cgroup";
        const std::string slice = root + "/onlinejudge.slice";
        const std::string runner = slice + "/onlinejudge-runner.service";
        const std::string broker = slice + "/onlinejudge-broker.service";
        mk(root, {{"cgroup.controllers", "cpu memory pids\n"}});
        mk(slice, {
            {"cgroup.controllers", "cpu memory pids\n"},
            {"cgroup.subtree_control", "cpu memory pids\n"},
            {"memory.high", "402653184\n"},
            {"memory.max", "469762048\n"},
            {"memory.swap.max", "0\n"},
            {"pids.max", "128\n"},
            {"cpu.max", "125000 100000\n"},
            {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        });
        mk(runner, {
            {"cgroup.controllers", "cpu memory pids\n"},
            {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        });
        mk(broker, {
            {"cgroup.controllers", "cpu memory pids\n"},
            {"cgroup.subtree_control", "cpu memory pids\n"},
            {"cgroup.procs", "1001\n"},
            {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        });
    }

    void simulate_leaf(const std::string& phase_path, pid_t pid, const PhaseResourceLimits& lim) {
        const std::string leaf = phase_path + "/NSJAIL." + std::to_string(static_cast<long long>(pid));
        const uint64_t quota_us = static_cast<uint64_t>(lim.cpu_ms_per_sec) * 1000ULL;
        mk(leaf, {
            {"cgroup.controllers", "cpu memory pids\n"},
            {"cgroup.subtree_control", "\n"},
            {"cgroup.events", "populated 0\n"},
            {"cgroup.procs", std::to_string(static_cast<long long>(pid)) + "\n"},
            {"cgroup.kill", ""},
            {"memory.max", std::to_string(lim.memory_bytes) + "\n"},
            {"memory.swap.max", "0\n"},
            {"pids.max", std::to_string(lim.pids_max) + "\n"},
            {"cpu.max", std::to_string(quota_us) + " 1000000\n"},
            {"memory.current", "4096\n"},
            {"memory.peak", "65536\n"},
            {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        });
    }

    CgroupOps ops() {
        CgroupOps o;
        o.verify_cgroup2_fs = [](const std::string&, std::string&) { return true; };
        o.read_self_cgroup = [this](std::string& rel, std::string&) {
            rel = self_cg;
            return true;
        };
        o.stat_dir = [this](const std::string& p, bool& exists, bool& is_dir, uint64_t& dev, uint64_t& ino, std::string&) {
            auto it = dirs.find(p);
            if (it == dirs.end()) {
                exists = false;
                is_dir = false;
                dev = 0;
                ino = 0;
                return true;
            }
            exists = true;
            is_dir = true;
            dev = it->second.dev;
            ino = it->second.ino;
            return true;
        };
        o.list_subdirs = [this](const std::string& p, std::vector<std::string>& out, std::string& err) {
            if (!dirs.count(p)) {
                err = "ENOENT";
                return false;
            }
            out.clear();
            const std::string prefix = p + "/";
            for (const auto& kv : dirs) {
                if (kv.first.size() > prefix.size() && kv.first.compare(0, prefix.size(), prefix) == 0) {
                    const std::string rest = kv.first.substr(prefix.size());
                    if (rest.find('/') == std::string::npos) {
                        out.push_back(rest);
                    }
                }
            }
            return true;
        };
        o.mkdir_p_single = [this](const std::string& p, std::string& err) {
            if (dirs.count(p)) {
                err = "EEXIST";
                return false;
            }
            mk(p, {
                {"cgroup.controllers", "cpu memory pids\n"},
                {"cgroup.subtree_control", ""},
                {"cgroup.events", "populated 0\n"},
                {"cgroup.procs", ""},
                {"cgroup.kill", ""},
                {"memory.max", "max\n"},
                {"pids.max", "max\n"},
                {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
                {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            });
            return true;
        };
        o.rmdir_dir = [this](const std::string& p, std::string& err) {
            auto it = dirs.find(p);
            if (it == dirs.end()) {
                err = "ENOENT";
                return false;
            }
            dirs.erase(it);
            return true;
        };
        o.read_file = [this](const std::string& p, std::string& content, int& err_no, std::string& err) {
            const auto slash = p.rfind('/');
            if (slash == std::string::npos) {
                err_no = EINVAL;
                err = "EINVAL";
                return false;
            }
            const std::string d = p.substr(0, slash);
            const std::string f = p.substr(slash + 1);
            auto it = dirs.find(d);
            if (it == dirs.end()) {
                err_no = ENOENT;
                err = "ENOENT";
                return false;
            }
            auto fit = it->second.files.find(f);
            if (fit == it->second.files.end()) {
                err_no = ENOENT;
                err = "ENOENT";
                return false;
            }
            err_no = 0;
            content = fit->second;
            return true;
        };
        o.write_file = [this](const std::string& p, const std::string& content, std::string& err) {
            const auto slash = p.rfind('/');
            if (slash == std::string::npos) {
                err = "EINVAL";
                return false;
            }
            const std::string d = p.substr(0, slash);
            const std::string f = p.substr(slash + 1);
            auto it = dirs.find(d);
            if (it == dirs.end()) {
                err = "ENOENT";
                return false;
            }
            std::string val = content;
            if (f == "cgroup.subtree_control" && val.find('+') != std::string::npos) {
                it->second.files[f] = "cpu memory pids\n";
            } else if (f == "cgroup.kill") {
                it->second.files["cgroup.events"] = "populated 0\n";
            } else if ((f == "memory.max" || f == "memory.swap.max" || f == "pids.max") &&
                       !val.empty() && val.back() != '\n') {
                it->second.files[f] = val + "\n";
            } else {
                it->second.files[f] = val;
            }
            return true;
        };
        return o;
    }
};

PinnedRelease make_synthetic_pinned_release(const std::string& base_dir) {
    PinnedRelease rel;
    rel.release_id = "test-release-1";
    rel.canonical_path = base_dir + "/release";
    ::mkdir(rel.canonical_path.c_str(), 0755);
    rel.release_root.fd = UniqueFd(::open(rel.canonical_path.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC));
    rel.nsjail_exec_fd = UniqueFd(::open("/bin/true", O_RDONLY | O_CLOEXEC));
    rel.seccomp_policies["compile"] = rel.canonical_path + "/runner/seccomp/compile.policy";
    rel.seccomp_policies["c"] = rel.canonical_path + "/runner/seccomp/c.policy";
    rel.seccomp_policies["cpp"] = rel.canonical_path + "/runner/seccomp/cpp.policy";
    rel.seccomp_policies["python"] = rel.canonical_path + "/runner/seccomp/python.policy";
    rel.seccomp_policies["javascript"] = rel.canonical_path + "/runner/seccomp/javascript.policy";
    rel.seccomp_policies["java"] = rel.canonical_path + "/runner/seccomp/java.policy";
    return rel;
}

WorkspaceConfig make_ws_config(const std::string& jobs_root) {
    WorkspaceConfig cfg;
    cfg.jobs_root = jobs_root;
    cfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    cfg.expected_owner_uid = ::geteuid();
    cfg.expected_artifact_uid = ::geteuid();
    cfg.expected_artifact_gid = ::getegid();
    return cfg;
}

StateConfig make_state_config(const std::string& state_root) {
    StateConfig cfg;
    cfg.state_root = state_root;
    cfg.expected_uid = ::geteuid();
    cfg.use_current_euid = true;
    cfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    cfg.profile = "azure-small";
    cfg.boot_id_fn = []() -> std::optional<std::string> { return std::string("test-boot-id"); };
    return cfg;
}

bool contains_pair(const std::vector<std::string>& argv, const std::string& flag, const std::string& val) {
    for (size_t i = 0; i + 1 < argv.size(); ++i) {
        if (argv[i] == flag && argv[i + 1] == val) {
            return true;
        }
    }
    return false;
}

bool contains_flag(const std::vector<std::string>& argv, const std::string& flag) {
    return std::find(argv.begin(), argv.end(), flag) != argv.end();
}

}  // namespace

static bool test_nsjail_args_all_five_languages() {
    TempDir tmp("oj_sbx_args");
    const PinnedRelease rel = make_synthetic_pinned_release(tmp.path);
    const std::string jobs_root = tmp.path + "/jobs";
    ::mkdir(jobs_root.c_str(), 0711);
    const std::string state_root = tmp.path + "/state";
    const StateConfig scfg = make_state_config(state_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);
    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    const WorkspaceConfig wcfg = make_ws_config(jobs_root);
    const std::vector<std::string> langs = {"c", "cpp", "python", "javascript", "java"};

    for (size_t li = 0; li < langs.size(); ++li) {
        const std::string& lang = langs[li];
        const std::string jid = "job-11111111-2222-4333-8444-55555555550" + std::to_string(li);
        EXPECT_TRUE(store.publish_active_job_marker(jid).ok);
        JobWorkspaceRecord ws;
        EXPECT_TRUE(create_job_workspace_tracked(wcfg, store, jid, lang, "code", ws).ok);

        const auto spec = language_spec_for_profile(ResourceProfileKind::AzureSmall, lang);
        EXPECT_TRUE(spec.has_value());
        const std::string cg_path = "/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service/oj-jobs/" + jid + "-e-0";

        if (spec->requires_compile) {
            PhaseResourceLimits clim;
            std::string ec, em;
            EXPECT_TRUE(resolve_compile_limits("azure-small", lang, clim, ec, em));
            const NsjailArgsResult cargs = build_nsjail_args(rel, wcfg, ws, cg_path, *spec, clim, RunPhaseKind::Compile, true);
            EXPECT_TRUE(cargs.ok);
            EXPECT_TRUE(contains_flag(cargs.argv, "--really_quiet"));
            EXPECT_TRUE(contains_flag(cargs.argv, "--disable_proc"));
            EXPECT_TRUE(contains_flag(cargs.argv, "--iface_no_lo"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--user", "65534:65534:1"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--group", "65534:65534:1"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--chroot", rel.canonical_path + "/rootfs/" + lang));
            EXPECT_TRUE(contains_pair(cargs.argv, "--cgroupv2_mount", cg_path));
            EXPECT_TRUE(!contains_flag(cargs.argv, "--cgroup_mem_parent"));
            EXPECT_TRUE(!contains_flag(cargs.argv, "--cgroup_pids_parent"));
            EXPECT_TRUE(!contains_flag(cargs.argv, "--cgroup_cpu_parent"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--cgroup_mem_max", "301989888"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--cgroup_mem_swap_max", "0"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--cgroup_pids_max", "32"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--rlimit_nofile", "256"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--seccomp_string", rel.seccomp_policies.at("compile")));
            EXPECT_TRUE(!contains_flag(cargs.argv, "--seccomp_policy"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--bindmount", jobs_root + "/" + jid + "/build:/sandbox/build"));
            EXPECT_TRUE(contains_pair(cargs.argv, "--broker_sync_fds", "4:5"));
        }

        PhaseResourceLimits elim;
        std::string ec, em;
        EXPECT_TRUE(resolve_effective_execution_limits("azure-small", lang, {}, elim, ec, em));
        const NsjailArgsResult eargs = build_nsjail_args(rel, wcfg, ws, cg_path, *spec, elim, RunPhaseKind::Execute, true);
        EXPECT_TRUE(eargs.ok);
        EXPECT_TRUE(contains_flag(eargs.argv, "--iface_no_lo"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--chroot", rel.canonical_path + "/rootfs/" + lang));
        EXPECT_TRUE(contains_pair(eargs.argv, "--cgroupv2_mount", cg_path));
        EXPECT_TRUE(contains_pair(eargs.argv, "--seccomp_string", rel.seccomp_policies.at(lang)));
        EXPECT_TRUE(!contains_flag(eargs.argv, "--seccomp_policy"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--env", "PATH=/opt/toolchain/bin:/usr/bin:/bin"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--env", "TMPDIR=/sandbox/tmp"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--env", "HOME=/sandbox/tmp"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--bindmount", "/dev/null:/dev/null"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--bindmount", "/dev/zero:/dev/zero"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--bindmount_ro", "/dev/urandom:/dev/urandom"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--bindmount_ro", jobs_root + "/" + jid + "/src:/sandbox/src"));
        EXPECT_TRUE(contains_pair(eargs.argv, "--tmpfsmount", "/sandbox/tmp"));
        if (lang == "java") {
            EXPECT_TRUE(contains_pair(eargs.argv, "--env", "LD_LIBRARY_PATH=/opt/toolchain/lib"));
        }
        if (spec->execute_build_mode == "ro") {
            EXPECT_TRUE(contains_pair(eargs.argv, "--bindmount_ro", jobs_root + "/" + jid + "/build:/sandbox/build"));
        }
        EXPECT_TRUE(!contains_pair(eargs.argv, "--bindmount", jobs_root + "/" + jid + "/build:/sandbox/build"));  // no rw buildmount during execution!

        // Ensure meta/ is NEVER mounted into sandbox
        for (const auto& tok : eargs.argv) {
            EXPECT_TRUE(tok.find("/meta") == std::string::npos);
        }

        EXPECT_TRUE(cleanup_job_workspace_record(wcfg, ws, CleanupPreconditions{true, true}).ok);
        EXPECT_TRUE(store.remove_active_job_marker(jid).ok);
    }

    // Invalid phase cgroup path rejected
    JobWorkspaceRecord bad_ws;
    const auto cpp_spec = language_spec_for_profile(ResourceProfileKind::AzureSmall, "cpp");
    PhaseResourceLimits clim;
    std::string ec, em;
    EXPECT_TRUE(resolve_compile_limits("azure-small", "cpp", clim, ec, em));
    EXPECT_TRUE(!build_nsjail_args(rel, wcfg, bad_ws, "/sys/fs/cgroup/foo", *cpp_spec, clim, RunPhaseKind::Compile).ok);
    EXPECT_TRUE(store.publish_clean_shutdown().ok);
    return true;
}

static bool test_compile_verify_execute_and_cleanup_flow() {
    TempDir tmp("oj_sbx_flow");
    const PinnedRelease rel = make_synthetic_pinned_release(tmp.path);
    const std::string jobs_root = tmp.path + "/jobs";
    ::mkdir(jobs_root.c_str(), 0711);
    const std::string state_root = tmp.path + "/state";
    const StateConfig scfg = make_state_config(state_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);
    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    LifecycleMachine lm;
    BrokerAdmissionCoordinator coord(lm, store);

    MockCgTree cg;
    cg.seed();
    CgroupManager mgr(DelegatedCgroupConfig{}, cg.ops());
    EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);

    const WorkspaceConfig wcfg = make_ws_config(jobs_root);
    bool create_compiled_binary = true;
    bool inject_leaf_oom_on_exec = false;
    bool skip_sync_callbacks = false;

    ProcessLauncherFn mock_launcher = [&](const ProcessConfig& cfg) -> ProcessResult {
        ProcessResult r;
        r.started = true;
        r.exited = true;
        r.terminated_and_reaped = true;
        r.exit_code = 0;
        r.duration_ms = 12;

        const std::string phase_path = mgr.active_phase_path();
        const auto lim = mgr.active_phase_limits();
        if (lim.has_value()) {
            cg.simulate_leaf(phase_path, 51500, *lim);
        }

        if (!skip_sync_callbacks) {
            std::string ec, em;
            if (!cfg.sync_callbacks.on_pre_exec(51500, ec, em)) {
                r.sync_handshake_failed = true;
                r.error_code = ec;
                r.error_message = em;
                return r;
            }
            r.execution_authorized = true;
        }

        const bool is_compile = contains_pair(cfg.argv, "--cgroup_pids_max", "32");
        if (is_compile && create_compiled_binary) {
            const std::string bin = jobs_root + "/" + lm.active_job()->job_id + "/build/main";
            const int fd = ::open(bin.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0755);
            if (fd >= 0) {
                const char elf[] = {'\x7f', 'E', 'L', 'F'};
                const ssize_t wr = ::write(fd, elf, 4);
                (void)wr;
                ::close(fd);
            }
        } else if (!is_compile) {
            if (inject_leaf_oom_on_exec) {
                const std::string leaf = *mgr.active_leaf_path();
                cg.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
                cg.dirs[leaf].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
                cg.dirs[phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
                r.exit_code.reset();
                r.signal_num = 9;
                r.signal_name = "SIGKILL";
            } else {
                r.stdout_bytes = "42\n";
            }
        }

        if (!skip_sync_callbacks && cfg.sync_callbacks.on_post_exit_before_rmdir) {
            cg.dirs[phase_path + "/NSJAIL.51500"].files["cgroup.procs"] = "";
            std::string ec, em;
            if (!cfg.sync_callbacks.on_post_exit_before_rmdir(ec, em)) {
                r.sync_handshake_failed = true;
                r.error_code = ec;
                r.error_message = em;
            }
        }
        return r;
    };

    SandboxRunner runner(rel, wcfg, coord, mgr, SandboxOptions{}, mock_launcher);

    // 1. Happy path: C++ admit -> compile -> artifact verify -> execute #0 -> execute #1 (OOM) -> cleanup
    JobWorkspaceRecord ws;
    bool req_comp = false;
    const auto adm = runner.admit_job("cpp", {}, "int main(){}", ws, req_comp);
    EXPECT_TRUE(adm.ok);
    EXPECT_TRUE(req_comp);
    EXPECT_TRUE(store.has_active_job_marker(adm.job_id));

    // Reject execute BEFORE compile
    const auto premature_exec = runner.run_phase(adm.job_id, ws, RunPhaseKind::Execute, 0u, "", 1024);
    EXPECT_TRUE(!premature_exec.ok);

    const auto comp = runner.run_phase(adm.job_id, ws, RunPhaseKind::Compile, std::nullopt, "", 65536);
    EXPECT_TRUE(comp.ok);
    EXPECT_EQ(comp.status, "Success");
    EXPECT_TRUE(!mgr.has_active_phase());

    const auto ex0 = runner.run_phase(adm.job_id, ws, RunPhaseKind::Execute, 0u, "10", 65536);
    EXPECT_TRUE(ex0.ok);
    EXPECT_EQ(ex0.status, "Success");
    EXPECT_EQ(ex0.stdout_bytes, "42\n");
    EXPECT_EQ(ex0.memory_peak_bytes.value_or(0), 65536ULL);

    inject_leaf_oom_on_exec = true;
    const auto ex1 = runner.run_phase(adm.job_id, ws, RunPhaseKind::Execute, 1u, "10", 65536);
    EXPECT_TRUE(ex1.ok);
    EXPECT_EQ(ex1.status, "MemoryLimitExceeded");
    EXPECT_TRUE(!ex1.fatal_infrastructure_failure);

    const auto cl1 = runner.cleanup_job(adm.job_id, false, ws);
    EXPECT_TRUE(cl1.ok);
    EXPECT_TRUE(cl1.marker_removed);
    EXPECT_TRUE(!store.has_active_job_marker(adm.job_id));

    // 2. Artifact verification failure latches fatal infra & preserves active marker!
    inject_leaf_oom_on_exec = false;
    create_compiled_binary = false;
    JobWorkspaceRecord ws2;
    const auto adm2 = runner.admit_job("cpp", {}, "int main(){}", ws2, req_comp);
    EXPECT_TRUE(adm2.ok);
    const auto comp_bad_art = runner.run_phase(adm2.job_id, ws2, RunPhaseKind::Compile, std::nullopt, "", 65536);
    EXPECT_TRUE(!comp_bad_art.ok);
    EXPECT_TRUE(comp_bad_art.fatal_infrastructure_failure);
    EXPECT_EQ(comp_bad_art.status, "InternalError");
    EXPECT_TRUE(lm.is_fatal_infrastructure_failure());
    EXPECT_TRUE(store.has_active_job_marker(adm2.job_id));
    EXPECT_TRUE(store.cleanup_failure_exists());

    const auto cl2 = runner.cleanup_job(adm2.job_id, false, ws2);
    EXPECT_TRUE(!cl2.ok);
    EXPECT_TRUE(!cl2.marker_removed);  // active marker MUST remain when infra failure is latched!
    EXPECT_TRUE(store.has_active_job_marker(adm2.job_id));
    return true;
}

static bool test_sync_handshake_required_fail_closed() {
    TempDir tmp("oj_sbx_nosync");
    const PinnedRelease rel = make_synthetic_pinned_release(tmp.path);
    const std::string jobs_root = tmp.path + "/jobs";
    ::mkdir(jobs_root.c_str(), 0711);
    const std::string state_root = tmp.path + "/state";
    const StateConfig scfg = make_state_config(state_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);
    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    LifecycleMachine lm;
    BrokerAdmissionCoordinator coord(lm, store);
    MockCgTree cg;
    cg.seed();
    CgroupManager mgr(DelegatedCgroupConfig{}, cg.ops());
    EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);

    // Launcher that fails to invoke sync callbacks -> must fail closed!
    ProcessLauncherFn racy_launcher = [&](const ProcessConfig&) -> ProcessResult {
        ProcessResult r;
        r.started = true;
        r.exited = true;
        r.terminated_and_reaped = true;
        r.exit_code = 0;
        return r;
    };

    SandboxRunner runner(rel, make_ws_config(jobs_root), coord, mgr, SandboxOptions{}, racy_launcher);
    JobWorkspaceRecord ws;
    bool req_comp = false;
    const auto adm = runner.admit_job("python", {}, "print(1)", ws, req_comp);
    EXPECT_TRUE(adm.ok);
    EXPECT_TRUE(!req_comp);

    const auto ex = runner.run_phase(adm.job_id, ws, RunPhaseKind::Execute, 0u, "", 65536);
    EXPECT_TRUE(!ex.ok);
    EXPECT_TRUE(ex.fatal_infrastructure_failure);
    EXPECT_EQ(ex.error_code, "ERR_SANDBOX_SYNC_FAILED");
    EXPECT_TRUE(store.has_active_job_marker(adm.job_id));
    return true;
}

static bool test_failed_reap_preserves_dirty_state_and_marker() {
    TempDir tmp("oj_sbx_reapfail");
    const PinnedRelease rel = make_synthetic_pinned_release(tmp.path);
    const std::string jobs_root = tmp.path + "/jobs";
    ::mkdir(jobs_root.c_str(), 0711);
    const std::string state_root = tmp.path + "/state";
    const StateConfig scfg = make_state_config(state_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);
    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    LifecycleMachine lm;
    BrokerAdmissionCoordinator coord(lm, store);
    MockCgTree cg;
    cg.seed();
    CgroupManager mgr(DelegatedCgroupConfig{}, cg.ops());
    EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);

    ProcessLauncherFn unreaped_launcher = [&](const ProcessConfig&) -> ProcessResult {
        ProcessResult r;
        r.started = true;
        r.exited = false;
        r.terminated_and_reaped = false;
        r.supervision_infrastructure_failure = true;
        r.error_code = "ERR_REAP_TIMEOUT";
        r.error_message = "Timed out reaping supervised child";
        return r;
    };

    const WorkspaceConfig wcfg = make_ws_config(jobs_root);
    SandboxRunner runner(rel, wcfg, coord, mgr, SandboxOptions{}, unreaped_launcher);
    JobWorkspaceRecord ws;
    bool req_comp = false;
    const auto adm = runner.admit_job("python", {}, "print(1)", ws, req_comp);
    EXPECT_TRUE(adm.ok);

    const auto ex = runner.run_phase(adm.job_id, ws, RunPhaseKind::Execute, 0u, "", 65536);
    EXPECT_TRUE(!ex.ok);
    EXPECT_TRUE(ex.fatal_infrastructure_failure);
    EXPECT_EQ(ex.error_code, "ERR_REAP_TIMEOUT");

    // Rejected admission while existing job has unconfirmed supervision MUST NOT overwrite its supervision evidence!
    JobWorkspaceRecord ws_busy;
    bool req_comp_busy = false;
    const auto busy_adm = runner.admit_job("python", {}, "print(2)", ws_busy, req_comp_busy);
    EXPECT_TRUE(!busy_adm.ok);

    // cleanup_job MUST NOT fabricate ProcessSupervisionResult{true,...}; active marker & dirty state must remain!
    const auto cl = runner.cleanup_job(adm.job_id, false, ws);
    EXPECT_TRUE(!cl.ok);
    EXPECT_TRUE(!cl.marker_removed);
    EXPECT_TRUE(store.has_active_job_marker(adm.job_id));
    EXPECT_TRUE(store.cleanup_failure_exists());
    return true;
}

static bool test_cgroup_kill_failure_forces_internal_error() {
    TempDir tmp("oj_sbx_cgkill");
    const PinnedRelease rel = make_synthetic_pinned_release(tmp.path);
    const std::string jobs_root = tmp.path + "/jobs";
    ::mkdir(jobs_root.c_str(), 0711);
    const std::string state_root = tmp.path + "/state";
    const StateConfig scfg = make_state_config(state_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);
    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    LifecycleMachine lm;
    BrokerAdmissionCoordinator coord(lm, store);
    MockCgTree cg;
    cg.seed();
    CgroupManager mgr(DelegatedCgroupConfig{}, cg.ops());
    EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);

    ProcessLauncherFn kill_fail_launcher = [&](const ProcessConfig& cfg) -> ProcessResult {
        ProcessResult r;
        r.started = true;
        r.exited = true;
        r.terminated_and_reaped = true;
        r.timed_out = true;
        r.execution_authorized = true;
        const std::string phase_path = mgr.active_phase_path();
        const auto lim = mgr.active_phase_limits();
        if (lim.has_value()) {
            cg.simulate_leaf(phase_path, 51501, *lim);
        }
        std::string ec, em;
        (void)cfg.sync_callbacks.on_pre_exec(51501, ec, em);
        // Simulate cgroup.kill failure reported by kill_cgroup_cb
        r.cgroup_kill_failed = true;
        r.supervision_infrastructure_failure = true;
        r.error_code = "CGROUP_KILL_FAILED";
        r.error_message = "Simulated cgroup.kill write failure";
        return r;
    };

    const WorkspaceConfig wcfg = make_ws_config(jobs_root);
    SandboxRunner runner(rel, wcfg, coord, mgr, SandboxOptions{}, kill_fail_launcher);
    JobWorkspaceRecord ws;
    bool req_comp = false;
    const auto adm = runner.admit_job("python", {}, "print(1)", ws, req_comp);
    EXPECT_TRUE(adm.ok);

    const auto ex = runner.run_phase(adm.job_id, ws, RunPhaseKind::Execute, 0u, "", 65536);
    EXPECT_TRUE(!ex.ok);
    EXPECT_TRUE(ex.fatal_infrastructure_failure);
    EXPECT_EQ(ex.status, "InternalError");
    EXPECT_EQ(ex.error_code, "CGROUP_KILL_FAILED");
    EXPECT_TRUE(store.has_active_job_marker(adm.job_id));
    return true;
}

static bool test_diagnostic_nsjail_logging_capture() {
    TempDir tmp("oj_sbx_diaglog");
    const PinnedRelease rel = make_synthetic_pinned_release(tmp.path);
    const std::string jobs_root = tmp.path + "/jobs";
    ::mkdir(jobs_root.c_str(), 0711);
    const std::string state_root = tmp.path + "/state";
    const StateConfig scfg = make_state_config(state_root);
    EXPECT_TRUE(initialize_state_root(scfg).ok);
    BrokerStateStore store(scfg);
    EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

    LifecycleMachine lm;
    BrokerAdmissionCoordinator coord(lm, store);
    MockCgTree cg;
    cg.seed();
    CgroupManager mgr(DelegatedCgroupConfig{}, cg.ops());
    EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);

    bool saw_quiet = false;
    bool saw_really_quiet = false;
    bool saw_log = false;
    bool saw_meta_mount = false;
    ProcessLauncherFn diag_launcher = [&](const ProcessConfig& cfg) -> ProcessResult {
        saw_quiet = contains_flag(cfg.argv, "--quiet");
        saw_really_quiet = contains_flag(cfg.argv, "--really_quiet");
        saw_log = contains_flag(cfg.argv, "--log");
        for (const auto& a : cfg.argv) {
            if (a.find("/meta:") != std::string::npos) {
                saw_meta_mount = true;
            }
        }
        for (size_t i = 0; i + 1 < cfg.argv.size(); ++i) {
            if (cfg.argv[i] == "--log") {
                const int lfd = ::open(cfg.argv[i + 1].c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
                if (lfd >= 0) {
                    static constexpr char kMsg[] = "[E][2026-12-24T00:00:00+0000] mount(): mock mount failure\n";
                    const ssize_t wr = ::write(lfd, kMsg, sizeof(kMsg) - 1);
                    (void)wr;
                    ::close(lfd);
                }
                break;
            }
        }
        ProcessResult r;
        r.started = true;
        r.terminated_and_reaped = true;
        r.exited = true;
        r.exit_code = 1;
        r.sync_handshake_failed = true;
        r.supervision_infrastructure_failure = true;
        r.error_code = "ERR_SYNC_UNEXPECTED_EOF";
        r.error_message = "Broker sync pipe reached EOF before pre-exec handshake (supervisor exit_code=1)";
        return r;
    };

    const WorkspaceConfig wcfg = make_ws_config(jobs_root);
    SandboxOptions sbx_opts;
    sbx_opts.diagnostic_nsjail_logging = true;
    SandboxRunner runner(rel, wcfg, coord, mgr, sbx_opts, diag_launcher);
    JobWorkspaceRecord ws;
    bool req_comp = false;
    const auto adm = runner.admit_job("c", {}, "int main(){return 0;}", ws, req_comp);
    EXPECT_TRUE(adm.ok);

    // Production build_nsjail_args default remains --really_quiet without --log
    const auto prof = parse_resource_profile("azure-small");
    EXPECT_TRUE(prof.has_value());
    const auto spec = language_spec_for_profile(*prof, "c");
    EXPECT_TRUE(spec.has_value());
    PhaseResourceLimits clim;
    std::string lec, lem;
    EXPECT_TRUE(resolve_compile_limits("azure-small", "c", clim, lec, lem));
    const NsjailArgsResult prod_args = build_nsjail_args(
        rel, wcfg, ws, "/sys/fs/cgroup/oj-jobs/p1", *spec, clim, RunPhaseKind::Compile, true, false);
    EXPECT_TRUE(prod_args.ok);
    EXPECT_TRUE(contains_flag(prod_args.argv, "--really_quiet"));
    EXPECT_TRUE(!contains_flag(prod_args.argv, "--log"));

    const auto ex = runner.run_phase(adm.job_id, ws, RunPhaseKind::Compile, std::nullopt, "", 65536);
    EXPECT_TRUE(saw_quiet);
    EXPECT_TRUE(!saw_really_quiet);
    EXPECT_TRUE(saw_log);
    EXPECT_TRUE(!saw_meta_mount);
    EXPECT_TRUE(!ex.ok);
    EXPECT_TRUE(ex.fatal_infrastructure_failure);
    EXPECT_TRUE(ex.stdout_bytes.empty());
    EXPECT_TRUE(ex.stderr_bytes.empty());
    EXPECT_TRUE(ex.error_message.find("nsjail_log: [E][2026-12-24T00:00:00+0000] mount(): mock mount failure") != std::string::npos);
    return true;
}

int main() {
    std::cout << "Running Phase 11.1.7C.3 Sandbox Integration Tests..." << std::endl;
    if (!test_nsjail_args_all_five_languages()) return 1;
    if (!test_compile_verify_execute_and_cleanup_flow()) return 1;
    if (!test_sync_handshake_required_fail_closed()) return 1;
    if (!test_failed_reap_preserves_dirty_state_and_marker()) return 1;
    if (!test_cgroup_kill_failure_forces_internal_error()) return 1;
    if (!test_diagnostic_nsjail_logging_capture()) return 1;
    std::cout << "All Phase 11.1.7C.3 Sandbox Integration Tests PASSED." << std::endl;
    return 0;
}
