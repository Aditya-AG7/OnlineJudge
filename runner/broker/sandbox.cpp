#include "sandbox.hpp"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <cstring>

namespace oj::broker {

namespace {

bool is_safe_cgroup_phase_path(const std::string& full_path, std::string& out_relative) {
    static constexpr std::string_view kPrefix = "/sys/fs/cgroup/";
    if (full_path.size() <= kPrefix.size()) {
        return false;
    }
    if (full_path.compare(0, kPrefix.size(), kPrefix.data(), kPrefix.size()) != 0) {
        return false;
    }
    if (full_path.find('\0') != std::string::npos ||
        full_path.find("..") != std::string::npos ||
        full_path.find(' ') != std::string::npos ||
        full_path.find('\t') != std::string::npos) {
        return false;
    }
    out_relative = full_path.substr(kPrefix.size());
    return !out_relative.empty() && out_relative.front() != '/' && out_relative.back() != '/';
}

std::string join_clean_path(const std::string& base, const std::string& rel) {
    if (base.empty()) {
        return rel;
    }
    if (base.back() == '/') {
        return base + rel;
    }
    return base + "/" + rel;
}

std::string read_bounded_nsjail_diag_log(const JobWorkspaceRecord& workspace) {
    if (!workspace.meta_dir.valid()) {
        return "";
    }
    const int fd = ::openat(
        workspace.meta_dir.fd.get(),
        "nsjail-phase.log",
        O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        return "";
    }
    UniqueFd ufd(fd);
    struct stat st {};
    if (::fstat(ufd.get(), &st) != 0 || !S_ISREG(st.st_mode)) {
        return "";
    }
    constexpr size_t kMaxDiagLogRead = 1024u;
    std::string raw;
    raw.resize(kMaxDiagLogRead);
    size_t total = 0;
    while (total < kMaxDiagLogRead) {
        const ssize_t n = ::read(ufd.get(), &raw[total], kMaxDiagLogRead - total);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        total += static_cast<size_t>(n);
    }
    raw.resize(total);
    std::string clean;
    clean.reserve(raw.size());
    bool prev_space = false;
    for (unsigned char ch : raw) {
        if (ch == '\n' || ch == '\r' || ch == '\t' || ch < 0x20 || ch >= 0x7f) {
            if (!prev_space && !clean.empty()) {
                clean.push_back(' ');
                prev_space = true;
            }
        } else {
            clean.push_back(static_cast<char>(ch));
            prev_space = (ch == ' ');
        }
    }
    while (!clean.empty() && clean.back() == ' ') {
        clean.pop_back();
    }
    return clean;
}

}  // namespace

NsjailArgsResult build_nsjail_args(
    const PinnedRelease& release,
    const WorkspaceConfig& ws_config,
    const JobWorkspaceRecord& workspace,
    const std::string& phase_cgroup_path,
    const NativeLanguageSpec& spec,
    const PhaseResourceLimits& limits,
    RunPhaseKind phase,
    bool include_broker_sync_fds,
    bool diagnostic_nsjail_logging) {
    NsjailArgsResult out;

    if (!release.valid() || release.canonical_path.empty()) {
        out.error_code = "ERR_INVALID_RELEASE";
        out.error_message = "PinnedRelease is invalid";
        return out;
    }
    if (!workspace.is_fully_initialized() || !is_valid_broker_job_id(workspace.job_id)) {
        out.error_code = "ERR_INVALID_WORKSPACE";
        out.error_message = "JobWorkspaceRecord is not initialized";
        return out;
    }
    if (workspace.language != spec.language) {
        out.error_code = "ERR_LANGUAGE_MISMATCH";
        out.error_message = "Workspace language does not match NativeLanguageSpec";
        return out;
    }
    if (phase == RunPhaseKind::Compile && (!spec.requires_compile || spec.compile_command.empty())) {
        out.error_code = "ERR_INVALID_PHASE";
        out.error_message = "Language does not support compile phase";
        return out;
    }
    if (phase == RunPhaseKind::Execute && spec.execute_command.empty()) {
        out.error_code = "ERR_INVALID_PHASE";
        out.error_message = "Language execute_command is empty";
        return out;
    }
    if (limits.memory_bytes == 0 || limits.pids_max == 0 || limits.cpu_ms_per_sec == 0 ||
        limits.rlimit_as_mb == 0 || limits.rlimit_fsize_mb == 0 || limits.rlimit_stack_mb == 0 ||
        limits.nsjail_time_limit_sec == 0) {
        out.error_code = "ERR_INVALID_LIMIT";
        out.error_message = "PhaseResourceLimits contains invalid zero limit";
        return out;
    }

    std::string rel_cg;
    if (!is_safe_cgroup_phase_path(phase_cgroup_path, rel_cg)) {
        out.error_code = "ERR_INVALID_CGROUP_PATH";
        out.error_message = "Phase cgroup path failed containment validation";
        return out;
    }

    const std::string policy_key = (phase == RunPhaseKind::Compile) ? "compile" : spec.language;
    const auto pol_it = release.seccomp_policies.find(policy_key);
    if (pol_it == release.seccomp_policies.end() || pol_it->second.empty()) {
        out.error_code = "ERR_MISSING_SECCOMP_POLICY";
        out.error_message = "Missing pinned seccomp policy for phase";
        return out;
    }

    const std::string rootfs_dir = join_clean_path(release.canonical_path, "rootfs/" + spec.language);
    const std::string toolchain_dir = join_clean_path(release.canonical_path, "toolchains/" + spec.language);
    const std::string job_dir_path = join_clean_path(ws_config.jobs_root, workspace.job_id);
    const std::string src_dir_path = join_clean_path(job_dir_path, "src");
    const std::string build_dir_path = join_clean_path(job_dir_path, "build");

    std::vector<std::string> argv;
    argv.reserve(62);
    argv.push_back("nsjail");
    if (diagnostic_nsjail_logging) {
        argv.push_back("--quiet");
        argv.push_back("--log");
        argv.push_back(join_clean_path(job_dir_path, "meta/nsjail-phase.log"));
    } else {
        argv.push_back("--really_quiet");
    }
    argv.push_back("--mode");
    argv.push_back("o");
    argv.push_back("--disable_proc");
    argv.push_back("--iface_no_lo");
    argv.push_back("--user");
    argv.push_back("65534:65534:1");
    argv.push_back("--group");
    argv.push_back("65534:65534:1");
    argv.push_back("--chroot");
    argv.push_back(rootfs_dir);
    argv.push_back("--cwd");
    argv.push_back("/sandbox");

    argv.push_back("--use_cgroupv2");
    argv.push_back("--cgroupv2_mount");
    argv.push_back(phase_cgroup_path);
    argv.push_back("--cgroup_mem_max");
    argv.push_back(std::to_string(limits.memory_bytes));
    argv.push_back("--cgroup_mem_swap_max");
    argv.push_back("0");
    argv.push_back("--cgroup_pids_max");
    argv.push_back(std::to_string(limits.pids_max));
    argv.push_back("--cgroup_cpu_ms_per_sec");
    argv.push_back(std::to_string(limits.cpu_ms_per_sec));

    argv.push_back("--rlimit_as");
    argv.push_back(std::to_string(limits.rlimit_as_mb));
    argv.push_back("--rlimit_fsize");
    argv.push_back(std::to_string(limits.rlimit_fsize_mb));
    argv.push_back("--rlimit_stack");
    argv.push_back(std::to_string(limits.rlimit_stack_mb));
    argv.push_back("--rlimit_nofile");
    argv.push_back("256");
    argv.push_back("--time_limit");
    argv.push_back(std::to_string(limits.nsjail_time_limit_sec));

    argv.push_back("--seccomp_string");
    argv.push_back(pol_it->second);

    argv.push_back("--env");
    argv.push_back("PATH=/opt/toolchain/bin:/usr/bin:/bin");
    argv.push_back("--env");
    argv.push_back("TMPDIR=/sandbox/tmp");
    argv.push_back("--env");
    argv.push_back("TEMP=/sandbox/tmp");
    argv.push_back("--env");
    argv.push_back("TMP=/sandbox/tmp");
    argv.push_back("--env");
    argv.push_back("HOME=/sandbox/tmp");
    if (spec.language == "java") {
        argv.push_back("--env");
        argv.push_back("LD_LIBRARY_PATH=/opt/toolchain/lib");
    }

    argv.push_back("--bindmount");
    argv.push_back("/dev/null:/dev/null");
    argv.push_back("--bindmount");
    argv.push_back("/dev/zero:/dev/zero");
    argv.push_back("--bindmount_ro");
    argv.push_back("/dev/urandom:/dev/urandom");
    argv.push_back("--bindmount_ro");
    argv.push_back(toolchain_dir + ":/opt/toolchain");
    argv.push_back("--bindmount_ro");
    argv.push_back(src_dir_path + ":/sandbox/src");
    argv.push_back("--tmpfsmount");
    argv.push_back("/sandbox/tmp");

    if (phase == RunPhaseKind::Compile) {
        argv.push_back("--bindmount");
        argv.push_back(build_dir_path + ":/sandbox/build");
    } else if (spec.execute_build_mode == "ro") {
        argv.push_back("--bindmount_ro");
        argv.push_back(build_dir_path + ":/sandbox/build");
    }

    if (include_broker_sync_fds) {
        argv.push_back("--broker_sync_fds");
        argv.push_back("4:5");
    }

    argv.push_back("--");
    const std::vector<std::string>& cmd =
        (phase == RunPhaseKind::Compile) ? spec.compile_command : spec.execute_command;
    for (const auto& token : cmd) {
        argv.push_back(token);
    }

    out.ok = true;
    out.argv = std::move(argv);
    out.envp = {"PATH=/usr/bin:/bin"};
    return out;
}

SandboxRunner::SandboxRunner(
    const PinnedRelease& release,
    const WorkspaceConfig& ws_config,
    BrokerAdmissionCoordinator& coordinator,
    CgroupManager& cgroups,
    SandboxOptions options,
    ProcessLauncherFn launcher)
    : release_(release),
      ws_config_(std::move(ws_config)),
      coordinator_(coordinator),
      cgroups_(cgroups),
      options_(std::move(options)),
      launcher_(launcher ? std::move(launcher) : ProcessLauncherFn(run_supervised_process)) {}

AdmissionOutcome SandboxRunner::admit_job(
    const std::string& language,
    ExecutionLimitOverrides overrides,
    std::string_view source_bytes,
    JobWorkspaceRecord& out_workspace,
    bool& out_requires_compile,
    WorkspaceSetupFaultStage injected_ws_fault) {
    out_workspace = JobWorkspaceRecord{};
    out_requires_compile = false;

    const auto profile = parse_resource_profile(options_.profile_name);
    if (!profile.has_value() || !is_production_supported_profile(*profile)) {
        AdmissionOutcome fail;
        fail.error_code = "ERR_UNSUPPORTED_PROFILE";
        fail.error_message = "Unsupported production resource profile";
        return fail;
    }

    const auto spec_opt = language_spec_for_profile(*profile, language);
    if (!spec_opt.has_value()) {
        AdmissionOutcome fail;
        fail.error_code = "ERR_UNSUPPORTED_LANGUAGE";
        fail.error_message = "Unsupported language for profile";
        return fail;
    }

    // Validate execution overrides against azure-small ceiling up front.
    PhaseResourceLimits exec_limits;
    std::string lim_ec, lim_em;
    if (!resolve_effective_execution_limits(options_.profile_name, language, overrides, exec_limits, lim_ec, lim_em)) {
        AdmissionOutcome fail;
        fail.error_code = lim_ec;
        fail.error_message = lim_em;
        return fail;
    }

    out_requires_compile = spec_opt->requires_compile;
    // Do NOT reset phase_launched_ or last_phase_supervision_ before coordinator accepts the new job!
    if (coordinator_.store().is_open() && !coordinator_.lifecycle().active_job().has_value() &&
        !cgroups_.has_active_phase()) {
        cgroups_.set_session_active(true);
    }

    auto setup_cb = [&](const std::string& jid,
                        const std::string& lang,
                        const ExecutionLimitOverrides&,
                        std::string& err_out) -> bool {
        const WorkspaceResult ws_res = create_job_workspace_tracked(
            ws_config_,
            coordinator_.store(),
            jid,
            lang,
            source_bytes,
            out_workspace,
            injected_ws_fault);
        if (!ws_res.ok) {
            err_out = ws_res.error_code + ": " + ws_res.error_message;
            return false;
        }
        return true;
    };

    auto partial_clean_cb = [&](const std::string&) -> CleanupVerification {
        CleanupVerification v;
        v.child_terminated_and_reaped = true;
        v.cgroup_recursively_empty = true;
        v.cgroup_removed = true;
        if (out_workspace.has_created_resources()) {
            const WorkspaceResult ws_rm = cleanup_job_workspace_record(
                ws_config_,
                out_workspace,
                CleanupPreconditions{true, true});
            v.workspace_removed = ws_rm.ok;
            if (!ws_rm.ok) {
                v.failure_reason = ws_rm.error_message;
            }
        } else {
            v.workspace_removed = true;
        }
        v.no_infrastructure_or_verification_failures = v.workspace_removed;
        return v;
    };

    AdmissionOutcome adm = coordinator_.admit_job(language, out_requires_compile, overrides, setup_cb, partial_clean_cb);
    if (adm.ok) {
        phase_launched_ = false;
        last_supervised_job_id_ = adm.job_id;
        last_phase_supervision_ = ProcessSupervisionResult{true, "no_phase_launched"};
    }
    return adm;
}

SandboxPhaseOutcome SandboxRunner::run_phase(
    const std::string& job_id,
    JobWorkspaceRecord& workspace,
    RunPhaseKind phase,
    std::optional<uint32_t> phase_index,
    std::string_view stdin_bytes,
    uint64_t max_output_bytes,
    int cancel_fd,
    const std::function<bool()>& is_cancelled_cb,
    const std::function<void(std::vector<pollfd>&)>& register_extra_poll_fds_cb,
    const std::function<void(const std::vector<pollfd>&)>& service_extra_poll_fds_cb) {
    SandboxPhaseOutcome out;

    auto fail_infra = [&](const std::string& code, const std::string& msg) -> SandboxPhaseOutcome {
        out.ok = false;
        out.fatal_infrastructure_failure = true;
        out.status = "InternalError";
        out.error_code = code;
        out.error_message = msg;
        (void)coordinator_.lifecycle().latch_fatal_infrastructure_failure(code, msg);
        (void)coordinator_.store().record_cleanup_failure("infrastructure", code, msg, job_id);
        return out;
    };

    if (!release_.valid()) {
        return fail_infra("ERR_INVALID_RELEASE", "PinnedRelease is invalid");
    }
    if (!workspace.is_fully_initialized() || workspace.job_id != job_id) {
        return fail_infra("ERR_INVALID_WORKSPACE", "JobWorkspaceRecord missing or mismatched");
    }
    if (coordinator_.store().has_latched_failure() || coordinator_.lifecycle().is_fatal_infrastructure_failure()) {
        out.ok = false;
        out.fatal_infrastructure_failure = true;
        out.status = "InternalError";
        out.error_code = "ERR_INFRASTRUCTURE_LATCHED";
        out.error_message = "Broker has latched infrastructure failure";
        return out;
    }

    const auto profile = parse_resource_profile(options_.profile_name);
    if (!profile.has_value() || !is_production_supported_profile(*profile)) {
        return fail_infra("ERR_UNSUPPORTED_PROFILE", "Unsupported resource profile");
    }
    const auto spec_opt = language_spec_for_profile(*profile, workspace.language);
    if (!spec_opt.has_value()) {
        return fail_infra("ERR_UNSUPPORTED_LANGUAGE", "Unsupported language");
    }
    const NativeLanguageSpec& spec = *spec_opt;

    const auto active_job = coordinator_.lifecycle().active_job();
    if (!active_job.has_value() || active_job->job_id != job_id) {
        out.error_code = "ERR_JOB_NOT_FOUND";
        out.error_message = "No matching active job in lifecycle";
        out.status = "InternalError";
        return out;
    }

    // Resolve broker-owned phase limits before mutating lifecycle or cgroups.
    PhaseResourceLimits limits;
    std::string lim_ec, lim_em;
    if (phase == RunPhaseKind::Compile) {
        if (!resolve_compile_limits(options_.profile_name, spec.language, limits, lim_ec, lim_em)) {
            return fail_infra(lim_ec, lim_em);
        }
    } else {
        if (!resolve_effective_execution_limits(
                options_.profile_name,
                spec.language,
                active_job->execution_limits,
                limits,
                lim_ec,
                lim_em)) {
            return fail_infra(lim_ec, lim_em);
        }
    }

    const TransitionResult begin_tr = (phase == RunPhaseKind::Compile)
        ? coordinator_.lifecycle().begin_compile(job_id)
        : coordinator_.lifecycle().begin_execute(job_id, phase_index.value_or(0u));
    if (!begin_tr.ok) {
        out.error_code = begin_tr.error_code;
        out.error_message = begin_tr.error_message;
        out.status = "InternalError";
        return out;
    }

    PhaseCgroupHandle phase_handle;
    const CgroupResult cg_prep = cgroups_.prepare_phase_cgroup(job_id, phase, phase_index, limits, phase_handle);
    if (!cg_prep.ok) {
        return fail_infra(cg_prep.error_code, cg_prep.error_message);
    }

    const NsjailArgsResult args_res = build_nsjail_args(
        release_,
        ws_config_,
        workspace,
        cgroups_.active_phase_path(),
        spec,
        limits,
        phase,
        options_.require_race_free_sync,
        options_.diagnostic_nsjail_logging);
    if (!args_res.ok) {
        (void)cgroups_.cleanup_phase_cgroup(phase_handle, ProcessSupervisionResult{true, "args_build_aborted"});
        return fail_infra(args_res.error_code, args_res.error_message);
    }

    const uint64_t effective_max_out = std::min<uint64_t>(
        max_output_bytes,
        static_cast<uint64_t>(options_.max_output_bytes));

    bool pre_exec_verified = false;
    bool post_exit_captured = false;
    LeafTelemetrySnapshot post_exit_snapshot;

    ProcessConfig proc_cfg;
    proc_cfg.exec_fd = release_.nsjail_exec_fd.get();
    proc_cfg.argv = args_res.argv;
    proc_cfg.envp = args_res.envp;
    proc_cfg.stdin_bytes = (phase == RunPhaseKind::Compile) ? std::string_view{} : stdin_bytes;
    proc_cfg.max_output_bytes = effective_max_out;
    proc_cfg.deadline_ms = limits.deadline_ms;
    proc_cfg.inherit_sync_fds = options_.require_race_free_sync;
    proc_cfg.cancel_fd = cancel_fd;
    proc_cfg.is_cancelled_cb = is_cancelled_cb;
    proc_cfg.register_extra_poll_fds_cb = register_extra_poll_fds_cb;
    proc_cfg.service_extra_poll_fds_cb = service_extra_poll_fds_cb;
    proc_cfg.kill_cgroup_cb = [&](std::string& ec, std::string& em) -> bool {
        const CgroupResult kr = cgroups_.kill_phase_cgroup(phase_handle);
        if (!kr.ok) {
            ec = kr.error_code;
            em = kr.error_message;
            return false;
        }
        return true;
    };
    proc_cfg.sync_callbacks.on_pre_exec = [&](pid_t child_pid, std::string& ec, std::string& em) -> bool {
        const CgroupResult att = cgroups_.attach_nsjail_leaf(phase_handle, child_pid);
        if (!att.ok) {
            ec = att.error_code;
            em = att.error_message;
            return false;
        }
        pre_exec_verified = true;
        return true;
    };
    proc_cfg.sync_callbacks.on_post_exit_before_rmdir = [&](std::string& ec, std::string& em) -> bool {
        const CgroupResult comp = cgroups_.mark_phase_execution_completed(phase_handle);
        if (!comp.ok) {
            ec = comp.error_code;
            em = comp.error_message;
            return false;
        }
        const CgroupResult snap = cgroups_.snapshot_nsjail_leaf_telemetry(phase_handle, post_exit_snapshot, true);
        if (!snap.ok) {
            ec = snap.error_code;
            em = snap.error_message;
            return false;
        }
        post_exit_captured = true;
        return true;
    };

    phase_launched_ = true;
    last_supervised_job_id_ = job_id;
    last_phase_supervision_ = ProcessSupervisionResult{false, "phase_in_progress"};

    if (options_.diagnostic_nsjail_logging && workspace.meta_dir.valid()) {
        (void)::unlinkat(workspace.meta_dir.fd.get(), "nsjail-phase.log", 0);
    }

    const ProcessResult proc_res = launcher_(proc_cfg);

    last_phase_supervision_ = ProcessSupervisionResult{
        proc_res.started && proc_res.terminated_and_reaped && !proc_res.exec_failed && !proc_res.cgroup_kill_failed,
        proc_res.cgroup_kill_failed
            ? (proc_res.error_message.empty() ? "cgroup_kill_failed" : proc_res.error_message)
            : (proc_res.terminated_and_reaped
                   ? (proc_res.exec_failed ? "exec_failed" : "pidfd_reaped")
                   : (proc_res.error_message.empty() ? "reap_unconfirmed" : proc_res.error_message))};

    out.duration_ms = proc_res.duration_ms;
    out.stdout_bytes = proc_res.stdout_bytes;
    out.stderr_bytes = proc_res.stderr_bytes;
    out.output_bytes = static_cast<uint64_t>(proc_res.stdout_bytes.size() + proc_res.stderr_bytes.size());
    out.exit_code = proc_res.exit_code;
    out.signal_name = proc_res.signal_name;

    if (!proc_res.started || proc_res.exec_failed || !proc_res.terminated_and_reaped ||
        proc_res.cgroup_kill_failed || proc_res.supervision_infrastructure_failure) {
        (void)cgroups_.cleanup_phase_cgroup(
            phase_handle,
            last_phase_supervision_);
        std::string err_msg = proc_res.error_message.empty()
            ? "Sandbox process failed to start, terminate, or reap cleanly"
            : proc_res.error_message;
        if (options_.diagnostic_nsjail_logging) {
            const std::string diag_log = read_bounded_nsjail_diag_log(workspace);
            if (!diag_log.empty()) {
                err_msg += " | nsjail_log: " + diag_log;
            }
        }
        return fail_infra(
            proc_res.error_code.empty() ? "ERR_SANDBOX_SUPERVISION_FAILED" : proc_res.error_code,
            err_msg);
    }

    // Cancellation or deadline expiry BEFORE execution authorization ('G'):
    // child never executed user code; clean up phase cgroup cleanly without running user-verdict telemetry if leaf wasn't authorized.
    if ((proc_res.cancelled || proc_res.timed_out) && !proc_res.execution_authorized) {
        const CgroupResult cg_rm = cgroups_.cleanup_phase_cgroup(phase_handle, last_phase_supervision_);
        if (!cg_rm.ok) {
            return fail_infra(cg_rm.error_code, cg_rm.error_message);
        }
        if (proc_res.cancelled) {
            out.ok = false;
            out.cancelled = true;
            out.status = "InternalError";
            out.error_code = "ERR_JOB_CANCELLED";
            out.error_message = pre_exec_verified
                ? "Phase cancelled after containment verification and before execution authorization"
                : "Phase cancelled before execution authorization";
            return out;
        }
        // Expired before execution authorization -> timeout verdict
        const bool is_compile = (phase == RunPhaseKind::Compile);
        out.ok = true;
        out.status = is_compile ? "CompilationTimeout" : "TimeLimitExceeded";
        if (is_compile) {
            (void)coordinator_.lifecycle().complete_compile(job_id, false, false);
        } else {
            (void)coordinator_.lifecycle().complete_execute(job_id, phase_index.value_or(0u));
        }
        return out;
    }

    if (options_.require_race_free_sync &&
        (!pre_exec_verified || !proc_res.execution_authorized || !post_exit_captured || proc_res.sync_handshake_failed)) {
        (void)cgroups_.cleanup_phase_cgroup(phase_handle, last_phase_supervision_);
        std::string err_msg = proc_res.error_message.empty()
            ? "Race-free nsjail containment or telemetry sync failed"
            : proc_res.error_message;
        if (options_.diagnostic_nsjail_logging) {
            const std::string diag_log = read_bounded_nsjail_diag_log(workspace);
            if (!diag_log.empty()) {
                err_msg += " | nsjail_log: " + diag_log;
            }
        }
        return fail_infra(
            proc_res.error_code.empty() ? "ERR_SANDBOX_SYNC_FAILED" : proc_res.error_code,
            err_msg);
    }

    if (options_.diagnostic_nsjail_logging && workspace.meta_dir.valid()) {
        (void)::unlinkat(workspace.meta_dir.fd.get(), "nsjail-phase.log", 0);
    }

    // Mark completion if not already done by post-exit sync (e.g., forced termination or non-sync fixture).
    const CgroupResult mark_res = cgroups_.mark_phase_execution_completed(phase_handle);
    if (!mark_res.ok) {
        (void)cgroups_.cleanup_phase_cgroup(phase_handle, ProcessSupervisionResult{true, "mark_failed"});
        return fail_infra(mark_res.error_code, mark_res.error_message);
    }

    // Evaluate OOM & cgroup telemetry (fail-closed if post_exit_snapshot is missing/invalid and leaf gone).
    const PhaseVerdictAttribution attr = post_exit_captured
        ? cgroups_.evaluate_phase_telemetry(phase_handle, post_exit_snapshot)
        : cgroups_.evaluate_phase_telemetry(phase_handle);
    out.memory_peak_bytes = attr.memory_peak_bytes;

    if (attr.fatal_infrastructure_failure) {
        (void)cgroups_.cleanup_phase_cgroup(phase_handle, ProcessSupervisionResult{true, "infra_telemetry_fail"});
        return fail_infra(
            attr.error_code.empty() ? "ERR_CGROUP_ATTRIBUTION_FAILED" : attr.error_code,
            attr.detail.empty() ? "Fatal cgroup telemetry/OOM attribution failure" : attr.detail);
    }

    // Clean up phase cgroup before artifact verification (requirement: recursive cgroup emptiness & removal first).
    const CgroupResult cg_rm = cgroups_.cleanup_phase_cgroup(
        phase_handle,
        ProcessSupervisionResult{proc_res.terminated_and_reaped, "pidfd_reaped"});
    if (!cg_rm.ok) {
        return fail_infra(cg_rm.error_code, cg_rm.error_message);
    }

    if (proc_res.cancelled) {
        out.ok = false;
        out.cancelled = true;
        out.status = "InternalError";
        out.error_code = "ERR_JOB_CANCELLED";
        out.error_message = "Phase cancelled during execution";
        return out;
    }

    // Verdict classification (strictly using existing protocol-supported verdicts).
    out.output_truncated = proc_res.output_limit_exceeded;
    out.timed_out = proc_res.timed_out;
    out.oom_killed = (attr.oom_kind == OomAttributionKind::SandboxLocalOom);

    const bool is_compile = (phase == RunPhaseKind::Compile);
    if (attr.oom_kind == OomAttributionKind::SandboxLocalOom) {
        out.ok = true;
        out.status = is_compile ? "CompilationResourceLimitExceeded" : "MemoryLimitExceeded";
        if (is_compile) {
            (void)coordinator_.lifecycle().complete_compile(job_id, false, false);
        } else {
            (void)coordinator_.lifecycle().complete_execute(job_id, phase_index.value_or(0u));
        }
        return out;
    }

    if (proc_res.output_limit_exceeded) {
        out.ok = true;
        out.status = is_compile ? "CompilationResourceLimitExceeded" : "OutputLimitExceeded";
        if (is_compile) {
            (void)coordinator_.lifecycle().complete_compile(job_id, false, false);
        } else {
            (void)coordinator_.lifecycle().complete_execute(job_id, phase_index.value_or(0u));
        }
        return out;
    }

    if (proc_res.timed_out) {
        out.ok = true;
        out.status = is_compile ? "CompilationTimeout" : "TimeLimitExceeded";
        if (is_compile) {
            (void)coordinator_.lifecycle().complete_compile(job_id, false, false);
        } else {
            (void)coordinator_.lifecycle().complete_execute(job_id, phase_index.value_or(0u));
        }
        return out;
    }

    if (proc_res.signal_num.has_value() || proc_res.exit_code.value_or(-1) != 0) {
        out.ok = true;
        out.status = is_compile ? "CompileError" : "RuntimeError";
        if (is_compile) {
            (void)coordinator_.lifecycle().complete_compile(job_id, false, false);
        } else {
            (void)coordinator_.lifecycle().complete_execute(job_id, phase_index.value_or(0u));
        }
        return out;
    }

    // Exit code 0 with clean telemetry!
    if (is_compile) {
        const WorkspaceResult art_res = verify_compiled_artifacts(
            ws_config_,
            workspace,
            ArtifactVerifyPreconditions{proc_res.terminated_and_reaped, true});
        const TransitionResult comp_tr = coordinator_.lifecycle().complete_compile(job_id, true, art_res.ok);
        if (!art_res.ok || comp_tr.infrastructure_failure) {
            return fail_infra(
                art_res.error_code.empty() ? "ERR_ARTIFACT_VERIFICATION_FAILED" : art_res.error_code,
                art_res.error_message.empty() ? "Compiled artifact verification failed" : art_res.error_message);
        }
        out.ok = true;
        out.status = "Success";
        return out;
    }

    const TransitionResult exec_tr = coordinator_.lifecycle().complete_execute(job_id, phase_index.value_or(0u));
    if (!exec_tr.ok) {
        return fail_infra(exec_tr.error_code, exec_tr.error_message);
    }
    out.ok = true;
    out.status = "Success";
    return out;
}

CleanupOutcome SandboxRunner::cleanup_job(
    const std::string& job_id,
    bool is_cancel,
    JobWorkspaceRecord& workspace,
    const PhaseCgroupHandle& active_handle) {
    ProcessSupervisionResult sup{true, "no_phase_launched"};
    if (phase_launched_) {
        if (last_supervised_job_id_ != job_id) {
            sup = ProcessSupervisionResult{false, "supervision_job_id_mismatch"};
        } else {
            sup = last_phase_supervision_;
        }
    }
    return coordinator_.cleanup_job_with_resources(
        job_id,
        is_cancel,
        ws_config_,
        cgroups_,
        workspace,
        active_handle,
        sup);
}

}  // namespace oj::broker
