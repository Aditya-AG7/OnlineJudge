#include "server.hpp"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <map>
#include <string>
#include <thread>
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
        if (res) path = res;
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
        std::map<std::string, std::string> files;
    };
    std::map<std::string, Node> dirs;
    std::string self_cg = "/onlinejudge.slice/onlinejudge-broker.service";
    uint64_t next_ino = 100;
    bool fail_next_rmdir = false;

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
            {"memory.peak", "32768\n"},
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
                    if (rest.find('/') == std::string::npos) out.push_back(rest);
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
            if (fail_next_rmdir) {
                fail_next_rmdir = false;
                err = "EIO";
                return false;
            }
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
            if (slash == std::string::npos) { err_no = EINVAL; err = "EINVAL"; return false; }
            const std::string d = p.substr(0, slash);
            const std::string f = p.substr(slash + 1);
            auto it = dirs.find(d);
            if (it == dirs.end()) { err_no = ENOENT; err = "ENOENT"; return false; }
            auto fit = it->second.files.find(f);
            if (fit == it->second.files.end()) { err_no = ENOENT; err = "ENOENT"; return false; }
            err_no = 0;
            content = fit->second;
            return true;
        };
        o.write_file = [this](const std::string& p, const std::string& content, std::string& err) {
            const auto slash = p.rfind('/');
            if (slash == std::string::npos) { err = "EINVAL"; return false; }
            const std::string d = p.substr(0, slash);
            const std::string f = p.substr(slash + 1);
            auto it = dirs.find(d);
            if (it == dirs.end()) { err = "ENOENT"; return false; }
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

PinnedRelease make_synthetic_release(const std::string& base_dir) {
    PinnedRelease rel;
    rel.release_id = "test-rel-c4";
    rel.canonical_path = base_dir + "/release";
    ::mkdir(rel.canonical_path.c_str(), 0755);
    rel.release_root.fd = UniqueFd(::open(rel.canonical_path.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC));
    rel.nsjail_exec_fd = UniqueFd(::open("/bin/true", O_RDONLY | O_CLOEXEC));
    for (const char* k : {"compile", "c", "cpp", "python", "javascript", "java"}) {
        rel.seccomp_policies[k] = "ALLOW { exit_group } DEFAULT KILL";
    }
    return rel;
}

struct ServerFixture {
    TempDir tmp;
    std::string jobs_root;
    std::string state_root;
    std::string sock_dir;
    PinnedRelease rel;
    MockCgTree cg;
    BrokerStateStore* store = nullptr;
    CgroupManager* cgroups = nullptr;
    LifecycleMachine lm;
    BrokerAdmissionCoordinator* coord = nullptr;
    SandboxRunner* sandbox = nullptr;
    BrokerServer* server = nullptr;

    ServerFixture(const std::string& name, ProcessLauncherFn launcher, BrokerServerConfig srv_overrides = BrokerServerConfig{})
        : tmp(name) {
        jobs_root = tmp.path + "/jobs";
        state_root = tmp.path + "/state";
        sock_dir = tmp.path + "/sock";
        ::mkdir(jobs_root.c_str(), 0711);
        ::mkdir(sock_dir.c_str(), 0750);
        ::chmod(sock_dir.c_str(), 0750);

        rel = make_synthetic_release(tmp.path);
        cg.seed();
        cgroups = new CgroupManager(DelegatedCgroupConfig{}, cg.ops());
        (void)cgroups->initialize_hierarchy(true);

        StateConfig scfg;
        scfg.state_root = state_root;
        scfg.expected_uid = ::geteuid();
        scfg.use_current_euid = true;
        scfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        scfg.profile = "azure-small";
        scfg.boot_id_fn = []() -> std::optional<std::string> { return std::string("test-boot-c4"); };
        (void)initialize_state_root(scfg);
        store = new BrokerStateStore(scfg);
        (void)store->startup([](std::string&) { return true; });

        coord = new BrokerAdmissionCoordinator(lm, *store);

        WorkspaceConfig wcfg;
        wcfg.jobs_root = jobs_root;
        wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        wcfg.expected_owner_uid = ::geteuid();
        wcfg.expected_artifact_uid = ::geteuid();
        wcfg.expected_artifact_gid = ::getegid();

        sandbox = new SandboxRunner(rel, wcfg, *coord, *cgroups, SandboxOptions{}, std::move(launcher));

        BrokerServerConfig sc = srv_overrides;
        sc.socket_dir = sock_dir;
        sc.socket_filename = "broker.sock";
        if (sc.authorized_peer_uid == static_cast<uid_t>(-1)) {
            sc.authorized_peer_uid = ::geteuid();
        }
        sc.expected_socket_dir_uid = ::geteuid();
        sc.expected_socket_dir_gid = ::getegid();
        sc.enforce_socket_gid = false;
        sc.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        server = new BrokerServer(sc, rel, *coord, *cgroups, *sandbox);
    }

    ~ServerFixture() {
        delete server;
        delete sandbox;
        delete coord;
        delete store;
        delete cgroups;
    }
};

UniqueFd connect_unix_client(const std::string& path) {
    UniqueFd fd(::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0));
    if (!fd.valid()) return UniqueFd{};
    sockaddr_un addr {};
    addr.sun_family = AF_UNIX;
    if (path.size() >= sizeof(addr.sun_path)) return UniqueFd{};
    std::memcpy(addr.sun_path, path.data(), path.size());
    if (::connect(fd.get(), reinterpret_cast<const sockaddr*>(&addr),
                  static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + path.size())) != 0) {
        return UniqueFd{};
    }
    return fd;
}

bool send_raw_frame(int fd, const std::string& payload) {
    std::vector<uint8_t> framed;
    if (!encode_frame(payload, framed)) return false;
    size_t off = 0;
    while (off < framed.size()) {
        const ssize_t n = ::send(fd, framed.data() + off, framed.size() - off, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        off += static_cast<size_t>(n);
    }
    return true;
}

bool recv_raw_frame(int fd, std::string& out_payload, int timeout_ms = 2000) {
    out_payload.clear();
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    FrameDecoder dec;
    while (true) {
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline) return false;
        const int rem = static_cast<int>(std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count());
        pollfd pfd{fd, POLLIN, 0};
        const int pr = ::poll(&pfd, 1, rem);
        if (pr <= 0) return false;
        std::array<uint8_t, 4096> buf{};
        const ssize_t n = ::recv(fd, buf.data(), buf.size(), 0);
        if (n <= 0) return false;
        const auto fr = dec.feed(buf.data(), static_cast<size_t>(n));
        if (fr.error != IpcErrorCode::None) return false;
        if (fr.frame.has_value()) {
            out_payload = *fr.frame;
            return true;
        }
    }
}

bool expect_closed(int fd, int timeout_ms = 500) {
    pollfd pfd{fd, POLLIN | POLLHUP | POLLERR, 0};
    const int pr = ::poll(&pfd, 1, timeout_ms);
    if (pr <= 0) return false;
    char b = 0;
    const ssize_t n = ::recv(fd, &b, 1, 0);
    return n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK);
}

ProcessLauncherFn make_deterministic_launcher(ServerFixture& fx, int sleep_ms = 0, bool create_cpp_bin = true) {
    return [&fx, sleep_ms, create_cpp_bin](const ProcessConfig& cfg) -> ProcessResult {
        ProcessResult r;
        r.started = true;
        r.exited = true;
        r.terminated_and_reaped = true;
        r.exit_code = 0;
        r.duration_ms = 5;

        const std::string phase_path = fx.cgroups->active_phase_path();
        const auto lim = fx.cgroups->active_phase_limits();
        if (lim.has_value()) {
            fx.cg.simulate_leaf(phase_path, 52000, *lim);
        }
        std::string ec, em;
        if (!cfg.sync_callbacks.on_pre_exec(52000, ec, em)) {
            r.sync_handshake_failed = true;
            r.error_code = ec;
            r.error_message = em;
            return r;
        }
        r.execution_authorized = true;

        // Cooperative sleep honoring cancel_fd + cooperative poll hooks!
        if (sleep_ms > 0) {
            const auto end_tp = std::chrono::steady_clock::now() + std::chrono::milliseconds(sleep_ms);
            while (std::chrono::steady_clock::now() < end_tp) {
                if (cfg.is_cancelled_cb && cfg.is_cancelled_cb()) {
                    r.cancelled = true;
                    r.exit_code.reset();
                    r.signal_num = 9;
                    r.signal_name = "SIGKILL";
                    break;
                }
                std::vector<pollfd> pfds;
                if (cfg.cancel_fd >= 0) pfds.push_back(pollfd{cfg.cancel_fd, POLLIN, 0});
                const size_t base = pfds.size();
                if (cfg.register_extra_poll_fds_cb) cfg.register_extra_poll_fds_cb(pfds);
                (void)::poll(pfds.data(), pfds.size(), 10);
                if (cfg.service_extra_poll_fds_cb) {
                    std::vector<pollfd> extra(pfds.begin() + static_cast<std::ptrdiff_t>(base), pfds.end());
                    cfg.service_extra_poll_fds_cb(extra);
                }
                if (cfg.is_cancelled_cb && cfg.is_cancelled_cb()) {
                    r.cancelled = true;
                    r.exit_code.reset();
                    r.signal_num = 9;
                    r.signal_name = "SIGKILL";
                    break;
                }
            }
        }

        const bool is_compile =
            std::find(cfg.argv.begin(), cfg.argv.end(), "32") != cfg.argv.end();
        if (is_compile && create_cpp_bin && !r.cancelled) {
            const std::string bin = fx.jobs_root + "/" + fx.lm.active_job()->job_id + "/build/main";
            const int fd = ::open(bin.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0755);
            if (fd >= 0) {
                const char elf[] = {'\x7f', 'E', 'L', 'F'};
                const ssize_t wr = ::write(fd, elf, 4);
                (void)wr;
                ::close(fd);
            }
        } else if (!is_compile && !r.cancelled) {
            // Return binary + stdin echo in stdout
            r.stdout_bytes = std::string("BIN:\0\xff:", 7) + std::string(cfg.stdin_bytes);
            r.stderr_bytes = "ok_err";
        }

        fx.cg.dirs[phase_path + "/NSJAIL.52000"].files["cgroup.procs"] = "";
        if (cfg.sync_callbacks.on_post_exit_before_rmdir) {
            (void)cfg.sync_callbacks.on_post_exit_before_rmdir(ec, em);
        }
        return r;
    };
}

}  // namespace

static bool test_auth_connections_and_unsafe_socket_paths() {
    // 1. Unsafe socket path (regular file at socket path) rejected on startup
    {
        BrokerServerConfig bad;
        ServerFixture fx("oj_srv_unsafesock", nullptr, bad);
        const int fd = ::open((fx.sock_dir + "/broker.sock").c_str(), O_CREAT | O_WRONLY, 0600);
        EXPECT_TRUE(fd >= 0);
        ::close(fd);
        const auto sr = fx.server->start();
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_UNSAFE_SOCKET_PATH");
    }

    // 2. Unauthorized peer (UID mismatch via SO_PEERCRED) immediately rejected & closed
    {
        BrokerServerConfig unauth;
        unauth.authorized_peer_uid = ::geteuid() + 1;
        ServerFixture fx("oj_srv_unauth", nullptr, unauth);
        EXPECT_TRUE(fx.server->start().ok);

        std::thread srv_t([&]() {
            for (int i = 0; i < 15; ++i) (void)fx.server->poll_once(15);
        });
        UniqueFd cli = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(cli.valid());
        EXPECT_TRUE(expect_closed(cli.get(), 1000));
        srv_t.join();
        EXPECT_EQ(fx.server->active_connection_count(), 0u);
    }

    // 3. Max 2 connections (including incomplete handshakes), duplicate channel rejection
    {
        ServerFixture fx("oj_srv_max2", nullptr);
        EXPECT_TRUE(fx.server->start().ok);
        std::atomic<bool> stop{false};
        std::thread srv_t([&]() {
            while (!stop.load()) (void)fx.server->poll_once(10);
        });

        // Connect c1 (execution), c2 (incomplete handshake), c3 (rejected!)
        UniqueFd c1 = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(c1.valid());
        EXPECT_TRUE(send_raw_frame(c1.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        std::string h1;
        EXPECT_TRUE(recv_raw_frame(c1.get(), h1));
        const auto j1 = nlohmann::json::parse(h1);
        EXPECT_TRUE(j1.at("ok").get<bool>());
        const std::string sid = j1.at("session_id").get<std::string>();

        UniqueFd c2 = connect_unix_client(fx.server->socket_path());  // incomplete handshake occupies slot 2
        EXPECT_TRUE(c2.valid());
        std::this_thread::sleep_for(std::chrono::milliseconds(40));

        UniqueFd c3 = connect_unix_client(fx.server->socket_path());
        if (c3.valid()) {
            EXPECT_TRUE(expect_closed(c3.get(), 500));
        }

        // Duplicate execution channel on c2 must be rejected & closed
        EXPECT_TRUE(send_raw_frame(c2.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        EXPECT_TRUE(expect_closed(c2.get(), 500));

        // Now connect valid control channel on c4
        UniqueFd c4 = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(c4.valid());
        EXPECT_TRUE(send_raw_frame(c4.get(),
            std::string(R"({"protocol_version":1,"op":"hello","channel":"control","session_id":")") + sid + "\"}"));
        std::string h4;
        EXPECT_TRUE(recv_raw_frame(c4.get(), h4));
        EXPECT_TRUE(nlohmann::json::parse(h4).at("ok").get<bool>());

        stop.store(true);
        srv_t.join();
    }
    return true;
}

static bool test_handshake_validation_and_control_reconnect() {
    BrokerServerConfig cfg;
    cfg.handshake_timeout_ms = 80;
    ServerFixture fx("oj_srv_hs", nullptr, cfg);
    EXPECT_TRUE(fx.server->start().ok);

    std::atomic<bool> stop{false};
    std::thread srv_t([&]() {
        while (!stop.load()) (void)fx.server->poll_once(10);
    });

    // Wrong protocol_version, oversized handshake (> 1024), incomplete timeout, invalid control session
    {
        UniqueFd bad_ver = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(bad_ver.get(), R"({"protocol_version":2,"op":"hello","channel":"execution"})"));
        EXPECT_TRUE(expect_closed(bad_ver.get(), 500));

        UniqueFd oversized = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(oversized.get(), std::string(1100u, 'a')));
        EXPECT_TRUE(expect_closed(oversized.get(), 500));

        UniqueFd silent = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(expect_closed(silent.get(), 500));

        UniqueFd bad_ctrl = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(bad_ctrl.get(), R"({"protocol_version":1,"op":"hello","channel":"control","session_id":"nope"})"));
        EXPECT_TRUE(expect_closed(bad_ctrl.get(), 500));
    }

    // Control reconnect preserves sequence watermark (does NOT reset last_control_seq!)
    {
        UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        std::string h;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), h));
        const std::string sid = nlohmann::json::parse(h).at("session_id").get<std::string>();

        UniqueFd ctrl1 = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(ctrl1.get(),
            std::string(R"({"protocol_version":1,"op":"hello","channel":"control","session_id":")") + sid + "\"}"));
        EXPECT_TRUE(recv_raw_frame(ctrl1.get(), h));

        // seq=1 get_status on ctrl1
        EXPECT_TRUE(send_raw_frame(ctrl1.get(),
            std::string(R"({"protocol_version":1,"op":"get_status","request_id":"r-c1","session_id":")") + sid + R"(","seq":1})"));
        std::string resp;
        EXPECT_TRUE(recv_raw_frame(ctrl1.get(), resp));
        EXPECT_TRUE(nlohmann::json::parse(resp).at("ok").get<bool>());
        ctrl1.reset();
        std::this_thread::sleep_for(std::chrono::milliseconds(30));

        // Reconnect control channel and attempt stale seq=1 -> MUST be rejected with ERR_STALE_SEQUENCE!
        UniqueFd ctrl2 = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(ctrl2.get(),
            std::string(R"({"protocol_version":1,"op":"hello","channel":"control","session_id":")") + sid + "\"}"));
        EXPECT_TRUE(recv_raw_frame(ctrl2.get(), h));
        EXPECT_TRUE(send_raw_frame(ctrl2.get(),
            std::string(R"({"protocol_version":1,"op":"get_status","request_id":"r-c2","session_id":")") + sid + R"(","seq":1})"));
        EXPECT_TRUE(recv_raw_frame(ctrl2.get(), resp));
        const auto jr = nlohmann::json::parse(resp);
        EXPECT_TRUE(!jr.at("ok").get<bool>());
        EXPECT_EQ(jr.at("error").at("code").get<std::string>(), "ERR_STALE_SEQUENCE");
    }

    stop.store(true);
    srv_t.join();
    return true;
}

static bool test_full_compile_execute_lifecycle_and_control_responsiveness() {
    ServerFixture fx("oj_srv_e2e", nullptr);
    delete fx.sandbox;
    WorkspaceConfig wcfg;
    wcfg.jobs_root = fx.jobs_root;
    wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    wcfg.expected_owner_uid = ::geteuid();
    wcfg.expected_artifact_uid = ::geteuid();
    wcfg.expected_artifact_gid = ::getegid();
    fx.sandbox = new SandboxRunner(fx.rel, wcfg, *fx.coord, *fx.cgroups, SandboxOptions{}, make_deterministic_launcher(fx, 120, true));
    delete fx.server;
    BrokerServerConfig sc;
    sc.socket_dir = fx.sock_dir;
    sc.socket_filename = "broker.sock";
    sc.authorized_peer_uid = ::geteuid();
    sc.expected_socket_dir_uid = ::geteuid();
    sc.expected_socket_dir_gid = ::getegid();
    sc.enforce_socket_gid = false;
    sc.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    fx.server = new BrokerServer(sc, fx.rel, *fx.coord, *fx.cgroups, *fx.sandbox);
    EXPECT_TRUE(fx.server->start().ok);

    int rc = -1;
    std::thread srv_t([&]() { rc = fx.server->run(); });

    UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
    std::string hs;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
    const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

    UniqueFd ctrl_fd = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"hello","channel":"control","session_id":")") + sid + "\"}"));
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), hs));

    // 1. begin_job (cpp)
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"req-1","session_id":")") + sid +
        R"(","seq":1,"language":"cpp","source_base64":"aW50IG1haW4oKXt9"})"));
    std::string r_bj;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bj));
    const auto j_bj = nlohmann::json::parse(r_bj);
    EXPECT_TRUE(j_bj.at("ok").get<bool>());
    EXPECT_TRUE(j_bj.at("requires_compile").get<bool>());
    const std::string jid = j_bj.at("job_id").get<std::string>();

    // 2. Rejected run_phase(execute) BEFORE compile consumes seq=2!
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"req-2","session_id":")") + sid +
        R"(","seq":2,"job_id":")" + jid + R"(","phase":"execute","phase_index":0,"stdin_base64":""})"));
    std::string r_bad_ord;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bad_ord));
    EXPECT_TRUE(!nlohmann::json::parse(r_bad_ord).at("ok").get<bool>());

    // Replaying seq=2 MUST fail with ERR_STALE_SEQUENCE
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"req-2b","session_id":")") + sid +
        R"(","seq":2,"job_id":")" + jid + R"(","phase":"compile","stdin_base64":""})"));
    std::string r_replay;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_replay));
    EXPECT_EQ(nlohmann::json::parse(r_replay).at("error").at("code").get<std::string>(), "ERR_STALE_SEQUENCE");

    // 3. Valid compile (seq=3)
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"req-3","session_id":")") + sid +
        R"(","seq":3,"job_id":")" + jid + R"(","phase":"compile","stdin_base64":""})"));
    std::string r_comp;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_comp));
    EXPECT_TRUE(nlohmann::json::parse(r_comp).at("ok").get<bool>());
    EXPECT_TRUE(nlohmann::json::parse(r_comp).at("artifact_verified").get<bool>());

    // 4. Execute phase 0 (seq=4, 120ms) AND simultaneously send get_status on control channel!
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"req-4","session_id":")") + sid +
        R"(","seq":4,"job_id":")" + jid + R"(","phase":"execute","phase_index":0,"stdin_base64":"aGVsbG8="})"));
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    EXPECT_TRUE(send_raw_frame(ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"get_status","request_id":"ctrl-1","session_id":")") + sid + R"(","seq":1,"query_request_id":"req-4"})"));
    std::string r_ctrl_st;
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), r_ctrl_st, 1000));
    const auto j_cst = nlohmann::json::parse(r_ctrl_st);
    EXPECT_TRUE(j_cst.at("ok").get<bool>());
    EXPECT_EQ(j_cst.at("state").get<std::string>(), "EXECUTING");
    EXPECT_EQ(j_cst.at("query_request_status").get<std::string>(), "active");

    std::string r_exec0;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_exec0, 2000));
    EXPECT_TRUE(nlohmann::json::parse(r_exec0).at("ok").get<bool>());
    EXPECT_EQ(nlohmann::json::parse(r_exec0).at("status").get<std::string>(), "Success");

    // 5. Execute phase 1 (seq=5) AND cancel_job from control channel WHILE active!
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"req-5","session_id":")") + sid +
        R"(","seq":5,"job_id":")" + jid + R"(","phase":"execute","phase_index":1,"stdin_base64":""})"));
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    EXPECT_TRUE(send_raw_frame(ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"cancel_job","request_id":"ctrl-2","session_id":")") + sid +
        R"(","seq":2,"job_id":")" + jid + R"("})"));

    std::string r_exec1, r_cancel;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_exec1, 2000));
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), r_cancel, 2000));
    EXPECT_TRUE(!nlohmann::json::parse(r_exec1).at("ok").get<bool>());
    EXPECT_EQ(nlohmann::json::parse(r_exec1).at("error").at("code").get<std::string>(), "ERR_JOB_CANCELLED");
    EXPECT_TRUE(nlohmann::json::parse(r_cancel).at("ok").get<bool>());
    EXPECT_TRUE(nlohmann::json::parse(r_cancel).at("cancelled").get<bool>());
    EXPECT_TRUE(!fx.store->has_active_job_marker(jid));

    fx.server->request_shutdown();
    srv_t.join();
    EXPECT_EQ(rc, 0);
    return true;
}

static bool test_owner_disconnect_and_cleanup_failure_dirty_state() {
    // 1. Execution-owner disconnect during active run_phase cancels & cleans up & invalidates session
    {
        ServerFixture fx("oj_srv_disc", nullptr);
        delete fx.sandbox;
        WorkspaceConfig wcfg;
        wcfg.jobs_root = fx.jobs_root;
        wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        wcfg.expected_owner_uid = ::geteuid();
        wcfg.expected_artifact_uid = ::geteuid();
        wcfg.expected_artifact_gid = ::getegid();
        fx.sandbox = new SandboxRunner(fx.rel, wcfg, *fx.coord, *fx.cgroups, SandboxOptions{}, make_deterministic_launcher(fx, 400, true));
        delete fx.server;
        BrokerServerConfig sc;
        sc.socket_dir = fx.sock_dir;
        sc.socket_filename = "broker.sock";
        sc.authorized_peer_uid = ::geteuid();
        sc.expected_socket_dir_uid = ::geteuid();
        sc.expected_socket_dir_gid = ::getegid();
        sc.enforce_socket_gid = false;
        sc.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        fx.server = new BrokerServer(sc, fx.rel, *fx.coord, *fx.cgroups, *fx.sandbox);
        EXPECT_TRUE(fx.server->start().ok);

        int rc = -1;
        std::thread srv_t([&]() { rc = fx.server->run(); });

        UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        std::string hs;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
        const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"r1","session_id":")") + sid +
            R"(","seq":1,"language":"python","source_base64":"cHJpbnQoMSk="})"));
        std::string r_bj;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bj));
        const std::string jid = nlohmann::json::parse(r_bj).at("job_id").get<std::string>();

        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"r2","session_id":")") + sid +
            R"(","seq":2,"job_id":")" + jid + R"(","phase":"execute","phase_index":0,"stdin_base64":""})"));
        std::this_thread::sleep_for(std::chrono::milliseconds(30));
        exec_fd.reset();  // Abrupt owner disconnect mid-phase!

        // Wait briefly for server to cancel, clean up, and invalidate old session
        for (int i = 0; i < 40 && fx.server->current_session_id().has_value(); ++i) {
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        EXPECT_TRUE(!fx.server->current_session_id().has_value());
        EXPECT_TRUE(!fx.store->has_active_job_marker(jid));

        fx.server->request_shutdown();
        srv_t.join();
        EXPECT_EQ(rc, 0);
    }

    // 2. Failed cleanup preserves durable dirty state and exits non-zero on shutdown
    {
        ServerFixture fx("oj_srv_dirty", nullptr);
        delete fx.sandbox;
        WorkspaceConfig wcfg;
        wcfg.jobs_root = fx.jobs_root;
        wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        wcfg.expected_owner_uid = ::geteuid();
        wcfg.expected_artifact_uid = ::geteuid();
        wcfg.expected_artifact_gid = ::getegid();
        fx.sandbox = new SandboxRunner(fx.rel, wcfg, *fx.coord, *fx.cgroups, SandboxOptions{}, make_deterministic_launcher(fx, 0, true));
        delete fx.server;
        BrokerServerConfig sc;
        sc.socket_dir = fx.sock_dir;
        sc.socket_filename = "broker.sock";
        sc.authorized_peer_uid = ::geteuid();
        sc.expected_socket_dir_uid = ::geteuid();
        sc.expected_socket_dir_gid = ::getegid();
        sc.enforce_socket_gid = false;
        sc.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        fx.server = new BrokerServer(sc, fx.rel, *fx.coord, *fx.cgroups, *fx.sandbox);
        EXPECT_TRUE(fx.server->start().ok);

        int rc = -1;
        std::thread srv_t([&]() { rc = fx.server->run(); });

        UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        std::string hs;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
        const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"r1","session_id":")") + sid +
            R"(","seq":1,"language":"python","source_base64":"cHJpbnQoMSk="})"));
        std::string r_bj;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bj));
        const std::string jid = nlohmann::json::parse(r_bj).at("job_id").get<std::string>();

        // Inject rmdir failure on finish_job
        fx.cg.fail_next_rmdir = true;
        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"r2","session_id":")") + sid +
            R"(","seq":2,"job_id":")" + jid + R"(","phase":"execute","phase_index":0,"stdin_base64":""})"));
        std::string r_ex;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_ex));
        // Note: rmdir failed at end of run_phase -> InternalError latched & active marker preserved!
        EXPECT_TRUE(!nlohmann::json::parse(r_ex).at("ok").get<bool>());
        EXPECT_TRUE(fx.store->has_active_job_marker(jid));
        EXPECT_TRUE(fx.store->cleanup_failure_exists());

        fx.server->request_shutdown();
        srv_t.join();
        EXPECT_TRUE(rc != 0);  // Must exit non-zero when dirty state preserved!
    }
    return true;
}

static int run_interop_server_mode(const std::string& base_dir) {
    const std::string jobs_root = base_dir + "/jobs";
    const std::string state_root = base_dir + "/state";
    const std::string sock_dir = base_dir + "/sock";
    ::mkdir(jobs_root.c_str(), 0711);
    ::mkdir(sock_dir.c_str(), 0750);
    ::chmod(sock_dir.c_str(), 0750);

    const PinnedRelease rel = make_synthetic_release(base_dir);
    MockCgTree cg;
    cg.seed();
    CgroupManager cgroups(DelegatedCgroupConfig{}, cg.ops());
    if (!cgroups.initialize_hierarchy(true).ok) return 2;

    StateConfig scfg;
    scfg.state_root = state_root;
    scfg.expected_uid = ::geteuid();
    scfg.use_current_euid = true;
    scfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    scfg.profile = "azure-small";
    scfg.boot_id_fn = []() -> std::optional<std::string> { return std::string("interop-boot"); };
    if (!initialize_state_root(scfg).ok) return 3;
    BrokerStateStore store(scfg);
    if (!store.startup([](std::string&) { return true; }).ok) return 4;

    LifecycleMachine lm;
    BrokerAdmissionCoordinator coord(lm, store);
    WorkspaceConfig wcfg;
    wcfg.jobs_root = jobs_root;
    wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    wcfg.expected_owner_uid = ::geteuid();
    wcfg.expected_artifact_uid = ::geteuid();
    wcfg.expected_artifact_gid = ::getegid();

    ProcessLauncherFn launcher = [&](const ProcessConfig& cfg) -> ProcessResult {
        ProcessResult r;
        r.started = true;
        r.exited = true;
        r.terminated_and_reaped = true;
        r.exit_code = 0;
        r.duration_ms = 7;

        const std::string phase_path = cgroups.active_phase_path();
        const auto lim = cgroups.active_phase_limits();
        if (lim.has_value()) {
            cg.simulate_leaf(phase_path, 52100, *lim);
        }
        std::string ec, em;
        if (!cfg.sync_callbacks.on_pre_exec(52100, ec, em)) {
            r.sync_handshake_failed = true;
            r.error_code = ec;
            r.error_message = em;
            return r;
        }
        r.execution_authorized = true;

        const bool is_compile =
            std::find(cfg.argv.begin(), cfg.argv.end(), "32") != cfg.argv.end();
        if (is_compile) {
            const std::string bin = jobs_root + "/" + lm.active_job()->job_id + "/build/main";
            const int fd = ::open(bin.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0755);
            if (fd >= 0) {
                const char elf[] = {'\x7f', 'E', 'L', 'F'};
                const ssize_t wr = ::write(fd, elf, 4);
                (void)wr;
                ::close(fd);
            }
        } else {
            r.stdout_bytes = std::string("\x00\xff\xfe", 3) + std::string(cfg.stdin_bytes);
            r.stderr_bytes = "interop_stderr";
        }

        cg.dirs[phase_path + "/NSJAIL.52100"].files["cgroup.procs"] = "";
        if (cfg.sync_callbacks.on_post_exit_before_rmdir) {
            (void)cfg.sync_callbacks.on_post_exit_before_rmdir(ec, em);
        }
        return r;
    };

    SandboxRunner sandbox(rel, wcfg, coord, cgroups, SandboxOptions{}, launcher);

    BrokerServerConfig srv_cfg;
    srv_cfg.socket_dir = sock_dir;
    srv_cfg.socket_filename = "broker.sock";
    srv_cfg.authorized_peer_uid = ::geteuid();
    srv_cfg.expected_socket_dir_uid = ::geteuid();
    srv_cfg.expected_socket_dir_gid = ::getegid();
    srv_cfg.enforce_socket_gid = false;
    srv_cfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;

    BrokerServer server(srv_cfg, rel, coord, cgroups, sandbox);
    const ServerStartResult sr = server.start();
    if (!sr.ok) {
        std::cerr << "INTEROP_ERR " << sr.error_code << ": " << sr.error_message << std::endl;
        return 5;
    }

    std::cout << "READY " << sr.socket_path << std::endl;
    std::cout.flush();

    // Run for up to 10s or until stdin closes
    const auto end_tp = std::chrono::steady_clock::now() + std::chrono::seconds(10);
    while (std::chrono::steady_clock::now() < end_tp) {
        pollfd sp{STDIN_FILENO, POLLIN, 0};
        if (::poll(&sp, 1, 0) > 0 && (sp.revents & POLLHUP) != 0) {
            break;
        }
        if (!server.poll_once(10)) break;
    }
    server.request_shutdown();
    return server.run();
}

static bool test_socket_ownership_and_unsafe_survival() {
    // 1. Pre-existing regular file survives failed start() and ~BrokerServer()
    {
        ServerFixture fx("oj_srv_regfile", nullptr);
        const std::string sock_p = fx.sock_dir + "/broker.sock";
        {
            const int fd = ::open(sock_p.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0600);
            EXPECT_TRUE(fd >= 0);
            ::close(fd);
        }
        const ServerStartResult sr = fx.server->start();
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_UNSAFE_SOCKET_PATH");
        delete fx.server;
        fx.server = nullptr;
        struct stat st {};
        EXPECT_TRUE(::lstat(sock_p.c_str(), &st) == 0 && S_ISREG(st.st_mode));
    }

    // 2. Pre-existing symlink survives failed start() and ~BrokerServer()
    {
        ServerFixture fx("oj_srv_sym", nullptr);
        const std::string sock_p = fx.sock_dir + "/broker.sock";
        EXPECT_TRUE(::symlink("/tmp/nonexistent_target", sock_p.c_str()) == 0);
        const ServerStartResult sr = fx.server->start();
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_UNSAFE_SOCKET_PATH");
        delete fx.server;
        fx.server = nullptr;
        struct stat st {};
        EXPECT_TRUE(::lstat(sock_p.c_str(), &st) == 0 && S_ISLNK(st.st_mode));
    }

    // 3. Active foreign listening socket survives failed start() and ~BrokerServer()
    {
        ServerFixture fx("oj_srv_foreign", nullptr);
        const std::string sock_p = fx.sock_dir + "/broker.sock";
        UniqueFd foreign_fd(::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0));
        EXPECT_TRUE(foreign_fd.valid());
        sockaddr_un addr {};
        addr.sun_family = AF_UNIX;
        std::memcpy(addr.sun_path, sock_p.data(), sock_p.size());
        EXPECT_TRUE(::bind(foreign_fd.get(), reinterpret_cast<const sockaddr*>(&addr),
                           static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + sock_p.size())) == 0);
        EXPECT_TRUE(::listen(foreign_fd.get(), 2) == 0);

        const ServerStartResult sr = fx.server->start();
        EXPECT_TRUE(!sr.ok);
        EXPECT_EQ(sr.error_code, "ERR_SOCKET_IN_USE");
        delete fx.server;
        fx.server = nullptr;
        struct stat st {};
        EXPECT_TRUE(::lstat(sock_p.c_str(), &st) == 0 && S_ISSOCK(st.st_mode));
    }
    return true;
}

static bool test_bounded_ipc_and_oversized_hello() {
    // 1. FrameDecoder rejects oversized hello (>1024) BEFORE allocating payload buffer
    {
        FrameDecoder dec(static_cast<uint32_t>(kMaxHandshakePayloadBytes));
        const uint32_t oversized_len = 2048u;
        const std::array<uint8_t, 4> hdr{
            static_cast<uint8_t>((oversized_len >> 24) & 0xFFu),
            static_cast<uint8_t>((oversized_len >> 16) & 0xFFu),
            static_cast<uint8_t>((oversized_len >> 8) & 0xFFu),
            static_cast<uint8_t>(oversized_len & 0xFFu),
        };
        const auto fr = dec.feed(hdr.data(), hdr.size());
        EXPECT_TRUE(fr.error == IpcErrorCode::OversizedFrame);
        EXPECT_EQ(dec.buffered_payload_bytes(), 0u);
    }

    // 2. Continuous traffic on control channel does not starve execution or shutdown
    {
        ServerFixture fx("oj_srv_bounded", nullptr);
        EXPECT_TRUE(fx.server->start().ok);
        std::thread srv_t([&]() { (void)fx.server->run(); });

        UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        std::string hs;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
        const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

        UniqueFd ctrl_fd = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(
            ctrl_fd.get(),
            std::string(R"({"protocol_version":1,"op":"hello","channel":"control","session_id":")") + sid + "\"}"));
        std::string hs_c;
        EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), hs_c));

        // Send 6 pipelined get_status requests on control channel (> kMaxFramesPerTick=4)
        for (uint64_t i = 1; i <= 6; ++i) {
            EXPECT_TRUE(send_raw_frame(
                ctrl_fd.get(),
                std::string(R"({"protocol_version":1,"op":"get_status","request_id":"burst-)").append(std::to_string(i))
                    .append(R"(","session_id":")").append(sid).append(R"(","seq":)").append(std::to_string(i)).append("}")));
        }
        // Execution channel must still get serviced promptly
        EXPECT_TRUE(send_raw_frame(
            exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"get_status","request_id":"exec-1","session_id":")") + sid +
                R"(","seq":1})"));
        std::string exec_resp;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), exec_resp));
        EXPECT_TRUE(nlohmann::json::parse(exec_resp).at("ok").get<bool>());

        IpcFrameReader ctrl_reader;
        for (int i = 0; i < 6; ++i) {
            std::string r;
            EXPECT_TRUE(ctrl_reader.read_frame(ctrl_fd.get(), r) == IpcErrorCode::None);
            EXPECT_TRUE(nlohmann::json::parse(r).at("ok").get<bool>());
        }

        fx.server->request_shutdown();
        srv_t.join();
    }
    return true;
}

static bool test_session_invalidation_and_duplicate_status() {
    ServerFixture fx("oj_srv_sess", nullptr);
    EXPECT_TRUE(fx.server->start().ok);
    std::thread srv_t([&]() { (void)fx.server->run(); });

    UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
    std::string hs;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
    const std::string sid1 = nlohmann::json::parse(hs).at("session_id").get<std::string>();

    UniqueFd ctrl_fd = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(
        ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"hello","channel":"control","session_id":")") + sid1 + "\"}"));
    std::string hs_c;
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), hs_c));

    // begin_job with request_id = "orig-1"
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"orig-1","session_id":")") + sid1 +
        R"(","seq":1,"language":"python","source_base64":"cHJpbnQoMSk="})"));
    std::string r_bj;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bj));
    const auto bj_j = nlohmann::json::parse(r_bj);
    EXPECT_TRUE(bj_j.at("ok").get<bool>());
    const std::string jid = bj_j.at("job_id").get<std::string>();

    // Duplicate request_id "orig-1" at seq=2 -> rejected, must NOT overwrite "completed"!
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"orig-1","session_id":")") + sid1 +
        R"(","seq":2,"language":"python","source_base64":"cHJpbnQoMSk="})"));
    std::string r_dup;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_dup));
    EXPECT_TRUE(!nlohmann::json::parse(r_dup).at("ok").get<bool>());

    EXPECT_TRUE(send_raw_frame(ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"get_status","request_id":"q-1","session_id":")") + sid1 +
        R"(","seq":1,"query_request_id":"orig-1"})"));
    std::string r_q1;
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), r_q1));
    EXPECT_EQ(nlohmann::json::parse(r_q1).at("query_request_status").get<std::string>(), "completed");

    // finish_job -> cleaned up
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"finish_job","request_id":"fin-1","session_id":")") + sid1 +
        R"(","seq":3,"job_id":")" + jid + "\"}"));
    std::string r_fin;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_fin));
    EXPECT_TRUE(nlohmann::json::parse(r_fin).at("ok").get<bool>());

    // Close execution owner -> server must close old control connection on session invalidation
    exec_fd.reset();
    std::string eof_frame;
    EXPECT_TRUE(!recv_raw_frame(ctrl_fd.get(), eof_frame));
    ctrl_fd.reset();

    // New execution session must NOT see old session's "orig-1" status
    UniqueFd exec2 = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(exec2.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
    std::string hs2;
    EXPECT_TRUE(recv_raw_frame(exec2.get(), hs2));
    const std::string sid2 = nlohmann::json::parse(hs2).at("session_id").get<std::string>();
    EXPECT_TRUE(sid2 != sid1);

    EXPECT_TRUE(send_raw_frame(exec2.get(),
        std::string(R"({"protocol_version":1,"op":"get_status","request_id":"q-2","session_id":")") + sid2 +
        R"(","seq":1,"query_request_id":"orig-1"})"));
    std::string r_q2;
    EXPECT_TRUE(recv_raw_frame(exec2.get(), r_q2));
    EXPECT_EQ(nlohmann::json::parse(r_q2).at("query_request_status").get<std::string>(), "unknown");

    fx.server->request_shutdown();
    srv_t.join();
    return true;
}

static bool test_shutdown_cleanliness_verification_failure() {
    ServerFixture fx("oj_srv_shutclean", nullptr);
    EXPECT_TRUE(fx.server->start().ok);
    int rc = 0;
    std::thread srv_t([&]() { rc = fx.server->run(); });

    // Inject residual untracked job directory into jobs_root
    const std::string leaked = fx.jobs_root + "/job-00000000-0000-4000-8000-000000000099";
    EXPECT_TRUE(::mkdir(leaked.c_str(), 0711) == 0);

    fx.server->request_shutdown();
    srv_t.join();
    EXPECT_TRUE(rc != 0);
    EXPECT_TRUE(fx.store->cleanup_failure_exists());

    struct stat st {};
    EXPECT_TRUE(::lstat(leaked.c_str(), &st) == 0 && S_ISDIR(st.st_mode));
    return true;
}

static bool test_request_status_terminal_transitions_and_duplicates() {
    // Active run_phase cancelled -> transitions "active" -> "rejected" (never stays "active")
    ServerFixture fx("oj_srv_reqst", nullptr);
    delete fx.sandbox;
    WorkspaceConfig wcfg;
    wcfg.jobs_root = fx.jobs_root;
    wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    wcfg.expected_owner_uid = ::geteuid();
    wcfg.expected_artifact_uid = ::geteuid();
    wcfg.expected_artifact_gid = ::getegid();
    fx.sandbox = new SandboxRunner(fx.rel, wcfg, *fx.coord, *fx.cgroups, SandboxOptions{}, make_deterministic_launcher(fx, 150, false));
    delete fx.server;
    BrokerServerConfig sc;
    sc.socket_dir = fx.sock_dir;
    sc.socket_filename = "broker.sock";
    sc.authorized_peer_uid = ::geteuid();
    sc.expected_socket_dir_uid = ::geteuid();
    sc.expected_socket_dir_gid = ::getegid();
    sc.enforce_socket_gid = false;
    sc.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
    fx.server = new BrokerServer(sc, fx.rel, *fx.coord, *fx.cgroups, *fx.sandbox);
    EXPECT_TRUE(fx.server->start().ok);
    std::thread srv_t([&]() { (void)fx.server->run(); });

    UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
    std::string hs;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
    const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

    UniqueFd ctrl_fd = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(
        ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"hello","channel":"control","session_id":")") + sid + "\"}"));
    std::string hs_c;
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), hs_c));

    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"bj-1","session_id":")") + sid +
        R"(","seq":1,"language":"python","source_base64":"cHJpbnQoMSk="})"));
    std::string r_bj;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bj));
    const std::string jid = nlohmann::json::parse(r_bj).at("job_id").get<std::string>();

    // Start slow run_phase with request_id = "rp-cancel"
    EXPECT_TRUE(send_raw_frame(exec_fd.get(),
        std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"rp-cancel","session_id":")") + sid +
        R"(","seq":2,"job_id":")" + jid + R"(","phase":"execute","phase_index":0,"stdin_base64":""})"));
    std::this_thread::sleep_for(std::chrono::milliseconds(30));

    // Cancel via control channel
    EXPECT_TRUE(send_raw_frame(ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"cancel_job","request_id":"can-1","session_id":")") + sid +
        R"(","seq":1,"job_id":")" + jid + R"(","reason":"test_cancel"})"));
    std::string r_exec, r_can;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_exec));
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), r_can));
    EXPECT_TRUE(!nlohmann::json::parse(r_exec).at("ok").get<bool>());
    EXPECT_TRUE(nlohmann::json::parse(r_can).at("ok").get<bool>());

    // "rp-cancel" must have transitioned from "active" -> "rejected", NOT remain "active"
    EXPECT_TRUE(send_raw_frame(ctrl_fd.get(),
        std::string(R"({"protocol_version":1,"op":"get_status","request_id":"q-rp","session_id":")") + sid +
        R"(","seq":2,"query_request_id":"rp-cancel"})"));
    std::string r_q;
    EXPECT_TRUE(recv_raw_frame(ctrl_fd.get(), r_q));
    EXPECT_EQ(nlohmann::json::parse(r_q).at("query_request_status").get<std::string>(), "rejected");

    fx.server->request_shutdown();
    srv_t.join();
    return true;
}

static bool test_coalesced_frames_per_tick_and_backpressure_closure() {
    ServerFixture fx("oj_srv_coal", nullptr);
    EXPECT_TRUE(fx.server->start().ok);
    std::thread srv_t([&]() { (void)fx.server->run(); });

    UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
    EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
    std::string hs;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
    const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

    // Send 8 coalesced get_status frames in ONE ::send() (> kMaxFramesPerTick=4)
    std::vector<uint8_t> coalesced;
    for (uint64_t i = 1; i <= 8; ++i) {
        const std::string payload =
            std::string(R"({"protocol_version":1,"op":"get_status","request_id":"coal-)").append(std::to_string(i))
                .append(R"(","session_id":")").append(sid).append(R"(","seq":)").append(std::to_string(i)).append("}");
        std::vector<uint8_t> frame;
        EXPECT_TRUE(encode_frame(payload, frame));
        coalesced.insert(coalesced.end(), frame.begin(), frame.end());
    }
    size_t sent_off = 0;
    while (sent_off < coalesced.size()) {
        const ssize_t n = ::send(exec_fd.get(), coalesced.data() + sent_off, coalesced.size() - sent_off, 0);
        EXPECT_TRUE(n > 0);
        sent_off += static_cast<size_t>(n);
    }

    IpcFrameReader reader;
    for (int i = 0; i < 8; ++i) {
        std::string r;
        EXPECT_TRUE(reader.read_frame(exec_fd.get(), r) == IpcErrorCode::None);
        EXPECT_TRUE(nlohmann::json::parse(r).at("ok").get<bool>());
    }

    // Abrupt close of execution socket cleans up cleanly
    exec_fd.reset();
    std::this_thread::sleep_for(std::chrono::milliseconds(40));
    EXPECT_EQ(fx.server->active_connection_count(), 0u);

    fx.server->request_shutdown();
    srv_t.join();
    return true;
}

static bool test_compilation_telemetry_oom_vs_output_overflow() {
    // 1. Compilation output overflow -> CompilationResourceLimitExceeded with output_truncated=true, oom_killed=false
    {
        ServerFixture fx("oj_srv_comp_out", nullptr);
        delete fx.sandbox;
        WorkspaceConfig wcfg;
        wcfg.jobs_root = fx.jobs_root;
        wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        wcfg.expected_owner_uid = ::geteuid();
        wcfg.expected_artifact_uid = ::geteuid();
        wcfg.expected_artifact_gid = ::getegid();
        ProcessLauncherFn out_launcher = [&](const ProcessConfig& cfg) -> ProcessResult {
            ProcessResult r;
            r.started = true;
            r.exited = true;
            r.terminated_and_reaped = true;
            r.signal_num = 9;
            r.signal_name = "SIGKILL";
            r.output_limit_exceeded = true;
            r.stdout_bytes = "overflow";
            r.duration_ms = 12;
            const std::string phase_path = fx.cgroups->active_phase_path();
            const auto lim = fx.cgroups->active_phase_limits();
            if (lim.has_value()) fx.cg.simulate_leaf(phase_path, 51300, *lim);
            std::string ec, em;
            if (cfg.sync_callbacks.on_pre_exec(51300, ec, em)) {
                r.execution_authorized = true;
                fx.cg.dirs[phase_path + "/NSJAIL.51300"].files["cgroup.procs"] = "";
                if (cfg.sync_callbacks.on_post_exit_before_rmdir) {
                    (void)cfg.sync_callbacks.on_post_exit_before_rmdir(ec, em);
                }
            }
            return r;
        };
        fx.sandbox = new SandboxRunner(fx.rel, wcfg, *fx.coord, *fx.cgroups, SandboxOptions{}, out_launcher);
        delete fx.server;
        BrokerServerConfig sc;
        sc.socket_dir = fx.sock_dir;
        sc.socket_filename = "broker.sock";
        sc.authorized_peer_uid = ::geteuid();
        sc.expected_socket_dir_uid = ::geteuid();
        sc.expected_socket_dir_gid = ::getegid();
        sc.enforce_socket_gid = false;
        sc.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        fx.server = new BrokerServer(sc, fx.rel, *fx.coord, *fx.cgroups, *fx.sandbox);
        EXPECT_TRUE(fx.server->start().ok);
        std::thread srv_t([&]() { (void)fx.server->run(); });

        UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        std::string hs;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
        const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"bj-co","session_id":")") + sid +
            R"(","seq":1,"language":"cpp","source_base64":"aW50IG1haW4oKXtyZXR1cm4gMDt9"})"));
        std::string r_bj;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bj));
        const std::string jid = nlohmann::json::parse(r_bj).at("job_id").get<std::string>();

        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"rp-co","session_id":")") + sid +
            R"(","seq":2,"job_id":")" + jid + R"(","phase":"compile","max_output_bytes":1024})"));
        std::string r_co;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_co));
        const auto j_co = nlohmann::json::parse(r_co);
        EXPECT_TRUE(j_co.at("ok").get<bool>());
        EXPECT_EQ(j_co.at("status").get<std::string>(), "CompilationResourceLimitExceeded");
        EXPECT_TRUE(j_co.at("output_truncated").get<bool>());
        EXPECT_TRUE(!j_co.at("oom_killed").get<bool>());
        EXPECT_TRUE(!j_co.at("timed_out").get<bool>());

        fx.server->request_shutdown();
        srv_t.join();
    }

    // 2. Compilation SandboxLocalOom -> CompilationResourceLimitExceeded with oom_killed=true, output_truncated=false
    {
        ServerFixture fx("oj_srv_comp_oom", nullptr);
        delete fx.sandbox;
        WorkspaceConfig wcfg;
        wcfg.jobs_root = fx.jobs_root;
        wcfg.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        wcfg.expected_owner_uid = ::geteuid();
        wcfg.expected_artifact_uid = ::geteuid();
        wcfg.expected_artifact_gid = ::getegid();
        ProcessLauncherFn oom_launcher = [&](const ProcessConfig& cfg) -> ProcessResult {
            ProcessResult r;
            r.started = true;
            r.exited = true;
            r.terminated_and_reaped = true;
            r.signal_num = 9;  // SIGKILL
            r.signal_name = "SIGKILL";
            r.duration_ms = 25;
            const std::string phase_path = fx.cgroups->active_phase_path();
            const auto lim = fx.cgroups->active_phase_limits();
            if (lim.has_value()) fx.cg.simulate_leaf(phase_path, 51301, *lim);
            std::string ec, em;
            if (cfg.sync_callbacks.on_pre_exec(51301, ec, em)) {
                r.execution_authorized = true;
                const std::string leaf = phase_path + "/NSJAIL.51301";
                fx.cg.dirs[leaf].files["memory.events.local"] =
                    "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
                fx.cg.dirs[leaf].files["memory.events"] =
                    "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
                fx.cg.dirs[phase_path].files["memory.events"] =
                    "low 0\nhigh 0\nmax 1\noom 1\noom_kill 1\noom_group_kill 0\n";
                fx.cg.dirs[phase_path + "/NSJAIL.51301"].files["cgroup.procs"] = "";
                if (cfg.sync_callbacks.on_post_exit_before_rmdir) {
                    (void)cfg.sync_callbacks.on_post_exit_before_rmdir(ec, em);
                }
            }
            return r;
        };
        fx.sandbox = new SandboxRunner(fx.rel, wcfg, *fx.coord, *fx.cgroups, SandboxOptions{}, oom_launcher);
        delete fx.server;
        BrokerServerConfig sc;
        sc.socket_dir = fx.sock_dir;
        sc.socket_filename = "broker.sock";
        sc.authorized_peer_uid = ::geteuid();
        sc.expected_socket_dir_uid = ::geteuid();
        sc.expected_socket_dir_gid = ::getegid();
        sc.enforce_socket_gid = false;
        sc.ancestor_policy = AncestorWritablePolicy::AllowStickyTestTmp;
        fx.server = new BrokerServer(sc, fx.rel, *fx.coord, *fx.cgroups, *fx.sandbox);
        EXPECT_TRUE(fx.server->start().ok);
        std::thread srv_t([&]() { (void)fx.server->run(); });

        UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
        EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
        std::string hs;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
        const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"begin_job","request_id":"bj-oom","session_id":")") + sid +
            R"(","seq":1,"language":"cpp","source_base64":"aW50IG1haW4oKXtyZXR1cm4gMDt9"})"));
        std::string r_bj;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_bj));
        const std::string jid = nlohmann::json::parse(r_bj).at("job_id").get<std::string>();

        EXPECT_TRUE(send_raw_frame(exec_fd.get(),
            std::string(R"({"protocol_version":1,"op":"run_phase","request_id":"rp-oom","session_id":")") + sid +
            R"(","seq":2,"job_id":")" + jid + R"(","phase":"compile","max_output_bytes":1024})"));
        std::string r_oom;
        EXPECT_TRUE(recv_raw_frame(exec_fd.get(), r_oom));
        const auto j_oom = nlohmann::json::parse(r_oom);
        EXPECT_TRUE(j_oom.at("ok").get<bool>());
        EXPECT_EQ(j_oom.at("status").get<std::string>(), "CompilationResourceLimitExceeded");
        EXPECT_TRUE(j_oom.at("oom_killed").get<bool>());
        EXPECT_TRUE(!j_oom.at("output_truncated").get<bool>());
        EXPECT_TRUE(!j_oom.at("timed_out").get<bool>());

        fx.server->request_shutdown();
        srv_t.join();
    }
    return true;
}

static bool test_poll_once_single_read_per_tick_and_stale_event_fence() {
    ServerFixture fx("oj_srv_tick", nullptr);
    EXPECT_TRUE(fx.server->start().ok);

    UniqueFd exec_fd = connect_unix_client(fx.server->socket_path());
    for (int i = 0; i < 10 && fx.server->active_connection_count() == 0; ++i) {
        (void)fx.server->poll_once(10);
    }
    EXPECT_TRUE(send_raw_frame(exec_fd.get(), R"({"protocol_version":1,"op":"hello","channel":"execution"})"));
    for (int i = 0; i < 10; ++i) {
        (void)fx.server->poll_once(10);
    }
    std::string hs;
    EXPECT_TRUE(recv_raw_frame(exec_fd.get(), hs));
    const std::string sid = nlohmann::json::parse(hs).at("session_id").get<std::string>();

    // Send 8 coalesced get_status frames in one write
    std::vector<uint8_t> coalesced;
    for (uint64_t i = 1; i <= 8; ++i) {
        const std::string payload =
            std::string(R"({"protocol_version":1,"op":"get_status","request_id":"tick-)").append(std::to_string(i))
                .append(R"(","session_id":")").append(sid).append(R"(","seq":)").append(std::to_string(i)).append("}");
        std::vector<uint8_t> frame;
        EXPECT_TRUE(encode_frame(payload, frame));
        coalesced.insert(coalesced.end(), frame.begin(), frame.end());
    }
    size_t sent_off = 0;
    while (sent_off < coalesced.size()) {
        const ssize_t n = ::send(exec_fd.get(), coalesced.data() + sent_off, coalesced.size() - sent_off, 0);
        EXPECT_TRUE(n > 0);
        sent_off += static_cast<size_t>(n);
    }

    // Single poll_once() must dispatch at most kMaxFramesPerTick (4), NOT all 8!
    (void)fx.server->poll_once(20);
    IpcFrameReader reader;
    for (int i = 0; i < 4; ++i) {
        std::string r;
        EXPECT_TRUE(reader.read_frame(exec_fd.get(), r, 200, 200) == IpcErrorCode::None);
    }
    // 5th frame must NOT be readable yet before the next poll_once()!
    {
        pollfd pfd{exec_fd.get(), POLLIN, 0};
        EXPECT_EQ(::poll(&pfd, 1, 20), 0);
    }

    // Second poll_once() drains the remaining 4 buffered frames
    (void)fx.server->poll_once(20);
    for (int i = 0; i < 4; ++i) {
        std::string r;
        EXPECT_TRUE(reader.read_frame(exec_fd.get(), r, 200, 200) == IpcErrorCode::None);
    }

    exec_fd.reset();
    fx.server->request_shutdown();
    return true;
}

int main(int argc, char** argv) {
    if (argc == 3 && std::string(argv[1]) == "--serve-interop") {
        return run_interop_server_mode(argv[2]);
    }
    std::cout << "Running Phase 11.1.7C.4 Native IPC Server Tests..." << std::endl;
    if (!test_auth_connections_and_unsafe_socket_paths()) return 1;
    if (!test_handshake_validation_and_control_reconnect()) return 1;
    if (!test_full_compile_execute_lifecycle_and_control_responsiveness()) return 1;
    if (!test_owner_disconnect_and_cleanup_failure_dirty_state()) return 1;
    if (!test_socket_ownership_and_unsafe_survival()) return 1;
    if (!test_bounded_ipc_and_oversized_hello()) return 1;
    if (!test_session_invalidation_and_duplicate_status()) return 1;
    if (!test_shutdown_cleanliness_verification_failure()) return 1;
    if (!test_request_status_terminal_transitions_and_duplicates()) return 1;
    if (!test_coalesced_frames_per_tick_and_backpressure_closure()) return 1;
    if (!test_compilation_telemetry_oom_vs_output_overflow()) return 1;
    if (!test_poll_once_single_read_per_tick_and_stale_event_fence()) return 1;
    std::cout << "All Phase 11.1.7C.4 Native IPC Server Tests PASSED." << std::endl;
    return 0;
}
