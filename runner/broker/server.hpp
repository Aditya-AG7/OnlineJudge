#pragma once

#include "cgroups.hpp"
#include "filesystem.hpp"
#include "ipc.hpp"
#include "lifecycle.hpp"
#include "protocol.hpp"
#include "release.hpp"
#include "sandbox.hpp"
#include "state.hpp"
#include "unique_fd.hpp"
#include "workspace.hpp"

#include <poll.h>
#include <sys/types.h>

#include <array>
#include <chrono>
#include <cstdint>
#include <deque>
#include <optional>
#include <string>
#include <unordered_map>

namespace oj::broker {

inline constexpr size_t kMaxHandshakePayloadBytes = 1024u;
inline constexpr uint32_t kDefaultHandshakeTimeoutMs = 5000u;
inline constexpr uint32_t kDefaultTotalJobLifetimeMs = 180000u;
inline constexpr uint32_t kHardMaxJobLifetimeMs = 600000u;
inline constexpr uint32_t kDefaultInterPhaseIdleTimeoutMs = 10000u;
inline constexpr size_t kMaxRecentRequestHistory = 64u;
inline constexpr size_t kMaxPendingWriteBufferBytes = kFrameHeaderBytes + kMaxFramePayloadBytes;
inline constexpr size_t kMaxAcceptsPerTick = 4u;
inline constexpr size_t kMaxReadBytesPerTick = 65536u;
inline constexpr size_t kMaxFramesPerTick = 4u;
inline constexpr size_t kMaxWriteBytesPerTick = 65536u;

struct BrokerServerConfig {
    std::string socket_dir = "/run/onlinejudge-broker";
    std::string socket_filename = "broker.sock";

    uid_t authorized_peer_uid = static_cast<uid_t>(-1);
    uid_t expected_socket_dir_uid = 0;
    gid_t expected_socket_dir_gid = 0;
    mode_t socket_dir_mode = 0750;
    mode_t socket_mode = 0660;
    bool enforce_socket_gid = true;
    AncestorWritablePolicy ancestor_policy = AncestorWritablePolicy::StrictRootOnly;
    bool allow_unlink_stale_socket = true;

    uint32_t handshake_timeout_ms = kDefaultHandshakeTimeoutMs;
    size_t handshake_max_bytes = kMaxHandshakePayloadBytes;
    uint32_t initial_frame_timeout_ms = static_cast<uint32_t>(kInitialFrameDeadlineMs);
    uint32_t incomplete_frame_timeout_ms = static_cast<uint32_t>(kIncompleteFrameDeadlineMs);
    uint32_t response_write_timeout_ms = static_cast<uint32_t>(kResponseWriteDeadlineMs);
    uint32_t total_job_lifetime_ms = kDefaultTotalJobLifetimeMs;
    uint32_t inter_phase_idle_timeout_ms = kDefaultInterPhaseIdleTimeoutMs;
    size_t max_recent_request_statuses = kMaxRecentRequestHistory;

    int signal_read_fd = -1;
    RandomBytesFn random_bytes = system_getrandom_bytes;
};

struct ServerStartResult {
    bool ok = false;
    std::string error_code;
    std::string error_message;
    std::string socket_path;
};

bool resolve_account_uid_gid(
    const std::string& username,
    uid_t& out_uid,
    gid_t& out_gid,
    std::string& err);

bool send_systemd_notify(const std::string& message);

class BrokerServer {
public:
    BrokerServer(
        BrokerServerConfig config,
        const PinnedRelease& release,
        BrokerAdmissionCoordinator& coordinator,
        CgroupManager& cgroups,
        SandboxRunner& sandbox);

    ~BrokerServer();

    BrokerServer(const BrokerServer&) = delete;
    BrokerServer& operator=(const BrokerServer&) = delete;

    ServerStartResult start();
    void stop_accepting();
    void request_shutdown();

    // Runs one nonblocking poll/service cycle; returns false if shutdown is complete.
    bool poll_once(int timeout_ms);

    // Runs until shutdown is requested and all active work/cleanup completes.
    // Returns 0 on clean shutdown, non-zero if dirty state was preserved or shutdown failed.
    int run();

    bool is_ready() noexcept;
    bool is_shutdown_requested() const noexcept { return shutdown_requested_; }
    std::string socket_path() const;
    size_t active_connection_count() const noexcept;
    std::optional<std::string> current_session_id() const;

private:
    struct ClientConn {
        bool occupied = false;
        UniqueFd fd;
        uint64_t connection_id = 0;
        bool handshaken = false;
        ChannelRole role = ChannelRole::Control;
        std::string session_id;
        uint64_t session_generation = 0;
        FrameDecoder decoder;
        std::string read_buf;
        size_t read_off = 0;
        std::string write_buf;
        size_t write_off = 0;
        size_t pending_response_count = 0;
        bool close_after_write = false;
        std::chrono::steady_clock::time_point accepted_tp;
        std::chrono::steady_clock::time_point last_activity_tp;
        std::chrono::steady_clock::time_point frame_started_tp;
        std::chrono::steady_clock::time_point write_started_tp;
        bool has_partial_or_idle_timer = false;
    };

    struct PendingCancelRequest {
        bool active = false;
        uint64_t connection_id = 0;
        uint64_t session_generation = 0;
        IpcRequest req;
    };

    struct PendingRunPhase {
        bool active = false;
        uint64_t connection_id = 0;
        uint64_t session_generation = 0;
        IpcRequest req;
    };

    void unlink_owned_socket_if_verified() noexcept;
    void invalidate_session_and_close_control();
    void handle_response_serialization_failure(
        size_t slot_idx,
        bool mutating_op,
        const std::string& job_id,
        const std::string& context);

    void accept_pending_connections();
    void close_client_slot(size_t slot_idx, bool trigger_owner_loss_cleanup);
    void handle_client_read(size_t slot_idx);
    void handle_client_write(size_t slot_idx);
    void check_client_and_job_deadlines();
    void service_signal_fd();

    void handle_handshake_frame(size_t slot_idx, const std::string& frame);
    void handle_protocol_frame(size_t slot_idx, const std::string& frame);

    void queue_frame_to_slot(size_t slot_idx, const std::string& json_payload, bool close_after = false);
    void queue_error_to_slot(
        size_t slot_idx,
        IpcOp op,
        const std::string& request_id,
        const std::string& session_id,
        uint64_t seq,
        const std::string& code,
        const std::string& message,
        bool retryable = false,
        bool close_after = false);

    void record_request_status(
        const std::string& request_id,
        const std::string& status,
        bool is_duplicate_or_stale_rejection = false);
    std::optional<std::string> lookup_request_status(const std::string& request_id) const;

    void register_cooperative_poll_fds(std::vector<pollfd>& pfds);
    void service_cooperative_poll_fds(const std::vector<pollfd>& ready_pfds);

    void signal_active_phase_cancel();
    void drain_cancel_pipe();
    void execute_pending_run_phase();
    void cleanup_active_job_locked(bool is_cancel, bool invalidate_session_on_clean);

    ClientConn* find_client_by_id(uint64_t connection_id);
    size_t find_slot_by_id(uint64_t connection_id) const;

    BrokerServerConfig config_;
    const PinnedRelease& release_;
    BrokerAdmissionCoordinator& coordinator_;
    CgroupManager& cgroups_;
    SandboxRunner& sandbox_;

    PinnedDir socket_dir_;
    UniqueFd listen_fd_;
    UniqueFd cancel_pipe_r_;
    UniqueFd cancel_pipe_w_;

    ConnectionRegistry conn_registry_;
    std::optional<RequestSequencer> sequencer_;
    uint64_t session_generation_ = 0;
    std::array<ClientConn, kMaxProductionIpcConnections> clients_{};
    uint64_t next_connection_id_ = 1;

    bool owns_socket_ = false;
    dev_t owned_socket_dev_ = 0;
    ino_t owned_socket_ino_ = 0;
    uid_t owned_socket_uid_ = 0;

    JobWorkspaceRecord active_workspace_;
    bool active_phase_running_ = false;
    bool active_phase_cancel_latched_ = false;
    bool owner_disconnect_cancel_pending_ = false;
    bool shutdown_requested_ = false;
    bool started_ = false;

    PendingRunPhase pending_run_phase_;
    PendingCancelRequest pending_cancel_;

    std::chrono::steady_clock::time_point job_admitted_tp_{};
    std::chrono::steady_clock::time_point inter_phase_last_tp_{};

    std::deque<std::string> recent_request_order_;
    std::unordered_map<std::string, std::string> recent_request_statuses_;

    // Cooperative poll mapping for active run_phase
    size_t coop_listen_idx_ = static_cast<size_t>(-1);
    size_t coop_sig_idx_ = static_cast<size_t>(-1);
    std::array<size_t, kMaxProductionIpcConnections> coop_client_idx_{
        static_cast<size_t>(-1), static_cast<size_t>(-1)};
    std::array<uint64_t, kMaxProductionIpcConnections> coop_client_conn_id_{0, 0};
};

}  // namespace oj::broker
