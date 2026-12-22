#pragma once

#include <poll.h>
#include <sys/types.h>

#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace oj::broker {

struct ProcessSyncCallbacks {
    // Invoked when nsjail reports "<child_pid>\n" on sync_ready_fd (before child execve).
    // Returning false aborts child launch and terminates nsjail.
    std::function<bool(pid_t child_pid, std::string& error_code, std::string& error_message)> on_pre_exec;
    // Invoked when nsjail reports "E\n" on sync_ready_fd (after child wait4, before finishFromParent rmdir).
    std::function<bool(std::string& error_code, std::string& error_message)> on_post_exit_before_rmdir;
};

struct ProcessConfig {
    // Either exec_fd (>= 0) or exec_path (non-empty) must be provided.
    int exec_fd = -1;
    std::string exec_path;
    std::vector<std::string> argv;
    std::vector<std::string> envp;

    std::string_view stdin_bytes;
    uint64_t max_output_bytes = 2097152ULL;
    uint32_t deadline_ms = 5000U;
    uint32_t post_exit_drain_ms = 25U;
    uint32_t teardown_timeout_ms = 1500U;
    uint32_t reap_timeout_ms = 2000U;

    bool inherit_sync_fds = false;
    ProcessSyncCallbacks sync_callbacks;

    // Verified phase-local cgroup.kill hook invoked during forced termination (never signals numeric PIDs from cgroup.procs).
    // Returns false and populates error_code/error_message if cgroup.kill or identity verification fails.
    std::function<bool(std::string& error_code, std::string& error_message)> kill_cgroup_cb;

    // Optional non-owned pipe/eventfd readable when cancellation is requested, plus polling predicate.
    int cancel_fd = -1;
    std::function<bool()> is_cancelled_cb;

    // Optional cooperative event-loop hooks for single-threaded IPC servicing during run_phase.
    std::function<void(std::vector<pollfd>&)> register_extra_poll_fds_cb;
    std::function<void(const std::vector<pollfd>&)> service_extra_poll_fds_cb;
};

struct ProcessResult {
    bool started = false;
    bool exec_failed = false;
    int exec_errno = 0;

    bool exited = false;
    std::optional<int> exit_code;
    std::optional<int> signal_num;
    std::optional<std::string> signal_name;

    bool timed_out = false;
    bool output_limit_exceeded = false;
    bool cancelled = false;
    bool terminated_and_reaped = false;
    bool execution_authorized = false;
    bool sync_handshake_failed = false;
    bool cgroup_kill_failed = false;
    bool supervision_infrastructure_failure = false;

    std::string stdout_bytes;
    std::string stderr_bytes;
    uint64_t duration_ms = 0;

    std::string error_code;
    std::string error_message;
};

std::optional<std::string> signal_number_to_name(int sig);

ProcessResult run_supervised_process(const ProcessConfig& config);

}  // namespace oj::broker
