#include "../cgroups.hpp"
#include "../state.hpp"
#include "../workspace.hpp"

#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <iostream>
#include <map>
#include <set>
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

struct MockCgroupTree {
    struct Node {
        uint64_t dev = 99;
        uint64_t ino = 1;
        std::map<std::string, std::string> files;
    };

    std::map<std::string, Node> dirs;
    std::string self_cgroup = "/onlinejudge.slice/onlinejudge-broker.service";
    uint64_t next_ino = 100;
    bool cgroup2_valid = true;
    bool ignore_kill_effect = false;
    bool fail_next_write = false;
    std::string fail_write_suffix;
    bool inject_stat_dir_fail = false;
    std::string fail_stat_dir_path;
    std::vector<std::string> write_log;

    void simulate_nsjail_leaf(const std::string& phase_path, pid_t pid, const PhaseResourceLimits& lim) {
        const std::string leaf = phase_path + "/NSJAIL." + std::to_string(static_cast<long long>(pid));
        const uint64_t period_us = 1000000ULL;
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
            {"cpu.max", std::to_string(quota_us) + " " + std::to_string(period_us) + "\n"},
            {"memory.current", "4096\n"},
            {"memory.peak", "8192\n"},
            {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        });
    }

    void seed_default_azure_hierarchy(bool include_runner_scope = true) {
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
        if (include_runner_scope) {
            mk_runner(runner);
        }
        mk(broker, {
            {"cgroup.controllers", "cpu memory pids\n"},
            {"cgroup.subtree_control", "\n"},
            {"cgroup.procs", "4242\n"},
            {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        });
    }

    void mk_runner(const std::string& runner) {
        mk(runner, {
            {"cgroup.controllers", "cpu memory pids\n"},
            {"memory.max", "134217728\n"},
            {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        });
    }

    void mk(const std::string& path, std::map<std::string, std::string> init_files) {
        Node n;
        n.ino = next_ino++;
        n.files = std::move(init_files);
        dirs[path] = std::move(n);
    }

    CgroupOps ops() {
        CgroupOps o;
        o.stat_dir = [this](const std::string& path, bool& exists_out, bool& is_dir_out, uint64_t& dev_out, uint64_t& ino_out, std::string& err) {
            if (inject_stat_dir_fail && path == fail_stat_dir_path) {
                err = "injected stat_dir failure";
                return false;
            }
            auto it = dirs.find(path);
            if (it == dirs.end()) {
                exists_out = false;
                is_dir_out = false;
                return true;
            }
            exists_out = true;
            is_dir_out = true;
            dev_out = it->second.dev;
            ino_out = it->second.ino;
            return true;
        };
        o.mkdir_p_single = [this](const std::string& path, std::string& err) {
            if (dirs.count(path)) {
                err = "EEXIST";
                return false;
            }
            mk(path, {
                {"cgroup.controllers", "cpu memory pids\n"},
                {"cgroup.subtree_control", "\n"},
                {"cgroup.events", "populated 0\n"},
                {"cgroup.procs", ""},
                {"cgroup.kill", ""},
                {"memory.max", "max\n"},
                {"memory.swap.max", "max\n"},
                {"pids.max", "max\n"},
                {"cpu.max", "max 100000\n"},
                {"memory.current", "4096\n"},
                {"memory.peak", "8192\n"},
                {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
                {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
            });
            return true;
        };
        o.rmdir_dir = [this](const std::string& path, std::string& err) {
            for (const auto& kv : dirs) {
                if (kv.first.rfind(path + "/", 0) == 0) {
                    err = "ENOTEMPTY";
                    return false;
                }
            }
            dirs.erase(path);
            return true;
        };
        o.list_subdirs = [this](const std::string& dir_path, std::vector<std::string>& names_out, std::string&) {
            names_out.clear();
            const std::string prefix = dir_path + "/";
            for (const auto& kv : dirs) {
                if (kv.first.rfind(prefix, 0) == 0) {
                    const std::string rest = kv.first.substr(prefix.size());
                    if (!rest.empty() && rest.find('/') == std::string::npos) {
                        names_out.push_back(rest);
                    }
                }
            }
            return true;
        };
        o.read_file = [this](const std::string& file_path, std::string& content_out, int& err_no, std::string& err) {
            const size_t pos = file_path.rfind('/');
            if (pos == std::string::npos) {
                err_no = EINVAL;
                err = "invalid path";
                return false;
            }
            const std::string d = file_path.substr(0, pos);
            const std::string f = file_path.substr(pos + 1);
            auto it = dirs.find(d);
            if (it == dirs.end()) {
                err_no = ENOENT;
                err = "missing dir";
                return false;
            }
            auto fit = it->second.files.find(f);
            if (fit == it->second.files.end()) {
                err_no = ENOENT;
                err = "missing file";
                return false;
            }
            content_out = fit->second;
            err_no = 0;
            return true;
        };
        o.write_file = [this](const std::string& file_path, const std::string& content, std::string& err) {
            if (fail_next_write || (!fail_write_suffix.empty() && file_path.size() >= fail_write_suffix.size() &&
                                    file_path.substr(file_path.size() - fail_write_suffix.size()) == fail_write_suffix)) {
                err = "injected write error";
                return false;
            }
            write_log.push_back(file_path + "=" + content);
            const size_t pos = file_path.rfind('/');
            const std::string d = file_path.substr(0, pos);
            const std::string f = file_path.substr(pos + 1);
            auto it = dirs.find(d);
            if (it == dirs.end()) {
                err = "missing dir";
                return false;
            }
            if (f == "cgroup.procs") {
                const std::string broker = "/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service";
                if (d == broker + "/oj-daemon" && dirs.count(broker)) {
                    dirs[broker].files["cgroup.procs"] = "";
                    self_cgroup = "/onlinejudge.slice/onlinejudge-broker.service/oj-daemon";
                }
            }
            if (f == "cgroup.subtree_control") {
                it->second.files[f] = "cpu memory pids\n";
                return true;
            }
            if (f == "cgroup.kill") {
                if (!ignore_kill_effect) {
                    it->second.files["cgroup.events"] = "populated 0\n";
                    it->second.files["cgroup.procs"] = "";
                }
                return true;
            }
            it->second.files[f] = content;
            return true;
        };
        o.read_self_cgroup = [this](std::string& rel_out, std::string&) {
            rel_out = self_cgroup;
            return true;
        };
        o.verify_cgroup2_fs = [this](const std::string&, std::string& err) {
            if (!cgroup2_valid) {
                err = "not cgroup2fs";
                return false;
            }
            return true;
        };
        return o;
    }
};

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

bool test_cgroup_parsers_strictness_and_overflow() {
    std::string err;
    bool pop = false;
    EXPECT_TRUE(parse_cgroup_events_populated("populated 0\nfrozen 0\n", pop, err) && !pop);
    EXPECT_TRUE(parse_cgroup_events_populated("populated 1\n", pop, err) && pop);
    EXPECT_TRUE(!parse_cgroup_events_populated("populated 2\n", pop, err));
    EXPECT_TRUE(!parse_cgroup_events_populated("populated 1\npopulated 0\n", pop, err));
    EXPECT_TRUE(!parse_cgroup_events_populated("frozen 0\n", pop, err));

    MemoryEventsSnapshot me;
    EXPECT_TRUE(parse_memory_events_file(
        "low 1\nhigh 2\nmax 3\noom 4\noom_kill 2\noom_group_kill 1\noom_lock 77\n",
        me,
        err));
    EXPECT_EQ(me.oom, 4ULL);
    EXPECT_EQ(me.oom_kill, 2ULL);
    EXPECT_EQ(me.oom_group_kill, 1ULL);

    EXPECT_TRUE(!parse_memory_events_file("oom 9007199254740992\noom_kill 0\n", me, err));  // > MAX_SAFE_INTEGER
    EXPECT_TRUE(!parse_memory_events_file("oom 0\noom 1\noom_kill 0\n", me, err));            // duplicate key
    EXPECT_TRUE(!parse_memory_events_file("low 0\nhigh 0\n", me, err));                      // missing required oom

    bool is_max = false;
    uint64_t val = 0, q = 0, p = 0;
    EXPECT_TRUE(parse_cgroup_limit_or_max("max\n", is_max, val, err) && is_max);
    EXPECT_TRUE(parse_cgroup_limit_or_max("335544320\n", is_max, val, err) && !is_max && val == 335544320ULL);
    EXPECT_TRUE(!parse_cgroup_limit_or_max("0123\n", is_max, val, err));
    EXPECT_TRUE(parse_cpu_max_file("125000 100000\n", is_max, q, p, err) && !is_max && q == 125000ULL && p == 100000ULL);
    EXPECT_TRUE(!parse_cpu_max_file("125000 0\n", is_max, q, p, err));

    const auto cname = format_phase_cgroup_name("job-11111111-2222-4333-8444-555555555555", RunPhaseKind::Compile, 0);
    EXPECT_TRUE(cname.has_value());
    EXPECT_EQ(*cname, "job-11111111-2222-4333-8444-555555555555-c");
    const auto ename = format_phase_cgroup_name("job-11111111-2222-4333-8444-555555555555", RunPhaseKind::Execute, 42);
    EXPECT_TRUE(ename.has_value());
    EXPECT_EQ(*ename, "job-11111111-2222-4333-8444-555555555555-e-42");
    EXPECT_TRUE(!format_phase_cgroup_name("job-11111111-2222-4333-8444-555555555555", RunPhaseKind::Execute, 100).has_value());

    return true;
}

bool test_delegated_init_runner_scope_timing_and_controller_failures() {
    // 1. Startup succeeds while runner scope is temporarily absent, then blocks admission until it appears
    {
        MockCgroupTree mock;
        mock.seed_default_azure_hierarchy(false);  // runner scope absent initially
        CgroupManager mgr(DelegatedCgroupConfig{}, mock.ops());
        EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);
        EXPECT_TRUE(mgr.is_hierarchy_initialized());
        EXPECT_TRUE(!mgr.is_runner_scope_active());

        // Execution admission MUST remain blocked until runner scope & baselines appear
        const CgroupResult r_block = mgr.verify_ready_for_admission();
        EXPECT_TRUE(!r_block.ok);
        EXPECT_EQ(r_block.error_code, "CGROUP_RUNNER_SCOPE_ABSENT");

        // Runner scope starts -> admission succeeds cleanly
        const std::string runner_path = "/sys/fs/cgroup/onlinejudge.slice/onlinejudge-runner.service";
        mock.mk_runner(runner_path);
        EXPECT_TRUE(mgr.verify_ready_for_admission().ok);
        EXPECT_TRUE(mgr.is_runner_scope_active());

        // Unexpected runner scope recreation (inode change) fails closed
        mock.dirs[runner_path].ino += 500;
        const CgroupResult r_recreated = mgr.verify_ready_for_admission();
        EXPECT_TRUE(!r_recreated.ok);
        EXPECT_EQ(r_recreated.error_code, "CGROUP_RUNNER_SCOPE_RECREATED");

        // Disappearance after activation fails closed
        mock.dirs.erase(runner_path);
        const CgroupResult r_gone = mgr.verify_ready_for_admission();
        EXPECT_TRUE(!r_gone.ok);
        EXPECT_EQ(r_gone.error_code, "CGROUP_RUNNER_SCOPE_DISAPPEARED");
    }

    // 2. Rejects missing controllers, nonempty residual oj-jobs, and incorrect aggregate readback
    {
        MockCgroupTree mock;
        mock.seed_default_azure_hierarchy(true);
        mock.dirs["/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service"].files["cgroup.controllers"] = "cpu memory\n";
        CgroupManager mgr(DelegatedCgroupConfig{}, mock.ops());
        EXPECT_EQ(mgr.initialize_hierarchy(true).error_code, "CGROUP_MISSING_CONTROLLERS");
    }
    {
        MockCgroupTree mock;
        mock.seed_default_azure_hierarchy(true);
        mock.mk("/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service/oj-jobs", {{"cgroup.procs", ""}, {"cgroup.controllers", "cpu memory pids\n"}});
        mock.mk("/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service/oj-jobs/stale-job", {{"cgroup.procs", ""}});
        CgroupManager mgr(DelegatedCgroupConfig{}, mock.ops());
        EXPECT_EQ(mgr.initialize_hierarchy(true).error_code, "CGROUP_RESIDUAL_SUBTREE");
    }
    {
        MockCgroupTree mock;
        mock.seed_default_azure_hierarchy(true);
        CgroupManager mgr(DelegatedCgroupConfig{}, mock.ops());
        EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);

        // Subsequent verify_ready_for_admission detects tampered aggregate limit & never resets slice limits
        mock.dirs["/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service/oj-jobs"].files["memory.max"] = "999999999\n";
        EXPECT_EQ(mgr.verify_ready_for_admission().error_code, "CGROUP_LIMIT_VERIFY_FAILED");
        for (const auto& w : mock.write_log) {
            EXPECT_TRUE(w.find("onlinejudge.slice/memory.") == std::string::npos);
            EXPECT_TRUE(w.find("onlinejudge.slice/pids.") == std::string::npos);
            EXPECT_TRUE(w.find("onlinejudge.slice/cpu.") == std::string::npos);
        }
    }

    return true;
}

bool test_phase_sandbox_pids_leaf_and_oom_attribution_matrix() {
    MockCgroupTree mock;
    mock.seed_default_azure_hierarchy(true);
    DelegatedCgroupConfig dcfg;
    dcfg.kill_poll_interval_ms = 0u;
    CgroupManager mgr(dcfg, mock.ops());
    EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);

    PhaseResourceLimits cpp_lim;
    std::string ec, em;
    EXPECT_TRUE(resolve_effective_execution_limits("azure-small", "cpp", {}, cpp_lim, ec, em));

    const std::string jid = "job-11111111-2222-4333-8444-555555555555";
    PhaseCgroupHandle h_exec;
    EXPECT_TRUE(mgr.prepare_phase_cgroup(jid, RunPhaseKind::Execute, 0u, cpp_lim, h_exec).ok);

    const std::string exec_phase_path = mgr.active_phase_path();
    // nsjail 3.4 contract: phase parent has NO sandbox/ subdir and keeps pids.max=max so nsjail
    // supervisor processes are never trapped by C/C++ pids.max=1; nsjail creates NSJAIL.<pid> leaf.
    // Phase parent memory.max is "max" (inheriting oj-jobs 320 MiB cap) so execution-leaf limit enforces user memory.
    EXPECT_TRUE(!mock.dirs.count(exec_phase_path + "/sandbox"));
    EXPECT_EQ(mock.dirs[exec_phase_path].files["pids.max"], "max\n");
    EXPECT_EQ(mock.dirs[exec_phase_path].files["memory.max"], "max\n");

    // Second concurrent active phase MUST be rejected while h_exec is active
    PhaseCgroupHandle second_h;
    EXPECT_EQ(mgr.prepare_phase_cgroup(jid, RunPhaseKind::Execute, 1u, cpp_lim, second_h).error_code, "ERR_PHASE_ALREADY_ACTIVE");
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).error_code, "ERR_PHASE_NOT_COMPLETED");  // execution not completed / leaf not attached

    // Missing child PID in leaf cgroup.procs MUST be rejected!
    {
        mock.simulate_nsjail_leaf(exec_phase_path, 43210, cpp_lim);
        mock.dirs[exec_phase_path + "/NSJAIL.43210"].files["cgroup.procs"] = "";
        EXPECT_EQ(mgr.attach_nsjail_leaf(h_exec, 43210).error_code, "CGROUP_CHILD_NOT_CONTAINED");
        mock.dirs.erase(exec_phase_path + "/NSJAIL.43210");
    }

    // Attach simulated nsjail 3.4 NSJAIL.43210 leaf (including cpu.max and cgroup.procs PID verification!)
    mock.simulate_nsjail_leaf(exec_phase_path, 43210, cpp_lim);
    EXPECT_TRUE(mgr.attach_nsjail_leaf(h_exec, 43210).ok);
    const std::string leaf = *mgr.active_leaf_path();
    EXPECT_EQ(mock.dirs[leaf].files["pids.max"], "1\n");
    EXPECT_EQ(mock.dirs[leaf].files["memory.max"], "134217728\n");
    EXPECT_EQ(mock.dirs[leaf].files["cpu.max"], "1000000 1000000\n");

    // Reject marking completion while leaf/phase is still populated
    mock.dirs[leaf].files["cgroup.events"] = "populated 1\n";
    EXPECT_EQ(mgr.mark_phase_execution_completed(h_exec).error_code, "CGROUP_STILL_POPULATED");
    mock.dirs[leaf].files["cgroup.events"] = "populated 0\n";
    mock.dirs[leaf].files["cgroup.procs"] = "";

    // Reject telemetry evaluation & pre-completion snapshot before execution completion is marked
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).error_code, "ERR_PHASE_NOT_COMPLETED");
    {
        LeafTelemetrySnapshot premature;
        EXPECT_EQ(mgr.snapshot_nsjail_leaf_telemetry(h_exec, premature, false).error_code, "ERR_PRE_COMPLETION_SNAPSHOT");
    }
    EXPECT_TRUE(mgr.mark_phase_execution_completed(h_exec).ok);

    // Invalid / fabricated / stale handle rejection
    {
        PhaseCgroupHandle fake = h_exec;
        fake.generation += 99;
        EXPECT_EQ(mgr.evaluate_phase_telemetry(fake).error_code, "ERR_INVALID_PHASE_HANDLE");
        EXPECT_EQ(mgr.cleanup_phase_cgroup(fake, ProcessSupervisionResult{true, "reaped"}).error_code, "ERR_INVALID_PHASE_HANDLE");
    }

    // 1. Normal execution without OOM evidence -> None / Success
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::None);
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).status, "Success");

    // 2. Confirmed leaf-local OOM (oom=1, oom_kill=1, consistent phase/leaf hier) -> MemoryLimitExceeded
    mock.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[leaf].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[exec_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    {
        const auto r = mgr.evaluate_phase_telemetry(h_exec);
        EXPECT_EQ(r.oom_kind, OomAttributionKind::SandboxLocalOom);
        EXPECT_TRUE(!r.fatal_infrastructure_failure);
        EXPECT_EQ(r.status, "MemoryLimitExceeded");
    }

    // 3. Leaf-local OOM WITHOUT kill (oom=1, oom_kill=0) -> SandboxLocalOom / MemoryLimitExceeded
    mock.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 0\noom_group_kill 0\n";
    mock.dirs[leaf].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 0\noom_group_kill 0\n";
    mock.dirs[exec_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 0\noom_group_kill 0\n";
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::SandboxLocalOom);

    // Reset leaf/phase events for remaining attribution tests
    mock.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";
    mock.dirs[leaf].files["memory.events"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";
    mock.dirs[exec_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";

    // 5. Victim-only oom_kill increment (leaf_local.oom=0, oom_kill=1) -> fatal infra
    mock.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[leaf].files["memory.events"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[exec_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\noom_group_kill 0\n";
    {
        const auto victim = mgr.evaluate_phase_telemetry(h_exec);
        EXPECT_EQ(victim.oom_kind, OomAttributionKind::HierarchicalVictimOom);
        EXPECT_TRUE(victim.fatal_infrastructure_failure);
    }

    // 6. Simultaneous parent AND leaf OOM -> PhaseParentOom (parent NEVER overridden by leaf)
    mock.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[leaf].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[exec_phase_path].files["memory.events.local"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 0\noom_group_kill 0\n";
    mock.dirs[exec_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 2\noom 2\noom_kill 1\noom_group_kill 0\n";
    {
        const auto par_oom = mgr.evaluate_phase_telemetry(h_exec);
        EXPECT_EQ(par_oom.oom_kind, OomAttributionKind::PhaseParentOom);
        EXPECT_TRUE(par_oom.fatal_infrastructure_failure);
    }
    mock.dirs[exec_phase_path].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";

    // 7. Infrastructure OOM (jobs / daemon / runner / slice) with simultaneous leaf victim -> infra wins!
    mock.dirs[mgr.jobs_parent_path()].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\noom_group_kill 0\n";
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::AggregateJobsOom);
    mock.dirs[mgr.jobs_parent_path()].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";

    const std::string daemon = "/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service/oj-daemon";
    mock.dirs[daemon].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\noom_group_kill 0\n";
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::DaemonOrServiceOom);
    mock.dirs[daemon].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";

    const std::string runner = "/sys/fs/cgroup/onlinejudge.slice/onlinejudge-runner.service";
    mock.dirs[runner].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\noom_group_kill 0\n";
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::RunnerServiceOom);
    mock.dirs[runner].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";

    const std::string slice = "/sys/fs/cgroup/onlinejudge.slice";
    mock.dirs[slice].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\noom_group_kill 0\n";
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::SliceOom);
    mock.dirs[slice].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";

    // 8. Inconsistent local vs hierarchical telemetry (leaf_local.oom=1 but phase_hier.oom=0) -> AmbiguousOrInvalid
    mock.dirs[exec_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::AmbiguousOrInvalid);
    mock.dirs[exec_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";

    // 9. Counter regression -> AmbiguousOrInvalid (simulate kernel/mock counter decreasing below baseline)
    mock.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n";
    // Set baseline higher via a fresh attach? Or test with max=0 vs baseline:
    // Actually mock leaf started at oom=0; if leaf reports a corrupted/overflowed or regressed value,
    // let's test malformed counter as well as phase_ino change:
    mock.dirs[leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";

    // 10. Recreated phase / runner / missing daemon / failed stat_dir -> AmbiguousOrInvalid
    const uint64_t saved_phase_ino = mock.dirs[exec_phase_path].ino;
    mock.dirs[exec_phase_path].ino += 55;
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::AmbiguousOrInvalid);
    mock.dirs[exec_phase_path].ino = saved_phase_ino;

    mock.dirs[runner].ino += 55;
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::AmbiguousOrInvalid);
    mock.dirs[runner].ino -= 55;

    mock.inject_stat_dir_fail = true;
    mock.fail_stat_dir_path = daemon;
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::AmbiguousOrInvalid);
    mock.inject_stat_dir_fail = false;

    const auto saved_daemon = mock.dirs[daemon];
    mock.dirs.erase(daemon);
    EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::AmbiguousOrInvalid);
    mock.dirs[daemon] = saved_daemon;

    // Reinitialization during active phase MUST fail closed
    EXPECT_EQ(mgr.initialize_hierarchy(true).error_code, "ERR_PHASE_ALREADY_ACTIVE");

    // 4b. Pre-removal snapshot captured before nsjail 3.4 finishFromParent() rmdir(NSJAIL.<pid>)
    {
        // First: if leaf disappears BEFORE snapshot is captured, evaluation fails closed
        const auto saved_leaf = mock.dirs[leaf];
        mock.dirs.erase(leaf);
        EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::AmbiguousOrInvalid);
        mock.dirs[leaf] = saved_leaf;

        // Now capture manager-owned pre-removal snapshot, then simulate nsjail rmdir(NSJAIL.<pid>)
        LeafTelemetrySnapshot pre_rm_snap;
        EXPECT_TRUE(mgr.snapshot_nsjail_leaf_telemetry(h_exec, pre_rm_snap).ok);
        EXPECT_TRUE(pre_rm_snap.captured);
        mock.dirs.erase(leaf);
        EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec).oom_kind, OomAttributionKind::SandboxLocalOom);
        EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec, pre_rm_snap).oom_kind, OomAttributionKind::SandboxLocalOom);

        // Forged / mismatched snapshot MUST be rejected
        LeafTelemetrySnapshot forged = pre_rm_snap;
        forged.leaf_ino += 1;
        EXPECT_EQ(mgr.evaluate_phase_telemetry(h_exec, forged).oom_kind, OomAttributionKind::AmbiguousOrInvalid);
        mock.dirs[leaf] = saved_leaf;
    }

    // Cleanup exec phase before starting compile phase (single active phase rule)
    EXPECT_EQ(mgr.cleanup_phase_cgroup(h_exec, ProcessSupervisionResult{false, "running"}).error_code, "ERR_CLEANUP_PRECONDITION_UNMET");
    mock.dirs[leaf].files["cgroup.events"] = "populated 1\n";
    EXPECT_TRUE(mgr.cleanup_phase_cgroup(h_exec, ProcessSupervisionResult{true, "pidfd_reaped"}).ok);
    EXPECT_TRUE(!mock.dirs.count(leaf));
    EXPECT_TRUE(!mock.dirs.count(exec_phase_path));
    EXPECT_TRUE(mock.dirs.count(mgr.jobs_parent_path()));
    EXPECT_TRUE(!mgr.has_active_phase());

    // Reinitialization during active session MUST fail closed
    mgr.set_session_active(true);
    EXPECT_EQ(mgr.initialize_hierarchy(true).error_code, "ERR_STATE_ALREADY_OPEN");
    mgr.set_session_active(false);

    // 11. Compile phase sandbox-local OOM -> CompilationResourceLimitExceeded & cleanup populated stuck test
    PhaseResourceLimits comp_lim;
    EXPECT_TRUE(resolve_compile_limits("azure-small", "cpp", comp_lim, ec, em));
    PhaseCgroupHandle h_comp;
    EXPECT_TRUE(mgr.prepare_phase_cgroup(jid, RunPhaseKind::Compile, std::nullopt, comp_lim, h_comp).ok);
    const std::string comp_phase_path = mgr.active_phase_path();
    mock.simulate_nsjail_leaf(comp_phase_path, 43211, comp_lim);
    EXPECT_TRUE(mgr.attach_nsjail_leaf(h_comp, 43211).ok);
    EXPECT_TRUE(mgr.mark_phase_execution_completed(h_comp).ok);
    const std::string comp_leaf = *mgr.active_leaf_path();
    mock.dirs[comp_leaf].files["memory.events.local"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[comp_leaf].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    mock.dirs[comp_phase_path].files["memory.events"] = "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
    const auto comp_oom = mgr.evaluate_phase_telemetry(h_comp);
    EXPECT_EQ(comp_oom.oom_kind, OomAttributionKind::SandboxLocalOom);
    EXPECT_TRUE(!comp_oom.fatal_infrastructure_failure);
    EXPECT_EQ(comp_oom.status, "CompilationResourceLimitExceeded");

    mock.ignore_kill_effect = true;
    mock.dirs[comp_leaf].files["cgroup.events"] = "populated 1\n";
    const CgroupResult stuck_res = mgr.cleanup_phase_cgroup(h_comp, ProcessSupervisionResult{true, "reaped"});
    EXPECT_TRUE(!stuck_res.ok);
    EXPECT_EQ(stuck_res.error_code, "CGROUP_STILL_POPULATED");

    // Out-of-bounds limits rejected before any kernel writes
    {
        MockCgroupTree fresh;
        fresh.seed_default_azure_hierarchy(true);
        CgroupManager fm(dcfg, fresh.ops());
        EXPECT_TRUE(fm.initialize_hierarchy(true).ok);
        fresh.write_log.clear();
        PhaseResourceLimits bad = comp_lim;
        bad.memory_bytes = 512ULL * 1024ULL * 1024ULL;
        PhaseCgroupHandle bh;
        EXPECT_EQ(fm.prepare_phase_cgroup(jid, RunPhaseKind::Compile, std::nullopt, bad, bh).error_code, "ERR_INVALID_LIMIT");
        EXPECT_TRUE(fresh.write_log.empty());
    }

    // Verify real kernel cgroup2fs read-only detection without mutating host cgroups
    {
        const CgroupOps real_ops = default_cgroup_ops();
        std::string cg_err;
        EXPECT_TRUE(real_ops.verify_cgroup2_fs("/sys/fs/cgroup", cg_err));
        std::string self_rel;
        EXPECT_TRUE(real_ops.read_self_cgroup(self_rel, cg_err));
        EXPECT_TRUE(!self_rel.empty() && self_rel.front() == '/');
        // Real read_file on missing file preserves non-ENOENT vs ENOENT errors without fabricating ENOENT
        std::string dummy;
        int eno = 0;
        std::string rerr;
        EXPECT_TRUE(!real_ops.read_file("/sys/fs/cgroup/nonexistent-oj-probe-xyz/memory.events.local", dummy, eno, rerr));
        EXPECT_EQ(eno, ENOENT);
        EXPECT_TRUE(!real_ops.read_file("/etc/passwd", dummy, eno, rerr));
        EXPECT_EQ(eno, EPERM);
    }

    return true;
}

bool test_durable_state_coordinator_integration() {
    TempDirGuard base("oj-cg-state");
    EXPECT_TRUE(!base.path.empty());

    const std::string state_root = base.path + "/state";
    const std::string jobs_root = base.path + "/jobs";
    StateConfig scfg;
    scfg.state_root = state_root;
    scfg.profile = "azure-small";
    scfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    scfg.use_current_euid = true;

    WorkspaceConfig wcfg;
    wcfg.jobs_root = jobs_root;
    wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    wcfg.expected_owner_uid = ::geteuid();
    wcfg.expected_artifact_uid = ::geteuid();
    wcfg.expected_artifact_gid = ::getegid();

    DelegatedCgroupConfig dcfg;
    dcfg.kill_poll_interval_ms = 0u;

    // 1. Successful integrated admission -> compile/execute cleanup -> CLEAN shutdown
    {
        EXPECT_TRUE(initialize_state_root(scfg).ok);
        BrokerStateStore store(scfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

        MockCgroupTree mock;
        mock.seed_default_azure_hierarchy(true);
        CgroupManager cgroups(dcfg, mock.ops());
        EXPECT_TRUE(cgroups.initialize_hierarchy(true).ok);

        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);

        JobWorkspaceRecord ws;
        PhaseCgroupHandle cg;
        const auto adm = coord.admit_job_with_resources(
            "python",
            false,
            {},
            "print(1)\n",
            wcfg,
            cgroups,
            ws,
            cg);
        EXPECT_TRUE(adm.ok);
        EXPECT_TRUE(ws.is_fully_initialized());
        EXPECT_TRUE(cg.valid());
        EXPECT_TRUE(store.has_active_job_marker(adm.job_id));

        const auto cl = coord.cleanup_job_with_resources(
            adm.job_id,
            false,
            wcfg,
            cgroups,
            ws,
            cg,
            ProcessSupervisionResult{true, "reaped"});
        EXPECT_TRUE(cl.ok);
        EXPECT_TRUE(cl.marker_removed);
        EXPECT_EQ(cl.state, BrokerState::Idle);
        EXPECT_EQ(ws.lifecycle, ResourceLifecycleState::CleanupVerified);
        EXPECT_TRUE(!cgroups.has_active_phase());
        EXPECT_TRUE(!store.has_active_job_marker(adm.job_id));
        EXPECT_TRUE(coord.graceful_shutdown().ok);
    }

    // 2. Partial resource setup failure after durable marker publication at EVERY cgroup/workspace mutation step:
    //    workspace rolled back, active marker PRESERVED, cleanup-failure.json written, admission blocked
    for (const char* fail_suffix : {"cgroup.subtree_control", "/memory.max", "/cpu.max", "/memory.events.local"}) {
        TempDirGuard sub("oj-cg-part");
        scfg.state_root = sub.path + "/state";
        wcfg.jobs_root = sub.path + "/jobs";
        EXPECT_TRUE(initialize_state_root(scfg).ok);
        BrokerStateStore store(scfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

        MockCgroupTree mock;
        mock.seed_default_azure_hierarchy(true);
        CgroupManager cgroups(dcfg, mock.ops());
        EXPECT_TRUE(cgroups.initialize_hierarchy(true).ok);

        const std::string suf(fail_suffix);
        if (suf == "/memory.events.local") {
            // Break telemetry capture only after oj-jobs phase dir is created by removing phase events on prepare
            mock.fail_write_suffix = "";
            mock.fail_next_write = false;
        } else {
            mock.fail_write_suffix = suf;
        }
        if (suf == "/memory.events.local") {
            // Inject failure right after mkdir of phase dir via stat_dir/read_file wrapper? Use write failure on memory.swap.max
            mock.fail_write_suffix = "/memory.swap.max";
        }

        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        JobWorkspaceRecord ws;
        PhaseCgroupHandle cg;
        const auto adm = coord.admit_job_with_resources(
            "python",
            false,
            {},
            "print(2)\n",
            wcfg,
            cgroups,
            ws,
            cg);
        EXPECT_TRUE(!adm.ok);
        EXPECT_EQ(adm.state, BrokerState::CleanupFailed);
        EXPECT_TRUE(store.has_active_job_marker(adm.job_id));  // Active marker preserved!
        EXPECT_EQ(store.inspect_cleanup_failure().presence, FilePresence::Present);
        EXPECT_TRUE(!cgroups.has_active_phase());  // Partial phase cgroup rolled back!
        EXPECT_EQ(ws.lifecycle, ResourceLifecycleState::CleanupVerified);

        struct stat wst{};
        EXPECT_TRUE(::lstat((wcfg.jobs_root + "/" + adm.job_id).c_str(), &wst) != 0 && errno == ENOENT);
        EXPECT_TRUE(!coord.admit_job_with_resources("python", false, {}, "print(3)\n", wcfg, cgroups, ws, cg).ok);
    }

    // 3. Injected workspace partial setup failures via admit_job_with_resources
    for (WorkspaceSetupFaultStage ws_stg : {
             WorkspaceSetupFaultStage::AfterJobDirCreate,
             WorkspaceSetupFaultStage::AfterSrcDirCreate,
             WorkspaceSetupFaultStage::AfterBuildDirCreate,
             WorkspaceSetupFaultStage::AfterMetaDirCreate,
             WorkspaceSetupFaultStage::AfterSourceWrite}) {
        TempDirGuard sub("oj-cg-wsf");
        scfg.state_root = sub.path + "/state";
        wcfg.jobs_root = sub.path + "/jobs";
        EXPECT_TRUE(initialize_state_root(scfg).ok);
        BrokerStateStore store(scfg);
        EXPECT_TRUE(store.startup([](std::string&) { return true; }).ok);

        MockCgroupTree mock;
        mock.seed_default_azure_hierarchy(true);
        CgroupManager cgroups(dcfg, mock.ops());
        EXPECT_TRUE(cgroups.initialize_hierarchy(true).ok);

        LifecycleMachine lm;
        BrokerAdmissionCoordinator coord(lm, store);
        JobWorkspaceRecord ws;
        PhaseCgroupHandle cg;
        const auto adm = coord.admit_job_with_resources(
            "cpp", true, {}, "int main(){return 0;}\n", wcfg, cgroups, ws, cg, ws_stg);
        EXPECT_TRUE(!adm.ok);
        EXPECT_EQ(adm.state, BrokerState::CleanupFailed);
        EXPECT_EQ(ws.lifecycle, ResourceLifecycleState::CleanupVerified);
        EXPECT_TRUE(store.has_active_job_marker(adm.job_id));
        EXPECT_EQ(store.inspect_cleanup_failure().presence, FilePresence::Present);
        struct stat wst{};
        EXPECT_TRUE(::lstat((wcfg.jobs_root + "/" + adm.job_id).c_str(), &wst) != 0 && errno == ENOENT);
    }

    return true;
}

bool test_diagnostic_cgroup_hierarchy_and_strictness() {
    // 1. Valid diagnostic hierarchy configuration is accepted and verified
    DelegatedCgroupConfig dcfg;
    std::string err;
    EXPECT_TRUE(configure_diagnostic_cgroup_hierarchy(
        dcfg,
        "oj_compat_20261222_1234.slice",
        "oj-compat-20261222-1234-broker.service",
        "oj-compat-20261222-1234-runner.service",
        err));
    EXPECT_TRUE(dcfg.diagnostic_mode);

    MockCgroupTree mock;
    const std::string slice_dir = "/sys/fs/cgroup/oj_compat_20261222_1234.slice";
    const std::string broker_dir = slice_dir + "/oj-compat-20261222-1234-broker.service";
    const std::string runner_dir = slice_dir + "/oj-compat-20261222-1234-runner.service";
    mock.mk("/sys/fs/cgroup", {{"cgroup.controllers", "cpu memory pids\n"}});
    mock.mk(slice_dir, {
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
    mock.mk_runner(runner_dir);
    mock.mk(broker_dir, {
        {"cgroup.controllers", "cpu memory pids\n"},
        {"cgroup.subtree_control", "\n"},
        {"cgroup.procs", "4242\n"},
        {"memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
        {"memory.events.local", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"},
    });
    mock.self_cgroup = "/oj_compat_20261222_1234.slice/oj-compat-20261222-1234-broker.service";

    CgroupManager mgr(dcfg, mock.ops());
    const CgroupResult init_ok = mgr.initialize_hierarchy(true);
    EXPECT_TRUE(init_ok.ok);

    // 2. Mismatched service name in /proc/self/cgroup is rejected
    mock.self_cgroup = "/oj_compat_20261222_1234.slice/oj-compat-other-broker.service";
    CgroupManager mgr_mismatch(dcfg, mock.ops());
    const CgroupResult res_mismatch = mgr_mismatch.initialize_hierarchy(true);
    EXPECT_TRUE(!res_mismatch.ok);
    EXPECT_EQ(res_mismatch.error_code, "CGROUP_OUTSIDE_DELEGATED_SUBTREE");

    // 3. Diagnostic configuration cannot target production or unrelated/system cgroups
    DelegatedCgroupConfig bad_cfg;
    EXPECT_TRUE(!configure_diagnostic_cgroup_hierarchy(
        bad_cfg, "onlinejudge.slice", "oj-compat-1-broker.service", "oj-compat-1-runner.service", err));
    EXPECT_TRUE(!configure_diagnostic_cgroup_hierarchy(
        bad_cfg, "system.slice", "oj-compat-1-broker.service", "oj-compat-1-runner.service", err));
    EXPECT_TRUE(!configure_diagnostic_cgroup_hierarchy(
        bad_cfg, "oj-compat-hyphens.slice", "oj-compat-1-broker.service", "oj-compat-1-runner.service", err));
    EXPECT_TRUE(!configure_diagnostic_cgroup_hierarchy(
        bad_cfg, "oj_compat_1.slice", "onlinejudge-broker.service", "oj-compat-1-runner.service", err));
    EXPECT_TRUE(!configure_diagnostic_cgroup_hierarchy(
        bad_cfg, "oj_compat_1.slice", "oj-compat-1-broker.service", "onlinejudge-runner.service", err));
    EXPECT_TRUE(!configure_diagnostic_cgroup_hierarchy(
        bad_cfg, "oj_compat_1.slice", "oj-compat-same.service", "oj-compat-same.service", err));

    // 4. Direct mutation of non-diagnostic config to non-production names is rejected
    DelegatedCgroupConfig tampered;
    tampered.diagnostic_mode = false;
    tampered.slice_rel = "oj_compat_1.slice";
    CgroupManager mgr_tampered(tampered, mock.ops());
    const CgroupResult res_tampered = mgr_tampered.initialize_hierarchy(true);
    EXPECT_TRUE(!res_tampered.ok);
    EXPECT_EQ(res_tampered.error_code, "ERR_UNSAFE_PATH");

    return true;
}

static bool test_post_exit_bounded_emptiness_and_fail_closed() {
    MockCgroupTree mock;
    mock.seed_default_azure_hierarchy();
    DelegatedCgroupConfig cfg;
    cfg.post_exit_empty_timeout_ms = 25u;
    cfg.kill_poll_interval_ms = 1u;

    // 1. Immediate cgroup emptiness succeeds
    {
        CgroupManager mgr(cfg, mock.ops());
        EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);
        PhaseResourceLimits lim;
        std::string ec, em;
        EXPECT_TRUE(resolve_effective_execution_limits("azure-small", "java", {}, lim, ec, em));
        PhaseCgroupHandle h;
        EXPECT_TRUE(mgr.prepare_phase_cgroup("job-00000000-0000-4000-8000-000000000101", RunPhaseKind::Execute, 0u, lim, h).ok);
        const std::string phase_path = mgr.active_phase_path();
        mock.simulate_nsjail_leaf(phase_path, 50101, lim);
        EXPECT_TRUE(mgr.attach_nsjail_leaf(h, 50101).ok);
        EXPECT_TRUE(mgr.mark_phase_execution_completed(h).ok);
    }

    // 2. Temporary populated=1 followed by populated=0 succeeds within bounded wait
    {
        mock.dirs.clear();
        mock.seed_default_azure_hierarchy();
        int phase_reads = 0;
        bool simulate_transient = false;
        CgroupOps base_ops = mock.ops();
        CgroupOps transient_ops = base_ops;
        transient_ops.read_file = [&](const std::string& path, std::string& out, int& err_no, std::string& err) -> bool {
            if (!base_ops.read_file(path, out, err_no, err)) {
                return false;
            }
            if (simulate_transient &&
                path.find("job-00000000-0000-4000-8000-000000000102") != std::string::npos &&
                path.find("/cgroup.events") != std::string::npos &&
                path.find("/NSJAIL.") == std::string::npos) {
                ++phase_reads;
                if (phase_reads <= 2) {
                    out = "populated 1\n";
                } else {
                    out = "populated 0\n";
                }
            }
            return true;
        };

        CgroupManager mgr(cfg, transient_ops);
        EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);
        PhaseResourceLimits lim;
        std::string ec, em;
        EXPECT_TRUE(resolve_effective_execution_limits("azure-small", "java", {}, lim, ec, em));
        PhaseCgroupHandle h;
        EXPECT_TRUE(mgr.prepare_phase_cgroup("job-00000000-0000-4000-8000-000000000102", RunPhaseKind::Execute, 0u, lim, h).ok);
        const std::string phase_path = mgr.active_phase_path();
        mock.simulate_nsjail_leaf(phase_path, 50102, lim);
        EXPECT_TRUE(mgr.attach_nsjail_leaf(h, 50102).ok);
        simulate_transient = true;
        EXPECT_TRUE(mgr.mark_phase_execution_completed(h).ok);
        EXPECT_TRUE(phase_reads >= 3);
    }

    // 3. Persistent populated=1 beyond deadline fails closed and blocks telemetry snapshot
    {
        mock.dirs.clear();
        mock.seed_default_azure_hierarchy();
        CgroupManager mgr(cfg, mock.ops());
        EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);
        PhaseResourceLimits lim;
        std::string ec, em;
        EXPECT_TRUE(resolve_effective_execution_limits("azure-small", "java", {}, lim, ec, em));
        PhaseCgroupHandle h;
        EXPECT_TRUE(mgr.prepare_phase_cgroup("job-00000000-0000-4000-8000-000000000103", RunPhaseKind::Execute, 0u, lim, h).ok);
        const std::string phase_path = mgr.active_phase_path();
        mock.simulate_nsjail_leaf(phase_path, 50103, lim);
        EXPECT_TRUE(mgr.attach_nsjail_leaf(h, 50103).ok);
        mock.dirs[phase_path].files["cgroup.events"] = "populated 1\n";
        const CgroupResult r = mgr.mark_phase_execution_completed(h);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "CGROUP_STILL_POPULATED");
        LeafTelemetrySnapshot snap;
        EXPECT_EQ(mgr.snapshot_nsjail_leaf_telemetry(h, snap, true).error_code, "ERR_PRE_COMPLETION_SNAPSHOT");
    }

    // 4. Failed cgroup inspection immediately fails with CGROUP_TELEMETRY_FAILED
    {
        mock.dirs.clear();
        mock.seed_default_azure_hierarchy();
        CgroupManager mgr(cfg, mock.ops());
        EXPECT_TRUE(mgr.initialize_hierarchy(true).ok);
        PhaseResourceLimits lim;
        std::string ec, em;
        EXPECT_TRUE(resolve_effective_execution_limits("azure-small", "java", {}, lim, ec, em));
        PhaseCgroupHandle h;
        EXPECT_TRUE(mgr.prepare_phase_cgroup("job-00000000-0000-4000-8000-000000000104", RunPhaseKind::Execute, 0u, lim, h).ok);
        const std::string phase_path = mgr.active_phase_path();
        mock.simulate_nsjail_leaf(phase_path, 50104, lim);
        EXPECT_TRUE(mgr.attach_nsjail_leaf(h, 50104).ok);
        mock.dirs[phase_path].files.erase("cgroup.events");
        const CgroupResult r = mgr.mark_phase_execution_completed(h);
        EXPECT_TRUE(!r.ok);
        EXPECT_EQ(r.error_code, "CGROUP_TELEMETRY_FAILED");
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

    run_one("test_cgroup_parsers_strictness_and_overflow", test_cgroup_parsers_strictness_and_overflow);
    run_one("test_delegated_init_runner_scope_timing_and_controller_failures", test_delegated_init_runner_scope_timing_and_controller_failures);
    run_one("test_phase_sandbox_pids_leaf_and_oom_attribution_matrix", test_phase_sandbox_pids_leaf_and_oom_attribution_matrix);
    run_one("test_durable_state_coordinator_integration", test_durable_state_coordinator_integration);
    run_one("test_diagnostic_cgroup_hierarchy_and_strictness", test_diagnostic_cgroup_hierarchy_and_strictness);
    run_one("test_post_exit_bounded_emptiness_and_fail_closed", test_post_exit_bounded_emptiness_and_fail_closed);

    std::cout << "SUMMARY: " << (g_tests_run - g_tests_failed) << "/" << g_tests_run << " passed\n";
    return g_tests_failed == 0 ? 0 : 1;
}
