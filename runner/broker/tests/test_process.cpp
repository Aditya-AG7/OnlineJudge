#include "process.hpp"
#include "unique_fd.hpp"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <iostream>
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

static bool test_basic_exit_and_signal() {
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "printf 'hello world\\n'; exit 0"};
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.started);
        EXPECT_TRUE(!res.exec_failed);
        EXPECT_TRUE(res.exited);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_EQ(res.exit_code.value_or(-1), 0);
        EXPECT_EQ(res.stdout_bytes, "hello world\n");
    }
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "printf 'err' >&2; exit 42"};
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_EQ(res.exit_code.value_or(-1), 42);
        EXPECT_EQ(res.stderr_bytes, "err");
    }
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "kill -KILL $$"};
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_TRUE(res.signal_num.has_value());
        EXPECT_EQ(res.signal_name.value_or(""), "SIGKILL");
    }
    return true;
}

static bool test_exec_failure_and_exec_fd() {
    {
        ProcessConfig cfg;
        cfg.exec_path = "/nonexistent/oj_missing_binary_xyz";
        cfg.argv = {"oj_missing_binary_xyz"};
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.started);
        EXPECT_TRUE(res.exec_failed);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_EQ(res.error_code, "ERR_EXEC_FAILED");
    }
    {
        UniqueFd sh_fd(::open("/bin/sh", O_RDONLY | O_CLOEXEC));
        EXPECT_TRUE(sh_fd.valid());
        ProcessConfig cfg;
        cfg.exec_fd = sh_fd.get();
        cfg.argv = {"sh", "-c", "printf 'via_execveat'"};
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.started);
        EXPECT_TRUE(!res.exec_failed);
        EXPECT_EQ(res.exit_code.value_or(-1), 0);
        EXPECT_EQ(res.stdout_bytes, "via_execveat");
    }
    return true;
}

static bool test_no_inherited_secret_fds() {
    // Open a non-CLOEXEC pipe at high fd numbers simulating an accidental parent secret fd
    int fds[2] = {-1, -1};
    EXPECT_EQ(::pipe(fds), 0);
    UniqueFd raw_r(fds[0]);
    UniqueFd raw_w(fds[1]);
    EXPECT_EQ(::dup2(raw_r.get(), 17), 17);
    EXPECT_EQ(::dup2(raw_w.get(), 18), 18);
    UniqueFd secret_r(17);
    UniqueFd secret_w(18);
    raw_r.reset();
    raw_w.reset();

    ProcessConfig cfg;
    cfg.exec_path = "/bin/sh";
    cfg.argv = {"sh", "-c", "ls /proc/self/fd"};
    const ProcessResult res = run_supervised_process(cfg);
    EXPECT_TRUE(res.exited);
    EXPECT_EQ(res.exit_code.value_or(-1), 0);

    // Ensure the secret fd numbers are NOT present in child's /proc/self/fd
    const std::string s_r = std::to_string(secret_r.get());
    const std::string s_w = std::to_string(secret_w.get());
    std::string line;
    std::vector<int> seen;
    for (char c : res.stdout_bytes) {
        if (c == '\n') {
            if (!line.empty()) {
                seen.push_back(std::atoi(line.c_str()));
                line.clear();
            }
        } else {
            line.push_back(c);
        }
    }
    for (int fd : seen) {
        EXPECT_TRUE(fd != secret_r.get());
        EXPECT_TRUE(fd != secret_w.get());
        (void)s_r;
        (void)s_w;
    }
    return true;
}

static bool test_stdin_partial_and_early_close() {
    // 1. Large 256 KiB stdin echoed via cat
    std::string big_in(262144u, 'A');
    for (size_t i = 0; i < big_in.size(); i += 97u) {
        big_in[i] = static_cast<char>('0' + (i % 10));
    }
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/cat";
        cfg.argv = {"cat"};
        cfg.stdin_bytes = big_in;
        cfg.deadline_ms = 3000;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_EQ(res.exit_code.value_or(-1), 0);
        EXPECT_EQ(res.stdout_bytes, big_in);
    }
    // 2. Child closes stdin immediately without reading -> EPIPE handled cleanly without SIGPIPE crash
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "exec <&-; printf 'closed_early'; exit 0"};
        cfg.stdin_bytes = big_in;
        cfg.deadline_ms = 2000;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_EQ(res.exit_code.value_or(-1), 0);
        EXPECT_EQ(res.stdout_bytes, "closed_early");
    }
    return true;
}

static bool test_binary_and_simultaneous_streams() {
    // Binary bytes including NUL and 0xff on stdout and simultaneous stderr
    ProcessConfig cfg;
    cfg.exec_path = "/bin/sh";
    cfg.argv = {"sh", "-c", "printf 'A\\000\\377B'; printf 'ERR123' >&2"};
    const ProcessResult res = run_supervised_process(cfg);
    EXPECT_TRUE(res.exited);
    EXPECT_EQ(res.exit_code.value_or(-1), 0);
    EXPECT_EQ(res.stdout_bytes.size(), 4u);
    EXPECT_EQ(res.stdout_bytes[0], 'A');
    EXPECT_EQ(res.stdout_bytes[1], '\0');
    EXPECT_EQ(static_cast<unsigned char>(res.stdout_bytes[2]), 0xFFu);
    EXPECT_EQ(res.stdout_bytes[3], 'B');
    EXPECT_EQ(res.stderr_bytes, "ERR123");
    return true;
}

static bool test_deadline_and_output_limit() {
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "sleep 5"};
        cfg.deadline_ms = 120;
        bool cg_killed = false;
        cfg.kill_cgroup_cb = [&](std::string&, std::string&) { cg_killed = true; return true; };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.timed_out);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_TRUE(cg_killed);
        EXPECT_TRUE(res.duration_ms < 1500u);
    }
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "while true; do printf '0123456789abcdef'; done"};
        cfg.max_output_bytes = 512;
        cfg.deadline_ms = 3000;
        bool cg_killed = false;
        cfg.kill_cgroup_cb = [&](std::string&, std::string&) { cg_killed = true; return true; };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.output_limit_exceeded);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_TRUE(cg_killed);
        EXPECT_TRUE(res.stdout_bytes.size() + res.stderr_bytes.size() <= 512u);
    }
    return true;
}

static bool test_cancellation_and_descendant_pipe_drain() {
    // 1. Cancel via cancel_fd pipe
    {
        int cpipe[2] = {-1, -1};
        EXPECT_EQ(::pipe2(cpipe, O_CLOEXEC | O_NONBLOCK), 0);
        UniqueFd cancel_r(cpipe[0]);
        UniqueFd cancel_w(cpipe[1]);

        std::thread canceler([&]() {
            std::this_thread::sleep_for(std::chrono::milliseconds(80));
            const char c = 'X';
            const ssize_t wr = ::write(cancel_w.get(), &c, 1);
            (void)wr;
        });

        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "sleep 5"};
        cfg.deadline_ms = 5000;
        cfg.cancel_fd = cancel_r.get();
        bool cg_killed = false;
        cfg.kill_cgroup_cb = [&](std::string&, std::string&) { cg_killed = true; return true; };

        const ProcessResult res = run_supervised_process(cfg);
        canceler.join();

        EXPECT_TRUE(res.cancelled);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_TRUE(cg_killed);
        EXPECT_TRUE(res.duration_ms < 1500u);
    }

    // 2. Descendant holding stdout fd open must NOT hang broker past post_exit_drain_ms
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "(sleep 3) & printf 'parent_done'; exit 0"};
        cfg.deadline_ms = 4000;
        cfg.post_exit_drain_ms = 30;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_EQ(res.exit_code.value_or(-1), 0);
        EXPECT_EQ(res.stdout_bytes, "parent_done");
        EXPECT_TRUE(res.duration_ms < 1000u);
    }
    return true;
}

static bool test_sync_pipe_handshake() {
    // Success handshake: child writes PID\n on fd 4, waits for 'G' on fd 5, writes E\n on fd 4, waits for 'C' on fd 5.
    {
        std::vector<std::string> events;
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {
            "sh",
            "-c",
            "printf '12345\\n' >&4; "
            "dd bs=1 count=1 <&5 2>/dev/null | grep -q G || exit 11; "
            "printf 'ran_ok'; "
            "printf 'E\\n' >&4; "
            "dd bs=1 count=1 <&5 2>/dev/null | grep -q C || exit 12; "
            "exit 0"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 2000;
        cfg.sync_callbacks.on_pre_exec = [&](pid_t child_pid, std::string&, std::string&) {
            events.push_back("pre:" + std::to_string(child_pid));
            return true;
        };
        cfg.sync_callbacks.on_post_exit_before_rmdir = [&](std::string&, std::string&) {
            events.push_back("post");
            return true;
        };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_EQ(res.exit_code.value_or(-1), 0);
        EXPECT_EQ(res.stdout_bytes, "ran_ok");
        EXPECT_TRUE(!res.sync_handshake_failed);
        EXPECT_EQ(events.size(), 2u);
        EXPECT_EQ(events[0], "pre:12345");
        EXPECT_EQ(events[1], "post");
    }

    // Abort on pre_exec failure
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "printf '12345\\n' >&4; sleep 2; printf 'should_not_run'"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 2000;
        cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string& ec, std::string& em) {
            ec = "ERR_LIMIT_MISMATCH";
            em = "Simulated cgroup verification failure";
            return false;
        };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_EQ(res.error_code, "ERR_LIMIT_MISMATCH");
        EXPECT_EQ(res.stdout_bytes, "");
    }
    return true;
}

static bool test_sync_state_machine_and_teardown_paths() {
    // 1. Out-of-order "E\n" before pre-exec PID
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "printf 'E\\n' >&4; sleep 1"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 1500;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_EQ(res.error_code, "ERR_SYNC_OUT_OF_ORDER");
        EXPECT_TRUE(res.terminated_and_reaped);
    }

    // 2. Duplicate post-exit "E\n" event
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {
            "sh", "-c",
            "printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; "
            "printf 'E\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; "
            "printf 'E\\n' >&4; sleep 1"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 1500;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_EQ(res.error_code, "ERR_SYNC_DUPLICATE");
        EXPECT_TRUE(res.terminated_and_reaped);
    }

    // 3. Oversized sync line (> 64 bytes)
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {
            "sh", "-c",
            "printf '1234567890123456789012345678901234567890123456789012345678901234567890\\n' >&4; sleep 1"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 1500;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_EQ(res.error_code, "ERR_SYNC_OVERSIZED");
        EXPECT_TRUE(res.terminated_and_reaped);
    }

    // 4. Unexpected EOF on sync pipe without post-exit event
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; exec 4>&-; exit 0"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 1500;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_EQ(res.error_code, "ERR_SYNC_UNEXPECTED_EOF");
        EXPECT_TRUE(res.terminated_and_reaped);
    }

    // 5. Cancellation right before pre-exec authorization: must send 'F' (never 'G')
    {
        std::atomic<int> poll_checks{0};
        bool pre_exec_called = false;
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {
            "sh", "-c",
            "printf '12345\\n' >&4; "
            "dd bs=1 count=1 <&5 2>/dev/null | grep -q G && printf 'GOT_G'; "
            "exit 0"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 2000;
        // Return false on the initial loop check, then true when process_sync_line re-checks before sending 'G'
        cfg.is_cancelled_cb = [&]() { return poll_checks.fetch_add(1) >= 1; };
        cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) {
            pre_exec_called = true;
            return true;
        };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.cancelled);
        EXPECT_TRUE(!pre_exec_called);
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_TRUE(res.stdout_bytes != "GOT_G");
    }

    // 6. Timeout with post-exit telemetry handshake preserved (cgroup killed, supervisor completes "E\n" -> 'C')
    {
        bool cg_killed = false;
        bool post_exit_called = false;
        int kill_pipe[2] = {-1, -1};
        EXPECT_EQ(::pipe2(kill_pipe, O_CLOEXEC), 0);
        UniqueFd kr(kill_pipe[0]);
        UniqueFd kw(kill_pipe[1]);
        // Pass kr via fd? Simpler: supervisor shell polls/waits for "E" or sleeps until deadline triggers kill_cgroup_cb
        // which writes a byte to a shared temp file or pipe? No, child doesn't inherit kw; use a temp file path!
        char tmp_path[] = "/tmp/oj_to_XXXXXX";
        const int tfd = ::mkstemp(tmp_path);
        EXPECT_TRUE(tfd >= 0);
        ::close(tfd);
        ::unlink(tmp_path);

        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {
            "sh", "-c",
            std::string("printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; "
                        "while [ ! -f '") + tmp_path + "' ]; do sleep 0.02; done; "
                        "printf 'E\\n' >&4; dd bs=1 count=1 <&5 2>/dev/null | grep -q C || exit 19; exit 0"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 120;
        cfg.teardown_timeout_ms = 1500;
        cfg.kill_cgroup_cb = [&](std::string&, std::string&) {
            cg_killed = true;
            const int fd = ::open(tmp_path, O_CREAT | O_WRONLY, 0600);
            if (fd >= 0) ::close(fd);
            return true;
        };
        cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) { return true; };
        cfg.sync_callbacks.on_post_exit_before_rmdir = [&](std::string&, std::string&) {
            post_exit_called = true;
            return true;
        };
        const ProcessResult res = run_supervised_process(cfg);
        ::unlink(tmp_path);
        EXPECT_TRUE(res.timed_out);
        EXPECT_TRUE(cg_killed);
        EXPECT_TRUE(post_exit_called);
        EXPECT_TRUE(!res.sync_handshake_failed);
        EXPECT_TRUE(!res.supervision_infrastructure_failure);
        EXPECT_TRUE(res.terminated_and_reaped);
    }

    // 7. Output overflow with post-exit telemetry handshake preserved
    {
        bool cg_killed = false;
        bool post_exit_called = false;
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {
            "sh", "-c",
            "printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; "
            "printf '%02000d' 0; "
            "printf 'E\\n' >&4; dd bs=1 count=1 <&5 2>/dev/null | grep -q C || exit 20; exit 0"};
        cfg.inherit_sync_fds = true;
        cfg.max_output_bytes = 256;
        cfg.deadline_ms = 2000;
        cfg.teardown_timeout_ms = 1500;
        cfg.kill_cgroup_cb = [&](std::string&, std::string&) { cg_killed = true; return true; };
        cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) { return true; };
        cfg.sync_callbacks.on_post_exit_before_rmdir = [&](std::string&, std::string&) {
            post_exit_called = true;
            return true;
        };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.output_limit_exceeded);
        EXPECT_TRUE(cg_killed);
        EXPECT_TRUE(post_exit_called);
        EXPECT_TRUE(!res.sync_handshake_failed);
        EXPECT_TRUE(!res.supervision_infrastructure_failure);
        EXPECT_TRUE(res.terminated_and_reaped);
    }

    // 8. Missing post-exit "E\n" after timeout -> teardown_timeout_ms expires -> emergency supervisor SIGKILL
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; sleep 5"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 80;
        cfg.teardown_timeout_ms = 120;
        cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) { return true; };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.timed_out);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_EQ(res.error_code, "ERR_TEARDOWN_TIMEOUT");
        EXPECT_TRUE(res.terminated_and_reaped);
        EXPECT_TRUE(res.duration_ms < 1500u);
    }
    return true;
}

static bool test_pre_exec_cancel_race() {
    std::atomic<bool> cancel_now{false};
    bool pre_exec_ran = false;
    ProcessConfig cfg;
    cfg.exec_path = "/bin/sh";
    cfg.argv = {
        "sh", "-c",
        "printf '12345\\n' >&4; "
        "dd bs=1 count=1 <&5 2>/dev/null | grep -q G && printf 'GOT_G'; "
        "exit 0"};
    cfg.inherit_sync_fds = true;
    cfg.deadline_ms = 2000;
    cfg.is_cancelled_cb = [&]() { return cancel_now.load(); };
    cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) {
        pre_exec_ran = true;
        cancel_now.store(true);
        return true;
    };
    const ProcessResult res = run_supervised_process(cfg);
    EXPECT_TRUE(pre_exec_ran);
    EXPECT_TRUE(res.cancelled);
    EXPECT_TRUE(!res.execution_authorized);
    EXPECT_TRUE(res.terminated_and_reaped);
    EXPECT_TRUE(res.stdout_bytes != "GOT_G");
    return true;
}

static bool test_pre_exec_deadline_race() {
    bool pre_exec_ran = false;
    ProcessConfig cfg;
    cfg.exec_path = "/bin/sh";
    cfg.argv = {
        "sh", "-c",
        "printf '12345\\n' >&4; "
        "dd bs=1 count=1 <&5 2>/dev/null | grep -q G && printf 'GOT_G'; "
        "exit 0"};
    cfg.inherit_sync_fds = true;
    // Allow ample startup time to enter on_pre_exec(), then expire deadline inside on_pre_exec()
    cfg.deadline_ms = 250;
    cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) {
        pre_exec_ran = true;
        std::this_thread::sleep_for(std::chrono::milliseconds(300));
        return true;
    };
    const ProcessResult res = run_supervised_process(cfg);
    EXPECT_TRUE(pre_exec_ran);
    EXPECT_TRUE(res.timed_out);
    EXPECT_TRUE(!res.execution_authorized);
    EXPECT_TRUE(res.terminated_and_reaped);
    EXPECT_TRUE(res.stdout_bytes != "GOT_G");
    return true;
}

static bool test_cgroup_kill_failure_propagation() {
    ProcessConfig cfg;
    cfg.exec_path = "/bin/sh";
    cfg.argv = {"sh", "-c", "printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; sleep 2"};
    cfg.inherit_sync_fds = true;
    cfg.deadline_ms = 80;
    cfg.teardown_timeout_ms = 120;
    cfg.kill_cgroup_cb = [&](std::string& ec, std::string& em) {
        ec = "CGROUP_KILL_FAILED";
        em = "Injected cgroup.kill failure";
        return false;
    };
    cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) { return true; };
    const ProcessResult res = run_supervised_process(cfg);
    EXPECT_TRUE(res.timed_out);
    EXPECT_TRUE(res.cgroup_kill_failed);
    EXPECT_TRUE(res.supervision_infrastructure_failure);
    EXPECT_EQ(res.error_code, "CGROUP_KILL_FAILED");
    return true;
}

static bool test_sync_eof_stages_and_fd_collision() {
    // 1. EOF before pre-exec handshake (supervisor exits early with status 7)
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "exit 7"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 1000;
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_EQ(res.exit_code.value_or(-1), 7);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_EQ(res.error_code, "ERR_SYNC_UNEXPECTED_EOF");
        EXPECT_TRUE(res.error_message.find("before pre-exec handshake") != std::string::npos);
        EXPECT_TRUE(res.error_message.find("supervisor exit_code=7") != std::string::npos);
    }

    // 2. EOF after pre-exec before post-exit handshake
    {
        ProcessConfig cfg;
        cfg.exec_path = "/bin/sh";
        cfg.argv = {"sh", "-c", "printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; exit 9"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 1000;
        cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) { return true; };
        const ProcessResult res = run_supervised_process(cfg);
        EXPECT_TRUE(res.exited);
        EXPECT_EQ(res.exit_code.value_or(-1), 9);
        EXPECT_TRUE(res.execution_authorized);
        EXPECT_TRUE(res.sync_handshake_failed);
        EXPECT_TRUE(res.supervision_infrastructure_failure);
        EXPECT_EQ(res.error_code, "ERR_SYNC_UNEXPECTED_EOF");
        EXPECT_TRUE(res.error_message.find("before post-exit handshake") != std::string::npos);
        EXPECT_TRUE(res.error_message.find("supervisor exit_code=9") != std::string::npos);
    }

    // 3. Descriptor remapping collision: exec_fd == 4 (collides with sync_ready_w=4 / sync_ack_r=5)
    {
        const int raw_fd = ::open("/bin/sh", O_RDONLY | O_CLOEXEC);
        EXPECT_TRUE(raw_fd >= 0);
        int target_fd = 4;
        const bool had_4 = (::fcntl(target_fd, F_GETFD) >= 0);
        int saved_4 = -1;
        if (had_4) {
            saved_4 = ::dup(target_fd);
            EXPECT_TRUE(saved_4 >= 0);
        }
        EXPECT_EQ(::dup2(raw_fd, target_fd), target_fd);
        ::close(raw_fd);

        bool pre_ran = false;
        bool post_ran = false;
        ProcessConfig cfg;
        cfg.exec_fd = target_fd;
        cfg.argv = {"sh", "-c", "printf '12345\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; printf 'E\\n' >&4; dd bs=1 count=1 <&5 >/dev/null 2>&1; printf 'ok'"};
        cfg.inherit_sync_fds = true;
        cfg.deadline_ms = 2000;
        cfg.sync_callbacks.on_pre_exec = [&](pid_t, std::string&, std::string&) { pre_ran = true; return true; };
        cfg.sync_callbacks.on_post_exit_before_rmdir = [&](std::string&, std::string&) { post_ran = true; return true; };
        const ProcessResult res = run_supervised_process(cfg);

        if (had_4) {
            ::dup2(saved_4, target_fd);
            ::close(saved_4);
        } else {
            ::close(target_fd);
        }

        EXPECT_TRUE(pre_ran);
        EXPECT_TRUE(post_ran);
        EXPECT_TRUE(res.execution_authorized);
        EXPECT_TRUE(!res.sync_handshake_failed);
        EXPECT_TRUE(!res.supervision_infrastructure_failure);
        EXPECT_EQ(res.stdout_bytes, "ok");
    }
    return true;
}

int main() {
    std::cout << "Running Phase 11.1.7C.3 Process Supervision Tests..." << std::endl;
    if (!test_basic_exit_and_signal()) return 1;
    if (!test_exec_failure_and_exec_fd()) return 1;
    if (!test_no_inherited_secret_fds()) return 1;
    if (!test_stdin_partial_and_early_close()) return 1;
    if (!test_binary_and_simultaneous_streams()) return 1;
    if (!test_deadline_and_output_limit()) return 1;
    if (!test_cancellation_and_descendant_pipe_drain()) return 1;
    if (!test_sync_pipe_handshake()) return 1;
    if (!test_sync_state_machine_and_teardown_paths()) return 1;
    if (!test_pre_exec_cancel_race()) return 1;
    if (!test_pre_exec_deadline_race()) return 1;
    if (!test_cgroup_kill_failure_propagation()) return 1;
    if (!test_sync_eof_stages_and_fd_collision()) return 1;
    std::cout << "All Phase 11.1.7C.3 Process Supervision Tests PASSED." << std::endl;
    return 0;
}
