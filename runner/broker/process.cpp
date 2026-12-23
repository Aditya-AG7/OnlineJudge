#include "process.hpp"

#include "unique_fd.hpp"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <mutex>

namespace oj::broker {

namespace {

constexpr size_t kMaxSyncLineBytes = 64u;

enum class SyncState {
    Disabled = 0,
    AwaitingPreExec,
    AwaitingPostExit,
    Completed,
    Failed,
};

int sys_pidfd_open(pid_t pid, unsigned int flags) {
#ifdef SYS_pidfd_open
    return static_cast<int>(::syscall(SYS_pidfd_open, pid, flags));
#else
    (void)pid;
    (void)flags;
    errno = ENOSYS;
    return -1;
#endif
}

int sys_pidfd_send_signal(int pidfd, int sig, siginfo_t* info, unsigned int flags) {
#ifdef SYS_pidfd_send_signal
    return static_cast<int>(::syscall(SYS_pidfd_send_signal, pidfd, sig, info, flags));
#else
    (void)pidfd;
    (void)sig;
    (void)info;
    (void)flags;
    errno = ENOSYS;
    return -1;
#endif
}

int sys_execveat(int dirfd, const char* pathname, char* const argv[], char* const envp[], int flags) {
#ifdef SYS_execveat
    return static_cast<int>(::syscall(SYS_execveat, dirfd, pathname, argv, envp, flags));
#else
    (void)dirfd;
    (void)pathname;
    (void)argv;
    (void)envp;
    (void)flags;
    errno = ENOSYS;
    return -1;
#endif
}

bool close_fds_from_fallback(int first_fd) {
    DIR* dir = ::opendir("/proc/self/fd");
    if (!dir) {
        return false;
    }
    const int dir_fd = ::dirfd(dir);
    struct dirent* ent = nullptr;
    while ((ent = ::readdir(dir)) != nullptr) {
        if (ent->d_name[0] == '.') {
            continue;
        }
        char* end = nullptr;
        const long val = std::strtol(ent->d_name, &end, 10);
        if (end == ent->d_name || *end != '\0' || val < first_fd || val > std::numeric_limits<int>::max()) {
            continue;
        }
        const int fd = static_cast<int>(val);
        if (fd != dir_fd) {
            (void)::close(fd);
        }
    }
    ::closedir(dir);
    return true;
}

bool close_fds_from(int first_fd) {
#ifdef SYS_close_range
    if (::syscall(SYS_close_range, static_cast<unsigned int>(first_fd), ~0U, 0U) == 0) {
        return true;
    }
#endif
    return close_fds_from_fallback(first_fd);
}

bool set_nonblocking(int fd) {
    const int flags = ::fcntl(fd, F_GETFL, 0);
    if (flags < 0) {
        return false;
    }
    return ::fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

bool clear_cloexec(int fd) {
    const int flags = ::fcntl(fd, F_GETFD, 0);
    if (flags < 0) {
        return false;
    }
    return ::fcntl(fd, F_SETFD, flags & ~FD_CLOEXEC) == 0;
}

bool set_cloexec(int fd) {
    const int flags = ::fcntl(fd, F_GETFD, 0);
    if (flags < 0) {
        return false;
    }
    return ::fcntl(fd, F_SETFD, flags | FD_CLOEXEC) == 0;
}

bool make_pipe_cloexec(UniqueFd& read_end, UniqueFd& write_end) {
    int fds[2] = {-1, -1};
    if (::pipe2(fds, O_CLOEXEC) != 0) {
        return false;
    }
    read_end.reset(fds[0]);
    write_end.reset(fds[1]);
    return true;
}

void ensure_sigpipe_ignored() {
    static std::once_flag once;
    std::call_once(once, []() {
        struct sigaction sa {};
        sa.sa_handler = SIG_IGN;
        sigemptyset(&sa.sa_mask);
        sa.sa_flags = SA_RESTART;
        ::sigaction(SIGPIPE, &sa, nullptr);
    });
}

bool write_all_blocking(int fd, const void* data, size_t len) {
    const char* p = static_cast<const char*>(data);
    size_t off = 0;
    while (off < len) {
        const ssize_t n = ::write(fd, p + off, len - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return false;
        }
        if (n == 0) {
            return false;
        }
        off += static_cast<size_t>(n);
    }
    return true;
}

void extract_wait_status(const siginfo_t& si, ProcessResult& out) {
    out.exited = true;
    out.terminated_and_reaped = true;
    if (si.si_code == CLD_EXITED) {
        out.exit_code = si.si_status;
    } else {
        out.signal_num = si.si_status;
        out.signal_name = signal_number_to_name(si.si_status);
    }
}

void read_exec_err_pipe_nonblocking(int fd, ProcessResult& out) {
    if (fd < 0) {
        return;
    }
    int child_errno = 0;
    char* p = reinterpret_cast<char*>(&child_errno);
    size_t off = 0;
    while (off < sizeof(child_errno)) {
        const ssize_t n = ::read(fd, p + off, sizeof(child_errno) - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;  // EAGAIN/EWOULDBLOCK or error: never block
        }
        if (n == 0) {
            break;
        }
        off += static_cast<size_t>(n);
    }
    if (off == sizeof(child_errno) && child_errno != 0) {
        out.exec_failed = true;
        out.exec_errno = child_errno;
        out.supervision_infrastructure_failure = true;
        out.error_code = "ERR_EXEC_FAILED";
        out.error_message = std::string("Child exec failed: ") + std::strerror(child_errno);
    }
}

bool read_pipe_bounded(int fd,
                       std::string& target,
                       uint64_t& combined_bytes,
                       uint64_t max_output_bytes,
                       bool& eof_reached,
                       bool& overflowed) {
    std::array<char, 8192> buf{};
    while (true) {
        const ssize_t n = ::read(fd, buf.data(), buf.size());
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return true;
            }
            eof_reached = true;
            return false;
        }
        if (n == 0) {
            eof_reached = true;
            return true;
        }
        const uint64_t got = static_cast<uint64_t>(n);
        if (combined_bytes >= max_output_bytes || got > (max_output_bytes - combined_bytes)) {
            const uint64_t allow = (combined_bytes < max_output_bytes) ? (max_output_bytes - combined_bytes) : 0ULL;
            if (allow > 0) {
                target.append(buf.data(), static_cast<size_t>(allow));
                combined_bytes += allow;
            }
            overflowed = true;
            return true;
        }
        target.append(buf.data(), static_cast<size_t>(got));
        combined_bytes += got;
    }
}

bool is_cancel_fd_signaled(int cancel_fd) {
    if (cancel_fd < 0) {
        return false;
    }
    pollfd pfd{cancel_fd, POLLIN, 0};
    return ::poll(&pfd, 1, 0) > 0 && (pfd.revents & (POLLIN | POLLERR | POLLHUP)) != 0;
}

}  // namespace

std::optional<std::string> signal_number_to_name(int sig) {
    switch (sig) {
        case SIGHUP: return "SIGHUP";
        case SIGINT: return "SIGINT";
        case SIGQUIT: return "SIGQUIT";
        case SIGILL: return "SIGILL";
        case SIGTRAP: return "SIGTRAP";
        case SIGABRT: return "SIGABRT";
        case SIGBUS: return "SIGBUS";
        case SIGFPE: return "SIGFPE";
        case SIGKILL: return "SIGKILL";
        case SIGUSR1: return "SIGUSR1";
        case SIGSEGV: return "SIGSEGV";
        case SIGUSR2: return "SIGUSR2";
        case SIGPIPE: return "SIGPIPE";
        case SIGALRM: return "SIGALRM";
        case SIGTERM: return "SIGTERM";
        case SIGCHLD: return "SIGCHLD";
        case SIGCONT: return "SIGCONT";
        case SIGSTOP: return "SIGSTOP";
        case SIGTSTP: return "SIGTSTP";
        case SIGTTIN: return "SIGTTIN";
        case SIGTTOU: return "SIGTTOU";
        case SIGXCPU: return "SIGXCPU";
        case SIGXFSZ: return "SIGXFSZ";
        case SIGVTALRM: return "SIGVTALRM";
        case SIGPROF: return "SIGPROF";
        case SIGSYS: return "SIGSYS";
        default: return std::nullopt;
    }
}

ProcessResult run_supervised_process(const ProcessConfig& config) {
    ProcessResult res;
    ensure_sigpipe_ignored();

    if (config.exec_fd < 0 && config.exec_path.empty()) {
        res.supervision_infrastructure_failure = true;
        res.error_code = "ERR_INVALID_PROCESS_CONFIG";
        res.error_message = "ProcessConfig requires exec_fd or exec_path";
        return res;
    }
    if (config.argv.empty()) {
        res.supervision_infrastructure_failure = true;
        res.error_code = "ERR_INVALID_PROCESS_CONFIG";
        res.error_message = "ProcessConfig requires non-empty argv";
        return res;
    }
    if (config.max_output_bytes > 2097152ULL) {
        res.supervision_infrastructure_failure = true;
        res.error_code = "ERR_INVALID_PROCESS_CONFIG";
        res.error_message = "max_output_bytes exceeds 2 MiB protocol cap";
        return res;
    }

    UniqueFd stdin_r, stdin_w;
    UniqueFd stdout_r, stdout_w;
    UniqueFd stderr_r, stderr_w;
    UniqueFd exec_err_r, exec_err_w;
    UniqueFd sync_ready_r, sync_ready_w;
    UniqueFd sync_ack_r, sync_ack_w;

    if (!make_pipe_cloexec(stdin_r, stdin_w) ||
        !make_pipe_cloexec(stdout_r, stdout_w) ||
        !make_pipe_cloexec(stderr_r, stderr_w) ||
        !make_pipe_cloexec(exec_err_r, exec_err_w)) {
        res.supervision_infrastructure_failure = true;
        res.error_code = "ERR_PIPE_FAILED";
        res.error_message = std::string("Failed to create pipes: ") + std::strerror(errno);
        return res;
    }
    if (config.inherit_sync_fds) {
        if (!make_pipe_cloexec(sync_ready_r, sync_ready_w) ||
            !make_pipe_cloexec(sync_ack_r, sync_ack_w)) {
            res.supervision_infrastructure_failure = true;
            res.error_code = "ERR_PIPE_FAILED";
            res.error_message = std::string("Failed to create sync pipes: ") + std::strerror(errno);
            return res;
        }
    }

    std::vector<char*> c_argv;
    c_argv.reserve(config.argv.size() + 1);
    for (const auto& s : config.argv) {
        c_argv.push_back(const_cast<char*>(s.c_str()));
    }
    c_argv.push_back(nullptr);

    std::vector<char*> c_envp;
    c_envp.reserve(config.envp.size() + 1);
    for (const auto& s : config.envp) {
        c_envp.push_back(const_cast<char*>(s.c_str()));
    }
    c_envp.push_back(nullptr);

    const auto start_tp = std::chrono::steady_clock::now();
    const pid_t pid = ::fork();
    if (pid < 0) {
        res.supervision_infrastructure_failure = true;
        res.error_code = "ERR_FORK_FAILED";
        res.error_message = std::string("fork failed: ") + std::strerror(errno);
        return res;
    }

    if (pid == 0) {
        // Child process: async-signal-safe setup only.
        auto fail_child = [](int err) -> void {
            const int fd = 3;
            const ssize_t wr = ::write(fd, &err, sizeof(err));
            (void)wr;
            ::_exit(127);
        };

        int child_exec_fd = config.exec_fd;
        if (child_exec_fd >= 0 && child_exec_fd <= 6) {
            const int moved = ::fcntl(child_exec_fd, F_DUPFD_CLOEXEC, 7);
            if (moved < 0) {
                ::_exit(127);
            }
            child_exec_fd = moved;
        }

        int sr_w = sync_ready_w.get();
        int sa_r = sync_ack_r.get();
        if (config.inherit_sync_fds) {
            if (sr_w >= 0 && sr_w <= 5) {
                sr_w = ::fcntl(sr_w, F_DUPFD_CLOEXEC, 7);
                if (sr_w < 0) ::_exit(127);
            }
            if (sa_r >= 0 && sa_r <= 5) {
                sa_r = ::fcntl(sa_r, F_DUPFD_CLOEXEC, 7);
                if (sa_r < 0) ::_exit(127);
            }
        }

        int err_w = exec_err_w.get();
        if (err_w >= 0 && err_w <= 2) {
            err_w = ::fcntl(err_w, F_DUPFD_CLOEXEC, 7);
            if (err_w < 0) ::_exit(127);
        }

        if (::dup2(stdin_r.get(), STDIN_FILENO) < 0) ::_exit(127);
        if (::dup2(stdout_w.get(), STDOUT_FILENO) < 0) ::_exit(127);
        if (::dup2(stderr_w.get(), STDERR_FILENO) < 0) ::_exit(127);
        if (::dup2(err_w, 3) < 0) ::_exit(127);
        if (!set_cloexec(3)) fail_child(errno);

        if (config.inherit_sync_fds) {
            if (::dup2(sr_w, 4) < 0) fail_child(errno);
            if (!clear_cloexec(4)) fail_child(errno);
            if (::dup2(sa_r, 5) < 0) fail_child(errno);
            if (!clear_cloexec(5)) fail_child(errno);
        } else {
            (void)::close(4);
            (void)::close(5);
        }

        if (child_exec_fd >= 0) {
            if (::dup2(child_exec_fd, 6) < 0) fail_child(errno);
            if (!set_cloexec(6)) fail_child(errno);
            if (!close_fds_from(7)) fail_child(EBADF);
            (void)sys_execveat(6, "", c_argv.data(), c_envp.data(), AT_EMPTY_PATH);
            fail_child(errno);
        } else {
            if (!close_fds_from(config.inherit_sync_fds ? 6 : 4)) fail_child(EBADF);
            ::execve(config.exec_path.c_str(), c_argv.data(), c_envp.data());
            fail_child(errno);
        }
        ::_exit(127);
    }

    // Parent process
    res.started = true;
    stdin_r.reset();
    stdout_w.reset();
    stderr_w.reset();
    exec_err_w.reset();
    if (config.inherit_sync_fds) {
        sync_ready_w.reset();
        sync_ack_r.reset();
    }

    UniqueFd pidfd(sys_pidfd_open(pid, 0));
    if (!pidfd.valid()) {
        const int saved_err = errno;
        res.supervision_infrastructure_failure = true;
        res.error_code = "ERR_PIDFD_OPEN_FAILED";
        res.error_message = std::string("pidfd_open failed: ") + std::strerror(saved_err);

        const int krc = ::kill(pid, SIGKILL);
        if (krc != 0 && errno != ESRCH) {
            res.error_message += std::string("; kill(SIGKILL) failed: ") + std::strerror(errno);
        }

        const auto reap_deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(config.reap_timeout_ms);
        bool reaped = false;
        while (true) {
            int st = 0;
            const pid_t w = ::waitpid(pid, &st, WNOHANG);
            if (w == pid) {
                reaped = true;
                res.exited = true;
                if (WIFEXITED(st)) {
                    res.exit_code = WEXITSTATUS(st);
                } else if (WIFSIGNALED(st)) {
                    res.signal_num = WTERMSIG(st);
                    res.signal_name = signal_number_to_name(WTERMSIG(st));
                }
                break;
            }
            if (w < 0) {
                if (errno == EINTR) {
                    continue;
                }
                res.error_message += std::string("; waitpid failed: ") + std::strerror(errno);
                break;
            }
            if (std::chrono::steady_clock::now() >= reap_deadline) {
                res.error_message += "; bounded waitpid timed out";
                break;
            }
            (void)::poll(nullptr, 0, 5);
        }
        res.terminated_and_reaped = reaped;
        return res;
    }

    auto invoke_kill_cgroup = [&]() {
        if (!config.kill_cgroup_cb) {
            return;
        }
        std::string kec, kem;
        if (!config.kill_cgroup_cb(kec, kem)) {
            res.cgroup_kill_failed = true;
            res.supervision_infrastructure_failure = true;
            if (res.error_code.empty()) {
                res.error_code = kec.empty() ? "CGROUP_KILL_FAILED" : kec;
                res.error_message = kem.empty() ? "Phase cgroup.kill failed during forced termination" : kem;
            }
        }
    };

    auto emergency_kill_and_reap = [&]() {
        invoke_kill_cgroup();
        if (sys_pidfd_send_signal(pidfd.get(), SIGKILL, nullptr, 0) != 0 && errno != ESRCH) {
            res.supervision_infrastructure_failure = true;
            if (res.error_code.empty()) {
                res.error_code = "ERR_PIDFD_SIGNAL_FAILED";
                res.error_message = std::string("pidfd_send_signal(SIGKILL) failed: ") + std::strerror(errno);
            }
        }
        const auto reap_deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(config.reap_timeout_ms);
        while (!res.exited) {
            siginfo_t si {};
            const int wr = ::waitid(P_PIDFD, static_cast<id_t>(pidfd.get()), &si, WEXITED | WNOHANG);
            if (wr == 0 && si.si_pid == pid) {
                extract_wait_status(si, res);
                break;
            }
            if (wr < 0 && errno != EINTR) {
                res.terminated_and_reaped = false;
                res.supervision_infrastructure_failure = true;
                if (res.error_code.empty()) {
                    res.error_code = "ERR_WAITID_FAILED";
                    res.error_message = std::string("waitid failed: ") + std::strerror(errno);
                }
                break;
            }
            const auto now = std::chrono::steady_clock::now();
            if (now >= reap_deadline) {
                res.terminated_and_reaped = false;
                res.supervision_infrastructure_failure = true;
                if (res.error_code.empty()) {
                    res.error_code = "ERR_REAP_TIMEOUT";
                    res.error_message = "Timed out reaping supervised child via pidfd";
                }
                break;
            }
            const int wait_ms = static_cast<int>(std::min<long long>(
                std::chrono::duration_cast<std::chrono::milliseconds>(reap_deadline - now).count(),
                50LL));
            pollfd pfd{pidfd.get(), POLLIN, 0};
            (void)::poll(&pfd, 1, wait_ms);
        }
    };

    if (!set_nonblocking(stdin_w.get()) ||
        !set_nonblocking(stdout_r.get()) ||
        !set_nonblocking(stderr_r.get()) ||
        !set_nonblocking(exec_err_r.get()) ||
        (sync_ready_r.valid() && !set_nonblocking(sync_ready_r.get()))) {
        res.supervision_infrastructure_failure = true;
        res.error_code = "ERR_PIPE_SETUP_FAILED";
        res.error_message = "Failed configuring nonblocking pipe descriptors";
        emergency_kill_and_reap();
        return res;
    }

    size_t stdin_offset = 0;
    if (config.stdin_bytes.empty()) {
        stdin_w.reset();
    }

    uint64_t combined_bytes = 0;
    bool stdout_eof = false;
    bool stderr_eof = false;
    bool sync_ready_eof = !config.inherit_sync_fds;
    std::string sync_line_buf;
    SyncState sync_state = config.inherit_sync_fds ? SyncState::AwaitingPreExec : SyncState::Disabled;

    const auto deadline_tp = start_tp + std::chrono::milliseconds(config.deadline_ms);
    bool teardown_active = false;
    std::chrono::steady_clock::time_point teardown_deadline_tp;
    bool force_terminated = false;

    auto fail_sync = [&](const std::string& code, const std::string& msg) {
        sync_state = SyncState::Failed;
        res.sync_handshake_failed = true;
        res.supervision_infrastructure_failure = true;
        if (res.error_code.empty()) {
            res.error_code = code;
            res.error_message = msg;
        }
        sync_ack_w.reset();
        force_terminated = true;
    };

    auto initiate_contestant_teardown = [&]() {
        force_terminated = true;
        if (config.inherit_sync_fds && sync_state == SyncState::AwaitingPostExit) {
            // Kill contestant phase cgroup ONLY, keeping nsjail supervisor alive for post-exit/pre-rmdir sync.
            if (!teardown_active) {
                teardown_active = true;
                teardown_deadline_tp = std::chrono::steady_clock::now() +
                    std::chrono::milliseconds(config.teardown_timeout_ms);
                invoke_kill_cgroup();
            }
            return;
        }
        // Before pre-exec authorization or without sync fds: never permit 'G', kill immediately.
        if (config.inherit_sync_fds && sync_state == SyncState::AwaitingPreExec) {
            sync_state = SyncState::Failed;
            if (sync_ack_w.valid()) {
                const char abort_byte = 'F';
                (void)write_all_blocking(sync_ack_w.get(), &abort_byte, 1);
                sync_ack_w.reset();
            }
        }
        invoke_kill_cgroup();
        if (sys_pidfd_send_signal(pidfd.get(), SIGKILL, nullptr, 0) != 0 && errno != ESRCH) {
            res.supervision_infrastructure_failure = true;
            if (res.error_code.empty()) {
                res.error_code = "ERR_PIDFD_SIGNAL_FAILED";
                res.error_message = std::string("pidfd_send_signal(SIGKILL) failed: ") + std::strerror(errno);
            }
        }
    };

    auto process_sync_line = [&](const std::string& line) -> bool {
        if (sync_state == SyncState::Failed || sync_state == SyncState::Disabled) {
            return false;
        }
        if (sync_state == SyncState::Completed) {
            fail_sync("ERR_SYNC_DUPLICATE", "Unexpected extra sync event after post-exit completion");
            return false;
        }
        if (sync_state == SyncState::AwaitingPreExec) {
            if (line == "E") {
                fail_sync("ERR_SYNC_OUT_OF_ORDER", "Received post-exit event before pre-exec event");
                return false;
            }
            char* end = nullptr;
            const long long parsed = std::strtoll(line.c_str(), &end, 10);
            if (line.empty() || end == line.c_str() || *end != '\0' || parsed <= 0 ||
                parsed > std::numeric_limits<pid_t>::max()) {
                if (sync_ack_w.valid()) {
                    const char abort_byte = 'F';
                    (void)write_all_blocking(sync_ack_w.get(), &abort_byte, 1);
                }
                fail_sync("ERR_PRE_EXEC_SYNC_INVALID", "Invalid child pid received on broker sync pipe");
                return false;
            }

            // Re-check cancellation and deadline immediately before authorizing execution ('G').
            if ((config.is_cancelled_cb && config.is_cancelled_cb()) || is_cancel_fd_signaled(config.cancel_fd)) {
                res.cancelled = true;
                sync_state = SyncState::Failed;
                if (sync_ack_w.valid()) {
                    const char abort_byte = 'F';
                    (void)write_all_blocking(sync_ack_w.get(), &abort_byte, 1);
                    sync_ack_w.reset();
                }
                force_terminated = true;
                return false;
            }
            if (std::chrono::steady_clock::now() >= deadline_tp) {
                res.timed_out = true;
                sync_state = SyncState::Failed;
                if (sync_ack_w.valid()) {
                    const char abort_byte = 'F';
                    (void)write_all_blocking(sync_ack_w.get(), &abort_byte, 1);
                    sync_ack_w.reset();
                }
                force_terminated = true;
                return false;
            }

            std::string ec, em;
            bool ok = true;
            if (config.sync_callbacks.on_pre_exec) {
                ok = config.sync_callbacks.on_pre_exec(static_cast<pid_t>(parsed), ec, em);
            }
            if (!ok) {
                if (sync_ack_w.valid()) {
                    const char abort_byte = 'F';
                    (void)write_all_blocking(sync_ack_w.get(), &abort_byte, 1);
                }
                fail_sync(ec.empty() ? "ERR_PRE_EXEC_VERIFY_FAILED" : ec, em);
                return false;
            }

            // Re-check cancellation and monotonic deadline IMMEDIATELY AFTER on_pre_exec()
            // and BEFORE sending 'G' to eliminate the pre-exec authorization race.
            if ((config.is_cancelled_cb && config.is_cancelled_cb()) || is_cancel_fd_signaled(config.cancel_fd)) {
                res.cancelled = true;
                sync_state = SyncState::Failed;
                if (sync_ack_w.valid()) {
                    const char abort_byte = 'F';
                    (void)write_all_blocking(sync_ack_w.get(), &abort_byte, 1);
                    sync_ack_w.reset();
                }
                force_terminated = true;
                return false;
            }
            if (std::chrono::steady_clock::now() >= deadline_tp) {
                res.timed_out = true;
                sync_state = SyncState::Failed;
                if (sync_ack_w.valid()) {
                    const char abort_byte = 'F';
                    (void)write_all_blocking(sync_ack_w.get(), &abort_byte, 1);
                    sync_ack_w.reset();
                }
                force_terminated = true;
                return false;
            }

            if (!sync_ack_w.valid() || !write_all_blocking(sync_ack_w.get(), "G", 1)) {
                fail_sync("ERR_SYNC_ACK_FAILED", "Failed sending pre-exec go acknowledgment");
                return false;
            }
            res.execution_authorized = true;
            sync_state = SyncState::AwaitingPostExit;
            return true;
        }

        // sync_state == SyncState::AwaitingPostExit
        if (line != "E") {
            fail_sync("ERR_SYNC_OUT_OF_ORDER", "Expected post-exit 'E' event on broker sync pipe");
            return false;
        }
        std::string ec, em;
        if (config.sync_callbacks.on_post_exit_before_rmdir) {
            if (!config.sync_callbacks.on_post_exit_before_rmdir(ec, em)) {
                fail_sync(ec.empty() ? "ERR_POST_EXIT_SYNC_FAILED" : ec, em);
                return false;
            }
        }
        if (!sync_ack_w.valid() || !write_all_blocking(sync_ack_w.get(), "C", 1)) {
            fail_sync("ERR_SYNC_ACK_FAILED", "Failed sending post-exit continue acknowledgment");
            return false;
        }
        sync_state = SyncState::Completed;
        sync_ack_w.reset();
        return true;
    };

    auto drain_sync_pipe = [&]() {
        if (!sync_ready_r.valid() || sync_ready_eof) {
            return;
        }
        std::array<char, 256> buf{};
        while (true) {
            const ssize_t n = ::read(sync_ready_r.get(), buf.data(), buf.size());
            if (n < 0) {
                if (errno == EINTR) continue;
                if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                sync_ready_eof = true;
                break;
            }
            if (n == 0) {
                sync_ready_eof = true;
                break;
            }
            if (sync_line_buf.size() + static_cast<size_t>(n) > kMaxSyncLineBytes * 2u) {
                fail_sync("ERR_SYNC_OVERSIZED", "Sync pipe payload exceeded bounded buffer");
                return;
            }
            sync_line_buf.append(buf.data(), static_cast<size_t>(n));
            size_t pos = 0;
            while ((pos = sync_line_buf.find('\n')) != std::string::npos) {
                if (pos > kMaxSyncLineBytes) {
                    fail_sync("ERR_SYNC_OVERSIZED", "Sync pipe message exceeded 64-byte line bound");
                    return;
                }
                std::string line = sync_line_buf.substr(0, pos);
                if (!line.empty() && line.back() == '\r') {
                    line.pop_back();
                }
                sync_line_buf.erase(0, pos + 1);
                if (!process_sync_line(line)) {
                    return;
                }
            }
            if (sync_line_buf.size() > kMaxSyncLineBytes) {
                fail_sync("ERR_SYNC_OVERSIZED", "Unterminated sync pipe message exceeded 64-byte limit");
                return;
            }
        }
        if (sync_ready_eof && config.inherit_sync_fds &&
            sync_state != SyncState::Completed && sync_state != SyncState::Failed) {
            if (!res.cancelled && !res.timed_out && !res.output_limit_exceeded) {
                if (sync_state == SyncState::AwaitingPreExec) {
                    fail_sync("ERR_SYNC_UNEXPECTED_EOF", "Broker sync pipe reached EOF before pre-exec handshake");
                } else {
                    fail_sync("ERR_SYNC_UNEXPECTED_EOF", "Broker sync pipe reached EOF before post-exit handshake");
                }
            } else if (sync_state == SyncState::AwaitingPostExit) {
                fail_sync("ERR_SYNC_UNEXPECTED_EOF", "Supervisor closed sync pipe before post-exit telemetry handshake");
            }
        }
    };

    while (!res.exited) {
        if (!force_terminated &&
            ((config.is_cancelled_cb && config.is_cancelled_cb()) || is_cancel_fd_signaled(config.cancel_fd))) {
            res.cancelled = true;
            initiate_contestant_teardown();
            if (!teardown_active) {
                break;
            }
        }

        const auto now = std::chrono::steady_clock::now();
        if (!force_terminated && now >= deadline_tp) {
            res.timed_out = true;
            initiate_contestant_teardown();
            if (!teardown_active) {
                break;
            }
        }

        if (teardown_active && now >= teardown_deadline_tp) {
            // Bounded teardown expired without post-exit telemetry handshake: emergency supervisor kill!
            fail_sync("ERR_TEARDOWN_TIMEOUT", "Timed out waiting for supervisor post-exit handshake after cgroup kill");
            break;
        }

        const auto active_deadline = teardown_active ? teardown_deadline_tp : deadline_tp;
        const auto rem_ms = std::chrono::duration_cast<std::chrono::milliseconds>(active_deadline - now).count();
        const int timeout_ms = static_cast<int>(std::clamp<long long>(rem_ms, 0LL, 50LL));

        std::vector<pollfd> pfds;
        pfds.reserve(6);
        const size_t idx_pidfd = pfds.size();
        pfds.push_back(pollfd{pidfd.get(), POLLIN, 0});

        size_t idx_stdin = static_cast<size_t>(-1);
        if (stdin_w.valid() && !force_terminated) {
            idx_stdin = pfds.size();
            pfds.push_back(pollfd{stdin_w.get(), POLLOUT, 0});
        }
        size_t idx_stdout = static_cast<size_t>(-1);
        if (stdout_r.valid() && !stdout_eof && !res.output_limit_exceeded) {
            idx_stdout = pfds.size();
            pfds.push_back(pollfd{stdout_r.get(), POLLIN, 0});
        }
        size_t idx_stderr = static_cast<size_t>(-1);
        if (stderr_r.valid() && !stderr_eof && !res.output_limit_exceeded) {
            idx_stderr = pfds.size();
            pfds.push_back(pollfd{stderr_r.get(), POLLIN, 0});
        }
        size_t idx_sync = static_cast<size_t>(-1);
        if (sync_ready_r.valid() && !sync_ready_eof) {
            idx_sync = pfds.size();
            pfds.push_back(pollfd{sync_ready_r.get(), POLLIN, 0});
        }
        size_t idx_cancel = static_cast<size_t>(-1);
        if (config.cancel_fd >= 0 && !force_terminated) {
            idx_cancel = pfds.size();
            pfds.push_back(pollfd{config.cancel_fd, POLLIN, 0});
        }

        const size_t base_pfds_count = pfds.size();
        if (config.register_extra_poll_fds_cb) {
            config.register_extra_poll_fds_cb(pfds);
        }

        const int pr = ::poll(pfds.data(), pfds.size(), timeout_ms);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            res.supervision_infrastructure_failure = true;
            res.error_code = "ERR_POLL_FAILED";
            res.error_message = std::string("poll failed: ") + std::strerror(errno);
            force_terminated = true;
            break;
        }

        if (config.service_extra_poll_fds_cb) {
            std::vector<pollfd> extra_ready(
                pfds.begin() + static_cast<std::ptrdiff_t>(base_pfds_count),
                pfds.end());
            config.service_extra_poll_fds_cb(extra_ready);
        }

        if (!force_terminated &&
            ((config.is_cancelled_cb && config.is_cancelled_cb()) || is_cancel_fd_signaled(config.cancel_fd))) {
            res.cancelled = true;
            initiate_contestant_teardown();
            if (!teardown_active) {
                break;
            }
        }

        if (idx_cancel != static_cast<size_t>(-1) &&
            (pfds[idx_cancel].revents & (POLLIN | POLLERR | POLLHUP)) != 0) {
            res.cancelled = true;
            initiate_contestant_teardown();
            if (!teardown_active) {
                break;
            }
        }

        if (idx_sync != static_cast<size_t>(-1) &&
            (pfds[idx_sync].revents & (POLLIN | POLLHUP | POLLERR)) != 0) {
            drain_sync_pipe();
            if (sync_state == SyncState::Failed) {
                break;
            }
        }

        if (idx_stdin != static_cast<size_t>(-1) &&
            (pfds[idx_stdin].revents & (POLLOUT | POLLERR | POLLHUP)) != 0) {
            while (stdin_offset < config.stdin_bytes.size()) {
                const ssize_t n = ::write(
                    stdin_w.get(),
                    config.stdin_bytes.data() + stdin_offset,
                    config.stdin_bytes.size() - stdin_offset);
                if (n < 0) {
                    if (errno == EINTR) continue;
                    if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                    stdin_w.reset();
                    break;
                }
                stdin_offset += static_cast<size_t>(n);
            }
            if (stdin_w.valid() && stdin_offset >= config.stdin_bytes.size()) {
                stdin_w.reset();
            }
        }

        if (idx_stdout != static_cast<size_t>(-1) &&
            (pfds[idx_stdout].revents & (POLLIN | POLLHUP | POLLERR)) != 0) {
            bool overflowed = false;
            (void)read_pipe_bounded(
                stdout_r.get(), res.stdout_bytes, combined_bytes, config.max_output_bytes, stdout_eof, overflowed);
            if (overflowed) {
                res.output_limit_exceeded = true;
                stdout_r.reset();
                stderr_r.reset();
                initiate_contestant_teardown();
                if (!teardown_active) {
                    break;
                }
            } else if (stdout_eof) {
                stdout_r.reset();
            }
        }

        if (idx_stderr != static_cast<size_t>(-1) &&
            (pfds[idx_stderr].revents & (POLLIN | POLLHUP | POLLERR)) != 0) {
            bool overflowed = false;
            (void)read_pipe_bounded(
                stderr_r.get(), res.stderr_bytes, combined_bytes, config.max_output_bytes, stderr_eof, overflowed);
            if (overflowed) {
                res.output_limit_exceeded = true;
                stdout_r.reset();
                stderr_r.reset();
                initiate_contestant_teardown();
                if (!teardown_active) {
                    break;
                }
            } else if (stderr_eof) {
                stderr_r.reset();
            }
        }

        if ((pfds[idx_pidfd].revents & (POLLIN | POLLERR | POLLHUP)) != 0) {
            siginfo_t si {};
            const int wr = ::waitid(P_PIDFD, static_cast<id_t>(pidfd.get()), &si, WEXITED | WNOHANG);
            if (wr == 0 && si.si_pid == pid) {
                extract_wait_status(si, res);
                break;
            }
        }
    }

    if (!res.exited) {
        emergency_kill_and_reap();
    }

    if (res.terminated_and_reaped) {
        read_exec_err_pipe_nonblocking(exec_err_r.get(), res);
    }
    if (sync_state != SyncState::Failed) {
        drain_sync_pipe();
    }
    if (res.sync_handshake_failed && res.error_code == "ERR_SYNC_UNEXPECTED_EOF" && !res.exec_failed) {
        if (res.exit_code.has_value()) {
            res.error_message += " (supervisor exit_code=" + std::to_string(*res.exit_code) + ")";
        } else if (res.signal_name.has_value()) {
            res.error_message += " (supervisor signal=" + *res.signal_name + ")";
        }
    }
    if (config.inherit_sync_fds && sync_state != SyncState::Completed) {
        if (!(res.cancelled && sync_state == SyncState::Failed && !res.sync_handshake_failed) &&
            !(res.timed_out && sync_state == SyncState::Failed && !res.sync_handshake_failed)) {
            res.sync_handshake_failed = true;
            res.supervision_infrastructure_failure = true;
            if (res.error_code.empty()) {
                res.error_code = "ERR_SYNC_INCOMPLETE";
                res.error_message = "Supervised nsjail exited without completing pre-exec and post-exit sync";
            }
        }
    }

    // Bounded post-exit drain so short-lived processes never lose buffered stdout/stderr,
    // while leaked descendant pipe writers cannot hang the broker indefinitely.
    if (!force_terminated && !res.exec_failed && !res.output_limit_exceeded &&
        !res.supervision_infrastructure_failure &&
        ((stdout_r.valid() && !stdout_eof) || (stderr_r.valid() && !stderr_eof))) {
        const auto drain_deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(config.post_exit_drain_ms);
        while ((stdout_r.valid() && !stdout_eof) || (stderr_r.valid() && !stderr_eof)) {
            const auto now = std::chrono::steady_clock::now();
            if (now >= drain_deadline) {
                break;
            }
            std::vector<pollfd> dp;
            size_t i_out = static_cast<size_t>(-1);
            size_t i_err = static_cast<size_t>(-1);
            if (stdout_r.valid() && !stdout_eof) {
                i_out = dp.size();
                dp.push_back(pollfd{stdout_r.get(), POLLIN, 0});
            }
            if (stderr_r.valid() && !stderr_eof) {
                i_err = dp.size();
                dp.push_back(pollfd{stderr_r.get(), POLLIN, 0});
            }
            const int wait_ms = static_cast<int>(std::min<long long>(
                std::chrono::duration_cast<std::chrono::milliseconds>(drain_deadline - now).count(),
                10LL));
            const int pr = ::poll(dp.data(), dp.size(), wait_ms);
            if (pr <= 0) {
                if (pr < 0 && errno == EINTR) continue;
                break;
            }
            bool any_read = false;
            if (i_out != static_cast<size_t>(-1) && (dp[i_out].revents & (POLLIN | POLLHUP | POLLERR)) != 0) {
                bool overflowed = false;
                (void)read_pipe_bounded(
                    stdout_r.get(), res.stdout_bytes, combined_bytes, config.max_output_bytes, stdout_eof, overflowed);
                any_read = true;
                if (overflowed) {
                    res.output_limit_exceeded = true;
                    break;
                }
                if (stdout_eof) stdout_r.reset();
            }
            if (i_err != static_cast<size_t>(-1) && (dp[i_err].revents & (POLLIN | POLLHUP | POLLERR)) != 0) {
                bool overflowed = false;
                (void)read_pipe_bounded(
                    stderr_r.get(), res.stderr_bytes, combined_bytes, config.max_output_bytes, stderr_eof, overflowed);
                any_read = true;
                if (overflowed) {
                    res.output_limit_exceeded = true;
                    break;
                }
                if (stderr_eof) stderr_r.reset();
            }
            if (!any_read) {
                break;
            }
        }
    }

    const auto end_tp = std::chrono::steady_clock::now();
    res.duration_ms = static_cast<uint64_t>(
        std::max<long long>(0LL, std::chrono::duration_cast<std::chrono::milliseconds>(end_tp - start_tp).count()));
    return res;
}

}  // namespace oj::broker
