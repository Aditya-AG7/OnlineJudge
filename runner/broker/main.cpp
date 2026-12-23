#include "cgroups.hpp"
#include "lifecycle.hpp"
#include "limits.hpp"
#include "release.hpp"
#include "sandbox.hpp"
#include "server.hpp"
#include "state.hpp"
#include "unique_fd.hpp"
#include "workspace.hpp"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <unistd.h>

#include <cstring>
#include <iostream>
#include <string>

namespace {

int g_sig_write_fd = -1;

void on_termination_signal(int) {
    if (g_sig_write_fd >= 0) {
        const char b = 'S';
        const ssize_t wr = ::write(g_sig_write_fd, &b, 1);
        (void)wr;
    }
}

void print_usage() {
    std::cerr << "Usage: oj-broker [--release-root <dir> --release-id <id> | --release-symlink <path>]\n"
              << "                 [--state-root <dir>] [--jobs-root <dir>]\n"
              << "                 [--socket-dir <dir>] [--socket-name <name>]\n"
              << "                 [--runner-user <name>] [--broker-user <name>]\n"
              << "                 [--profile <azure-small>]\n"
              << "                 [--diagnostic-cgroup-slice <oj_compat_...slice>\n"
              << "                  --diagnostic-broker-service <oj-compat-...service>\n"
              << "                  --diagnostic-runner-service <oj-compat-...service>]\n"
              << "                 [--init-state [--use-current-euid] [--allow-test-tmp]]\n"
              << "                 [--verify-clean-state [--use-current-euid] [--allow-test-tmp]]\n"
              << "                 [--verify-release]\n";
}

}  // namespace

int main(int argc, char** argv) {
    std::string release_root = oj::broker::kProductionReleasesRoot;
    std::string release_id;
    std::string release_symlink = "/opt/onlinejudge/current";
    std::string state_root = oj::broker::kProductionStateRoot;
    std::string jobs_root = oj::broker::kProductionJobsRoot;
    std::string socket_dir = "/run/onlinejudge-broker";
    std::string socket_name = "broker.sock";
    std::string runner_user = "oj-runner";
    std::string broker_user = "oj-broker";
    std::string profile = "azure-small";
    std::string diag_slice;
    std::string diag_broker_svc;
    std::string diag_runner_svc;
    bool init_state_only = false;
    bool verify_clean_state_only = false;
    bool verify_release_only = false;
    bool use_current_euid = false;
    bool allow_test_tmp = false;

    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        auto need_val = [&](std::string& dst) -> bool {
            if (i + 1 >= argc) {
                std::cerr << "Missing argument for " << arg << std::endl;
                return false;
            }
            dst = argv[++i];
            return true;
        };
        if (arg == "--release-root") {
            if (!need_val(release_root)) return 2;
        } else if (arg == "--release-id") {
            if (!need_val(release_id)) return 2;
        } else if (arg == "--release-symlink") {
            if (!need_val(release_symlink)) return 2;
        } else if (arg == "--state-root") {
            if (!need_val(state_root)) return 2;
        } else if (arg == "--jobs-root") {
            if (!need_val(jobs_root)) return 2;
        } else if (arg == "--socket-dir") {
            if (!need_val(socket_dir)) return 2;
        } else if (arg == "--socket-name") {
            if (!need_val(socket_name)) return 2;
        } else if (arg == "--runner-user") {
            if (!need_val(runner_user)) return 2;
        } else if (arg == "--broker-user") {
            if (!need_val(broker_user)) return 2;
        } else if (arg == "--profile") {
            if (!need_val(profile)) return 2;
        } else if (arg == "--diagnostic-cgroup-slice") {
            if (!need_val(diag_slice)) return 2;
        } else if (arg == "--diagnostic-broker-service") {
            if (!need_val(diag_broker_svc)) return 2;
        } else if (arg == "--diagnostic-runner-service") {
            if (!need_val(diag_runner_svc)) return 2;
        } else if (arg == "--init-state") {
            init_state_only = true;
        } else if (arg == "--verify-clean-state") {
            verify_clean_state_only = true;
        } else if (arg == "--verify-release") {
            verify_release_only = true;
        } else if (arg == "--use-current-euid") {
            use_current_euid = true;
        } else if (arg == "--allow-test-tmp") {
            allow_test_tmp = true;
        } else if (arg == "--help" || arg == "-h") {
            print_usage();
            return 0;
        } else {
            std::cerr << "Unknown option: " << arg << std::endl;
            return 2;
        }
    }

    const int mode_count = (init_state_only ? 1 : 0) +
                           (verify_clean_state_only ? 1 : 0) +
                           (verify_release_only ? 1 : 0);
    if (mode_count > 1) {
        std::cerr << "Cannot combine --init-state, --verify-clean-state, and --verify-release" << std::endl;
        return 2;
    }

    const bool any_diag = !diag_slice.empty() || !diag_broker_svc.empty() || !diag_runner_svc.empty();
    const bool all_diag = !diag_slice.empty() && !diag_broker_svc.empty() && !diag_runner_svc.empty();
    if (any_diag && !all_diag) {
        std::cerr << "All three --diagnostic-cgroup-slice, --diagnostic-broker-service, and "
                  << "--diagnostic-runner-service must be provided together" << std::endl;
        return 2;
    }
    if (verify_release_only && (use_current_euid || allow_test_tmp || any_diag)) {
        std::cerr << "--verify-release cannot be combined with --use-current-euid, --allow-test-tmp, or --diagnostic-*" << std::endl;
        return 2;
    }

    const auto prof_opt = oj::broker::parse_resource_profile(profile);
    if (!prof_opt.has_value() || !oj::broker::is_production_supported_profile(*prof_opt)) {
        std::cerr << "Unsupported production resource profile: " << profile << std::endl;
        return 1;
    }

    if (verify_release_only) {
        oj::broker::ReleaseVerifyOptions rel_opts;
        rel_opts.ancestor_policy = oj::broker::AncestorWritablePolicy::StrictRootOnly;
        rel_opts.expected_owner_uid = 0;
        rel_opts.require_broker_binary = true;

        oj::broker::PinnedRelease pinned_release;
        const oj::broker::ReleaseResult rel_res = release_id.empty()
            ? oj::broker::resolve_symlink_and_pin_release_once(release_symlink, release_root, rel_opts, pinned_release)
            : oj::broker::verify_and_pin_release(release_root, release_id, rel_opts, pinned_release);
        if (!rel_res.ok) {
            std::cerr << "Release verification failed [" << rel_res.error_code << "]: "
                      << rel_res.error_message << std::endl;
            return 1;
        }
        std::cout << "Verified immutable release: " << pinned_release.release_id
                  << " (" << pinned_release.canonical_path << ")" << std::endl;
        return 0;
    }

    if (init_state_only || verify_clean_state_only) {
        uid_t target_uid = ::geteuid();
        if (!use_current_euid) {
            gid_t target_gid = 0;
            std::string acct_err;
            if (!oj::broker::resolve_account_uid_gid(broker_user, target_uid, target_gid, acct_err)) {
                std::cerr << acct_err << std::endl;
                return 1;
            }
        }
        oj::broker::StateConfig st_cfg;
        st_cfg.state_root = state_root;
        st_cfg.profile = profile;
        st_cfg.ancestor_policy = allow_test_tmp
            ? oj::broker::AncestorWritablePolicy::AllowStickyTestTmp
            : oj::broker::AncestorWritablePolicy::StrictRootOnly;
        st_cfg.expected_uid = target_uid;
        st_cfg.use_current_euid = use_current_euid;

        if (init_state_only) {
            const oj::broker::StateResult init_res = oj::broker::initialize_state_root(st_cfg);
            if (!init_res.ok) {
                std::cerr << "Offline state initialization failed [" << init_res.error_code << "]: "
                          << init_res.error_message << std::endl;
                return 1;
            }
            std::cout << "Initialized broker state root cleanly: " << state_root << std::endl;
            return 0;
        }

        const oj::broker::StateResult ver_res = oj::broker::verify_state_root_clean_readonly(st_cfg);
        if (!ver_res.ok) {
            std::cerr << "Offline clean-state verification failed [" << ver_res.error_code << "]: "
                      << ver_res.error_message << std::endl;
            return 1;
        }
        std::cout << "Verified clean broker state root: " << state_root << std::endl;
        return 0;
    }

    uid_t runner_uid = 0;
    gid_t runner_gid = 0;
    std::string acct_err;
    if (!oj::broker::resolve_account_uid_gid(runner_user, runner_uid, runner_gid, acct_err)) {
        std::cerr << acct_err << std::endl;
        return 1;
    }

    uid_t broker_uid = 0;
    gid_t broker_gid = 0;
    if (!oj::broker::resolve_account_uid_gid(broker_user, broker_uid, broker_gid, acct_err)) {
        std::cerr << acct_err << std::endl;
        return 1;
    }

    // 1. Pin immutable release once (never re-resolving current symlink during per-job phases)
    oj::broker::ReleaseVerifyOptions rel_opts;
    rel_opts.ancestor_policy = oj::broker::AncestorWritablePolicy::StrictRootOnly;
    rel_opts.expected_owner_uid = 0;
    rel_opts.require_broker_binary = true;

    oj::broker::PinnedRelease pinned_release;
    oj::broker::ReleaseResult rel_res = release_id.empty()
        ? oj::broker::resolve_symlink_and_pin_release_once(release_symlink, release_root, rel_opts, pinned_release)
        : oj::broker::verify_and_pin_release(release_root, release_id, rel_opts, pinned_release);
    if (!rel_res.ok) {
        std::cerr << "Release verification failed [" << rel_res.error_code << "]: "
                  << rel_res.error_message << std::endl;
        return 1;
    }

    // 2. Configure workspace & cgroup manager; acquire authoritative broker state lock BEFORE
    //    mutable cgroup initialization so a competing broker cannot alter an owned hierarchy.
    oj::broker::WorkspaceConfig ws_cfg;
    ws_cfg.jobs_root = jobs_root;
    ws_cfg.ancestor_policy = oj::broker::AncestorWritablePolicy::StrictRootOnly;
    ws_cfg.expected_owner_uid = broker_uid;
    ws_cfg.expected_artifact_uid = 65534;
    ws_cfg.expected_artifact_gid = 65534;

    oj::broker::DelegatedCgroupConfig cg_cfg;
    cg_cfg.profile_name = profile;
    cg_cfg.allow_startup_without_runner_scope = true;
    cg_cfg.expected_broker_uid = broker_uid;
    cg_cfg.use_current_euid = false;
    cg_cfg.ancestor_policy = oj::broker::AncestorWritablePolicy::StrictRootOnly;
    if (all_diag) {
        std::string diag_err;
        if (!oj::broker::configure_diagnostic_cgroup_hierarchy(
                cg_cfg, diag_slice, diag_broker_svc, diag_runner_svc, diag_err)) {
            std::cerr << "Invalid diagnostic cgroup hierarchy: " << diag_err << std::endl;
            return 1;
        }
    }

    oj::broker::CgroupManager cgroups(cg_cfg, oj::broker::default_cgroup_ops(cg_cfg));

    // 3. Startup persistent state inspection, resource cleanliness verification, & durable OPEN publication
    oj::broker::StateConfig st_cfg;
    st_cfg.state_root = state_root;
    st_cfg.profile = profile;
    st_cfg.ancestor_policy = oj::broker::AncestorWritablePolicy::StrictRootOnly;
    st_cfg.expected_uid = broker_uid;
    st_cfg.use_current_euid = false;

    oj::broker::BrokerStateStore store(st_cfg);
    const oj::broker::StateResult st_res = store.startup([&](std::string& reason) {
        const oj::broker::WorkspaceResult ws_clean = oj::broker::verify_jobs_root_clean(ws_cfg);
        if (!ws_clean.ok) {
            reason = ws_clean.error_message;
            return false;
        }
        const oj::broker::CgroupResult cg_init = cgroups.initialize_hierarchy(true);
        if (!cg_init.ok) {
            reason = "Cgroup initialization failed [" + cg_init.error_code + "]: " + cg_init.error_message;
            return false;
        }
        const oj::broker::CgroupResult cg_clean = cgroups.verify_clean_state();
        if (!cg_clean.ok) {
            reason = cg_clean.error_message;
            return false;
        }
        return true;
    });
    if (!st_res.ok) {
        std::cerr << "Broker state/resource startup failed [" << st_res.error_code << "]: "
                  << st_res.error_message << std::endl;
        return 1;
    }

    // 4. Signal self-pipe for SIGTERM / SIGINT graceful shutdown
    int sig_fds[2] = {-1, -1};
    if (::pipe2(sig_fds, O_CLOEXEC | O_NONBLOCK) != 0) {
        std::cerr << "Failed creating signal pipe: " << std::strerror(errno) << std::endl;
        return 1;
    }
    oj::broker::UniqueFd sig_r(sig_fds[0]);
    oj::broker::UniqueFd sig_w(sig_fds[1]);
    g_sig_write_fd = sig_w.get();

    struct sigaction sa {};
    sa.sa_handler = on_termination_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESTART;
    (void)::sigaction(SIGTERM, &sa, nullptr);
    (void)::sigaction(SIGINT, &sa, nullptr);

    oj::broker::LifecycleMachine lifecycle;
    oj::broker::BrokerAdmissionCoordinator coordinator(lifecycle, store);
    oj::broker::SandboxOptions sbx_opts;
    sbx_opts.profile_name = profile;
    sbx_opts.require_race_free_sync = true;
    sbx_opts.diagnostic_nsjail_logging = all_diag;

    oj::broker::SandboxRunner sandbox(pinned_release, ws_cfg, coordinator, cgroups, sbx_opts);

    // 5. Start authenticated IPC server
    oj::broker::BrokerServerConfig srv_cfg;
    srv_cfg.socket_dir = socket_dir;
    srv_cfg.socket_filename = socket_name;
    srv_cfg.authorized_peer_uid = runner_uid;
    srv_cfg.expected_socket_dir_uid = broker_uid;
    srv_cfg.expected_socket_dir_gid = runner_gid;
    srv_cfg.socket_dir_mode = 0750;
    srv_cfg.socket_mode = 0660;
    srv_cfg.enforce_socket_gid = true;
    srv_cfg.ancestor_policy = oj::broker::AncestorWritablePolicy::StrictRootOnly;
    srv_cfg.signal_read_fd = sig_r.get();

    oj::broker::BrokerServer server(srv_cfg, pinned_release, coordinator, cgroups, sandbox);
    const oj::broker::ServerStartResult start_res = server.start();
    if (!start_res.ok) {
        std::cerr << "IPC server startup failed [" << start_res.error_code << "]: "
                  << start_res.error_message << std::endl;
        (void)coordinator.graceful_shutdown();
        return 1;
    }

    (void)oj::broker::send_systemd_notify("READY=1\nSTATUS=Listening on authenticated IPC socket\n");
    const int rc = server.run();
    (void)oj::broker::send_systemd_notify("STOPPING=1\n");
    g_sig_write_fd = -1;
    return rc;
}
