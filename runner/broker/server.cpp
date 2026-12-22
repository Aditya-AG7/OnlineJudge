#include "server.hpp"

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cstring>

namespace oj::broker {

namespace {

bool is_safe_socket_filename(std::string_view name) {
    return !name.empty() && name.size() <= 64u &&
           name.find('/') == std::string_view::npos &&
           name.find('\0') == std::string_view::npos &&
           name != "." && name != "..";
}

bool is_valid_ascii_session_id(std::string_view sv) {
    if (sv.empty() || sv.size() > kMaxIdentifierLength) {
        return false;
    }
    for (unsigned char ch : sv) {
        if (ch < 0x21u || ch > 0x7Eu) {
            return false;
        }
    }
    return true;
}

bool parse_and_validate_hello(
    std::string_view payload,
    ChannelRole& out_role,
    std::optional<std::string>& out_session_id,
    ProtocolError& err) {
    out_session_id.reset();
    if (payload.size() > kMaxHandshakePayloadBytes) {
        err = ProtocolError{ProtocolErrorCode::OversizedPayloadField, "Handshake payload exceeds 1024-byte limit"};
        return false;
    }
    nlohmann::json obj;
    if (!parse_strict_json_object(payload, obj, err, kMaxHandshakePayloadBytes)) {
        return false;
    }
    if (!obj.contains("protocol_version") || !obj.contains("op") || !obj.contains("channel")) {
        err = ProtocolError{ProtocolErrorCode::MissingRequiredField, "Handshake missing required field"};
        return false;
    }
    const auto& pv = obj.at("protocol_version");
    if (!pv.is_number_integer() || pv.is_boolean() || pv.get<int64_t>() != static_cast<int64_t>(kProtocolVersion)) {
        err = ProtocolError{ProtocolErrorCode::UnsupportedProtocolVersion, "Handshake protocol_version must be 1"};
        return false;
    }
    const auto& op_v = obj.at("op");
    if (!op_v.is_string() || op_v.get<std::string>() != "hello") {
        err = ProtocolError{ProtocolErrorCode::UnsupportedOperation, "Initial frame must be hello handshake"};
        return false;
    }
    const auto& ch_v = obj.at("channel");
    if (!ch_v.is_string()) {
        err = ProtocolError{ProtocolErrorCode::InvalidFieldType, "Handshake channel must be a string"};
        return false;
    }
    const std::string ch = ch_v.get<std::string>();
    if (ch == "execution") {
        if (obj.size() != 3u) {
            err = ProtocolError{ProtocolErrorCode::UnknownField, "Unexpected field in execution handshake"};
            return false;
        }
        out_role = ChannelRole::Execution;
        return true;
    }
    if (ch == "control") {
        if (!obj.contains("session_id")) {
            err = ProtocolError{ProtocolErrorCode::MissingRequiredField, "Control handshake requires session_id"};
            return false;
        }
        if (obj.size() != 4u) {
            err = ProtocolError{ProtocolErrorCode::UnknownField, "Unexpected field in control handshake"};
            return false;
        }
        const auto& sid_v = obj.at("session_id");
        if (!sid_v.is_string()) {
            err = ProtocolError{ProtocolErrorCode::InvalidFieldType, "Control handshake session_id must be a string"};
            return false;
        }
        const std::string sid = sid_v.get<std::string>();
        if (!is_valid_ascii_session_id(sid)) {
            err = ProtocolError{ProtocolErrorCode::InvalidIdentifier, "Invalid control handshake session_id"};
            return false;
        }
        out_role = ChannelRole::Control;
        out_session_id = sid;
        return true;
    }

    err = ProtocolError{ProtocolErrorCode::InvalidFieldType, "Handshake channel must be 'execution' or 'control'"};
    return false;
}

std::string serialize_hello_response(ChannelRole role, const std::string& session_id) {
    nlohmann::json j = {
        {"protocol_version", kProtocolVersion},
        {"op", "hello"},
        {"channel", to_string(role)},
        {"ok", true},
        {"session_id", session_id},
    };
    return j.dump();
}

}  // namespace

bool resolve_account_uid_gid(
    const std::string& username,
    uid_t& out_uid,
    gid_t& out_gid,
    std::string& err) {
    if (username.empty()) {
        err = "Account username cannot be empty";
        return false;
    }
    long bufsize = ::sysconf(_SC_GETPW_R_SIZE_MAX);
    if (bufsize <= 0) {
        bufsize = 16384L;
    }
    std::vector<char> buf(static_cast<size_t>(bufsize));
    struct passwd pwd {};
    struct passwd* result = nullptr;
    const int rc = ::getpwnam_r(username.c_str(), &pwd, buf.data(), buf.size(), &result);
    if (rc != 0 || result == nullptr) {
        err = "Failed to resolve host account '" + username + "'";
        return false;
    }
    out_uid = pwd.pw_uid;
    out_gid = pwd.pw_gid;
    return true;
}

bool send_systemd_notify(const std::string& message) {
    const char* sock_env = std::getenv("NOTIFY_SOCKET");
    if (!sock_env || sock_env[0] == '\0') {
        return true;
    }
    const std::string addr_str(sock_env);
    if (addr_str.size() >= sizeof(sockaddr_un::sun_path)) {
        return false;
    }
    UniqueFd fd(::socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0));
    if (!fd.valid()) {
        return false;
    }
    sockaddr_un un {};
    un.sun_family = AF_UNIX;
    if (addr_str[0] == '@') {
        un.sun_path[0] = '\0';
        std::memcpy(un.sun_path + 1, addr_str.data() + 1, addr_str.size() - 1);
    } else {
        std::memcpy(un.sun_path, addr_str.data(), addr_str.size());
    }
    const socklen_t alen = static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + addr_str.size());
    const ssize_t sent = ::sendto(fd.get(), message.data(), message.size(), MSG_NOSIGNAL,
                                  reinterpret_cast<const sockaddr*>(&un), alen);
    return sent == static_cast<ssize_t>(message.size());
}

BrokerServer::BrokerServer(
    BrokerServerConfig config,
    const PinnedRelease& release,
    BrokerAdmissionCoordinator& coordinator,
    CgroupManager& cgroups,
    SandboxRunner& sandbox)
    : config_(std::move(config)),
      release_(release),
      coordinator_(coordinator),
      cgroups_(cgroups),
      sandbox_(sandbox) {
    if (config_.total_job_lifetime_ms == 0 || config_.total_job_lifetime_ms > kHardMaxJobLifetimeMs) {
        config_.total_job_lifetime_ms = kHardMaxJobLifetimeMs;
    }
}

void BrokerServer::unlink_owned_socket_if_verified() noexcept {
    if (!owns_socket_ || !socket_dir_.valid() || !is_safe_socket_filename(config_.socket_filename)) {
        owns_socket_ = false;
        return;
    }
    struct stat st {};
    if (::fstatat(socket_dir_.fd.get(), config_.socket_filename.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0 &&
        S_ISSOCK(st.st_mode) &&
        st.st_dev == owned_socket_dev_ &&
        st.st_ino == owned_socket_ino_ &&
        st.st_uid == owned_socket_uid_) {
        (void)::unlinkat(socket_dir_.fd.get(), config_.socket_filename.c_str(), 0);
    }
    owns_socket_ = false;
}

BrokerServer::~BrokerServer() {
    if (listen_fd_.valid()) {
        listen_fd_.reset();
    }
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (clients_[i].occupied) {
            clients_[i].fd.reset();
            clients_[i].occupied = false;
        }
    }
    unlink_owned_socket_if_verified();
}

std::string BrokerServer::socket_path() const {
    if (config_.socket_dir.empty()) {
        return config_.socket_filename;
    }
    if (config_.socket_dir.back() == '/') {
        return config_.socket_dir + config_.socket_filename;
    }
    return config_.socket_dir + "/" + config_.socket_filename;
}

size_t BrokerServer::active_connection_count() const noexcept {
    size_t count = 0;
    for (const auto& c : clients_) {
        if (c.occupied) {
            ++count;
        }
    }
    return count;
}

std::optional<std::string> BrokerServer::current_session_id() const {
    if (!sequencer_.has_value()) {
        return std::nullopt;
    }
    return sequencer_->session_id();
}

bool BrokerServer::is_ready() noexcept {
    return started_ &&
           !shutdown_requested_ &&
           listen_fd_.valid() &&
           release_.valid() &&
           coordinator_.store().is_ready_for_admission() &&
           cgroups_.verify_ready_for_admission().ok &&
           !coordinator_.lifecycle().is_fatal_infrastructure_failure() &&
           !coordinator_.lifecycle().is_cleanup_failed();
}

ServerStartResult BrokerServer::start() {
    ServerStartResult res;
    if (config_.authorized_peer_uid == static_cast<uid_t>(-1)) {
        res.error_code = "ERR_INVALID_PEER_CONFIG";
        res.error_message = "authorized_peer_uid must be explicitly configured";
        return res;
    }
    if (!is_safe_socket_filename(config_.socket_filename)) {
        res.error_code = "ERR_UNSAFE_PATH";
        res.error_message = "Invalid broker socket filename";
        return res;
    }
    if (!release_.valid()) {
        res.error_code = "ERR_INVALID_RELEASE";
        res.error_message = "PinnedRelease must be valid before starting IPC server";
        return res;
    }
    if (!coordinator_.store().is_ready_for_admission()) {
        res.error_code = "ERR_STATE_NOT_OPEN";
        res.error_message = "BrokerStateStore is not OPEN and ready for admission";
        return res;
    }
    if (!cgroups_.is_hierarchy_initialized()) {
        res.error_code = "CGROUP_NOT_INITIALIZED";
        res.error_message = "CgroupManager hierarchy must be initialized before starting IPC server";
        return res;
    }

    int cpipe[2] = {-1, -1};
    if (::pipe2(cpipe, O_CLOEXEC | O_NONBLOCK) != 0) {
        res.error_code = "ERR_PIPE_FAILED";
        res.error_message = std::string("Failed creating cancel wakeup pipe: ") + std::strerror(errno);
        return res;
    }
    cancel_pipe_r_.reset(cpipe[0]);
    cancel_pipe_w_.reset(cpipe[1]);

    // Pin and validate socket directory
    RootPinOptions root_opts;
    root_opts.ancestor_policy = config_.ancestor_policy;
    root_opts.expected_root_uid = config_.expected_socket_dir_uid;
    root_opts.required_root_mode = config_.socket_dir_mode;
    const FsResult pin_res = pin_trusted_root_dir(config_.socket_dir, root_opts, socket_dir_);
    if (!pin_res.ok) {
        res.error_code = pin_res.error_code;
        res.error_message = "Unsafe or missing socket directory: " + pin_res.error_message;
        return res;
    }

    if (config_.enforce_socket_gid) {
        struct stat dir_st {};
        if (::fstat(socket_dir_.fd.get(), &dir_st) != 0) {
            res.error_code = "ERR_STAT_FAILED";
            res.error_message = "fstat failed on socket directory";
            return res;
        }
        if (dir_st.st_gid != config_.expected_socket_dir_gid) {
            res.error_code = "ERR_UNSAFE_PERMISSIONS";
            res.error_message = "Socket directory GID mismatch";
            return res;
        }
    }

    const std::string full_sock_path = socket_path();
    if (full_sock_path.size() >= sizeof(sockaddr_un::sun_path)) {
        res.error_code = "ERR_UNSAFE_PATH";
        res.error_message = "Socket path exceeds sockaddr_un::sun_path limit";
        return res;
    }

    // Refuse unsafe existing socket paths, symlinks, or unexpected objects; never blindly unlink!
    struct stat existing_st {};
    if (::fstatat(socket_dir_.fd.get(), config_.socket_filename.c_str(), &existing_st, AT_SYMLINK_NOFOLLOW) == 0) {
        if (!S_ISSOCK(existing_st.st_mode)) {
            res.error_code = "ERR_UNSAFE_SOCKET_PATH";
            res.error_message = "Existing non-socket filesystem object at broker socket path";
            return res;
        }
        if (existing_st.st_uid != config_.expected_socket_dir_uid) {
            res.error_code = "ERR_UNSAFE_SOCKET_PATH";
            res.error_message = "Existing socket owned by unexpected UID";
            return res;
        }
        if (!config_.allow_unlink_stale_socket) {
            res.error_code = "ERR_SOCKET_EXISTS";
            res.error_message = "Existing socket file refuses blind unlink";
            return res;
        }
        // Probe whether another broker instance is actively listening
        UniqueFd probe_fd(::socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0));
        if (!probe_fd.valid()) {
            res.error_code = "ERR_SOCKET_FAILED";
            res.error_message = "Failed creating probe socket";
            return res;
        }
        sockaddr_un probe_addr {};
        probe_addr.sun_family = AF_UNIX;
        std::memcpy(probe_addr.sun_path, full_sock_path.data(), full_sock_path.size());
        const int cr = ::connect(probe_fd.get(), reinterpret_cast<const sockaddr*>(&probe_addr),
                                 static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + full_sock_path.size()));
        if (cr == 0 || (cr < 0 && errno != ECONNREFUSED)) {
            res.error_code = "ERR_SOCKET_IN_USE";
            res.error_message = "Existing broker socket appears active or unverified";
            return res;
        }
        if (::unlinkat(socket_dir_.fd.get(), config_.socket_filename.c_str(), 0) != 0) {
            res.error_code = "ERR_UNLINK_FAILED";
            res.error_message = std::string("Failed removing stale verified socket: ") + std::strerror(errno);
            return res;
        }
    } else if (errno != ENOENT) {
        res.error_code = "ERR_STAT_FAILED";
        res.error_message = std::string("fstatat failed inspecting socket path: ") + std::strerror(errno);
        return res;
    }

    UniqueFd lfd(::socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0));
    if (!lfd.valid()) {
        res.error_code = "ERR_SOCKET_FAILED";
        res.error_message = std::string("socket() failed: ") + std::strerror(errno);
        return res;
    }

    sockaddr_un addr {};
    addr.sun_family = AF_UNIX;
    std::memcpy(addr.sun_path, full_sock_path.data(), full_sock_path.size());
    if (::bind(lfd.get(), reinterpret_cast<const sockaddr*>(&addr),
               static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + full_sock_path.size())) != 0) {
        res.error_code = "ERR_BIND_FAILED";
        res.error_message = std::string("bind() failed: ") + std::strerror(errno);
        return res;
    }

    struct stat bound_st {};
    if (::fstatat(socket_dir_.fd.get(), config_.socket_filename.c_str(), &bound_st, AT_SYMLINK_NOFOLLOW) != 0 ||
        !S_ISSOCK(bound_st.st_mode)) {
        res.error_code = "ERR_UNSAFE_SOCKET_PATH";
        res.error_message = "Newly bound socket failed post-bind fstatat verification";
        return res;
    }
    owns_socket_ = true;
    owned_socket_dev_ = bound_st.st_dev;
    owned_socket_ino_ = bound_st.st_ino;
    owned_socket_uid_ = bound_st.st_uid;

    if (::fchmodat(socket_dir_.fd.get(), config_.socket_filename.c_str(), config_.socket_mode, AT_SYMLINK_NOFOLLOW) != 0) {
        unlink_owned_socket_if_verified();
        res.error_code = "ERR_CHMOD_FAILED";
        res.error_message = std::string("Failed setting socket mode: ") + std::strerror(errno);
        return res;
    }
    if (config_.enforce_socket_gid) {
        if (::fchownat(socket_dir_.fd.get(), config_.socket_filename.c_str(),
                       config_.expected_socket_dir_uid, config_.expected_socket_dir_gid,
                       AT_SYMLINK_NOFOLLOW) != 0) {
            unlink_owned_socket_if_verified();
            res.error_code = "ERR_CHOWN_FAILED";
            res.error_message = std::string("Failed setting socket ownership: ") + std::strerror(errno);
            return res;
        }
        owned_socket_uid_ = config_.expected_socket_dir_uid;
    }

    if (::listen(lfd.get(), 4) != 0) {
        unlink_owned_socket_if_verified();
        res.error_code = "ERR_LISTEN_FAILED";
        res.error_message = std::string("listen() failed: ") + std::strerror(errno);
        return res;
    }

    listen_fd_ = std::move(lfd);
    started_ = true;
    res.ok = true;
    res.socket_path = full_sock_path;
    return res;
}

void BrokerServer::stop_accepting() {
    listen_fd_.reset();
}

void BrokerServer::request_shutdown() {
    if (!shutdown_requested_) {
        shutdown_requested_ = true;
        (void)coordinator_.lifecycle().begin_shutdown();
        if (active_phase_running_) {
            signal_active_phase_cancel();
        }
    }
}

void BrokerServer::signal_active_phase_cancel() {
    active_phase_cancel_latched_ = true;
    if (cancel_pipe_w_.valid()) {
        const char b = 'C';
        const ssize_t wr = ::write(cancel_pipe_w_.get(), &b, 1);
        (void)wr;
    }
}

void BrokerServer::drain_cancel_pipe() {
    if (!cancel_pipe_r_.valid()) {
        return;
    }
    std::array<char, 64> buf{};
    while (::read(cancel_pipe_r_.get(), buf.data(), buf.size()) > 0) {}
}

void BrokerServer::record_request_status(
    const std::string& request_id,
    const std::string& status,
    bool is_duplicate_or_stale_rejection) {
    if (request_id.empty()) {
        return;
    }
    auto it = recent_request_statuses_.find(request_id);
    if (it != recent_request_statuses_.end()) {
        if (is_duplicate_or_stale_rejection) {
            // A duplicate or stale request must never overwrite active or terminal status
            return;
        }
        // Only an accepted active request may transition to a terminal status
        if (it->second == "active" && (status == "completed" || status == "rejected")) {
            it->second = status;
        }
        return;
    }
    if (recent_request_order_.size() >= config_.max_recent_request_statuses) {
        const std::string evict = recent_request_order_.front();
        recent_request_order_.pop_front();
        recent_request_statuses_.erase(evict);
    }
    recent_request_order_.push_back(request_id);
    recent_request_statuses_.emplace(request_id, status);
}

std::optional<std::string> BrokerServer::lookup_request_status(const std::string& request_id) const {
    auto it = recent_request_statuses_.find(request_id);
    if (it == recent_request_statuses_.end()) {
        return std::nullopt;
    }
    return it->second;
}

BrokerServer::ClientConn* BrokerServer::find_client_by_id(uint64_t connection_id) {
    for (auto& c : clients_) {
        if (c.occupied && c.connection_id == connection_id) {
            return &c;
        }
    }
    return nullptr;
}

size_t BrokerServer::find_slot_by_id(uint64_t connection_id) const {
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (clients_[i].occupied && clients_[i].connection_id == connection_id) {
            return i;
        }
    }
    return clients_.size();
}

void BrokerServer::accept_pending_connections() {
    size_t accepts = 0;
    while (listen_fd_.valid() && accepts < kMaxAcceptsPerTick) {
        const int cfd = ::accept4(listen_fd_.get(), nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            break;
        }
        ++accepts;
        UniqueFd client_fd(cfd);

        if (shutdown_requested_) {
            continue;
        }

        // SO_PEERCRED authentication BEFORE processing any application frames
        struct ucred cred {};
        socklen_t cred_len = sizeof(cred);
        if (::getsockopt(client_fd.get(), SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0 ||
            cred_len != sizeof(cred) ||
            cred.uid != config_.authorized_peer_uid) {
            continue;  // Unauthorized peer: close descriptor immediately
        }

        // Enforce maximum 2 connections INCLUDING incomplete handshakes
        size_t free_slot = clients_.size();
        for (size_t i = 0; i < clients_.size(); ++i) {
            if (!clients_[i].occupied) {
                free_slot = i;
                break;
            }
        }
        if (free_slot >= clients_.size()) {
            continue;  // Connection limit exceeded: close descriptor immediately
        }

        const auto now = std::chrono::steady_clock::now();
        ClientConn& slot = clients_[free_slot];
        slot.occupied = true;
        slot.fd = std::move(client_fd);
        slot.connection_id = next_connection_id_++;
        slot.handshaken = false;
        slot.role = ChannelRole::Control;
        slot.session_id.clear();
        slot.session_generation = 0;
        slot.decoder = FrameDecoder(static_cast<uint32_t>(config_.handshake_max_bytes));
        slot.read_buf.clear();
        slot.read_off = 0;
        slot.write_buf.clear();
        slot.write_off = 0;
        slot.pending_response_count = 0;
        slot.close_after_write = false;
        slot.accepted_tp = now;
        slot.last_activity_tp = now;
        slot.frame_started_tp = now;
        slot.write_started_tp = now;
        slot.has_partial_or_idle_timer = true;
    }
}

void BrokerServer::invalidate_session_and_close_control() {
    const uint64_t old_gen = session_generation_;
    sequencer_.reset();
    recent_request_order_.clear();
    recent_request_statuses_.clear();
    if (pending_run_phase_.active && pending_run_phase_.session_generation == old_gen) {
        pending_run_phase_ = PendingRunPhase{};
    }
    if (pending_cancel_.active && pending_cancel_.session_generation == old_gen) {
        pending_cancel_ = PendingCancelRequest{};
    }
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (clients_[i].occupied &&
            clients_[i].handshaken &&
            clients_[i].role == ChannelRole::Control &&
            clients_[i].session_generation == old_gen) {
            close_client_slot(i, false);
        }
    }
}

void BrokerServer::handle_response_serialization_failure(
    size_t slot_idx,
    bool mutating_op,
    const std::string& job_id,
    const std::string& context) {
    if (mutating_op) {
        coordinator_.lifecycle().latch_fatal_infrastructure_failure(
            "INTERNAL_ERROR",
            "Response serialization failed: " + context);
        (void)coordinator_.store().record_cleanup_failure(
            "response_serialization",
            "INTERNAL_ERROR",
            "Response serialization failed: " + context,
            job_id.empty() ? std::nullopt : std::optional<std::string>(job_id));
    }
    close_client_slot(slot_idx, true);
}

void BrokerServer::close_client_slot(size_t slot_idx, bool trigger_owner_loss_cleanup) {
    if (slot_idx >= clients_.size() || !clients_[slot_idx].occupied) {
        return;
    }
    ClientConn& slot = clients_[slot_idx];
    const uint64_t cid = slot.connection_id;
    const bool was_handshaken = slot.handshaken;

    slot.fd.reset();
    slot.occupied = false;
    slot.handshaken = false;
    slot.session_id.clear();
    slot.session_generation = 0;
    slot.decoder.reset();
    slot.read_buf.clear();
    slot.read_off = 0;
    slot.write_buf.clear();
    slot.write_off = 0;
    slot.pending_response_count = 0;
    slot.close_after_write = false;

    if (!was_handshaken) {
        return;
    }

    const auto closed_role = conn_registry_.close_connection(cid);
    if (!closed_role.has_value() || !sequencer_.has_value()) {
        return;
    }

    const DisconnectOutcome d_out = sequencer_->on_connection_closed(cid, *closed_role);
    if (d_out == DisconnectOutcome::ExecutionOwnerDisconnected && trigger_owner_loss_cleanup) {
        if (active_phase_running_) {
            owner_disconnect_cancel_pending_ = true;
            signal_active_phase_cancel();
        } else if (coordinator_.lifecycle().active_job().has_value()) {
            cleanup_active_job_locked(true, true);
        } else {
            invalidate_session_and_close_control();
        }
    } else if (*closed_role == ChannelRole::Execution && !coordinator_.lifecycle().active_job().has_value() &&
               !active_phase_running_) {
        // Execution channel closed with no active job: invalidate session cleanly
        invalidate_session_and_close_control();
    }
}

void BrokerServer::queue_frame_to_slot(size_t slot_idx, const std::string& json_payload, bool close_after) {
    if (slot_idx >= clients_.size() || !clients_[slot_idx].occupied) {
        return;
    }
    ClientConn& slot = clients_[slot_idx];
    std::vector<uint8_t> encoded;
    if (!encode_frame(json_payload, encoded)) {
        close_client_slot(slot_idx, true);
        return;
    }
    // Enforce at most 1 pending response per channel and cumulative buffer cap
    if (!slot.write_buf.empty() ||
        slot.pending_response_count >= 1u ||
        encoded.size() > kMaxPendingWriteBufferBytes) {
        close_client_slot(slot_idx, true);
        return;
    }
    slot.write_started_tp = std::chrono::steady_clock::now();
    slot.write_buf.append(reinterpret_cast<const char*>(encoded.data()), encoded.size());
    slot.pending_response_count = 1u;
    if (close_after) {
        slot.close_after_write = true;
    }
    handle_client_write(slot_idx);
}

void BrokerServer::queue_error_to_slot(
    size_t slot_idx,
    IpcOp op,
    const std::string& request_id,
    const std::string& session_id,
    uint64_t seq,
    const std::string& code,
    const std::string& message,
    bool retryable,
    bool close_after) {
    IpcResponse resp;
    resp.protocol_version = kProtocolVersion;
    resp.op = op;
    resp.request_id = request_id;
    resp.session_id = session_id;
    resp.seq = seq;
    resp.ok = false;
    resp.error = IpcErrorPayload{code, message, retryable};
    std::string json_out;
    ProtocolError ser_err;
    if (!serialize_response(resp, json_out, ser_err)) {
        close_client_slot(slot_idx, true);
        return;
    }
    queue_frame_to_slot(slot_idx, json_out, close_after);
}

void BrokerServer::handle_client_write(size_t slot_idx) {
    if (slot_idx >= clients_.size() || !clients_[slot_idx].occupied) {
        return;
    }
    ClientConn& slot = clients_[slot_idx];
    size_t written_this_tick = 0;
    while (slot.write_off < slot.write_buf.size() && written_this_tick < kMaxWriteBytesPerTick) {
        const size_t remaining = slot.write_buf.size() - slot.write_off;
        const size_t chunk = std::min(remaining, kMaxWriteBytesPerTick - written_this_tick);
        const ssize_t n = ::send(
            slot.fd.get(),
            slot.write_buf.data() + slot.write_off,
            chunk,
            MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;
            close_client_slot(slot_idx, true);
            return;
        }
        slot.write_off += static_cast<size_t>(n);
        written_this_tick += static_cast<size_t>(n);
    }
    if (slot.write_off < slot.write_buf.size()) {
        return;  // Bounded per-tick write cap reached; finish on next POLLOUT
    }
    slot.write_buf.clear();
    slot.write_off = 0;
    slot.pending_response_count = 0;
    if (slot.close_after_write) {
        close_client_slot(slot_idx, true);
    }
}

void BrokerServer::handle_client_read(size_t slot_idx) {
    if (slot_idx >= clients_.size() || !clients_[slot_idx].occupied) {
        return;
    }
    ClientConn& slot = clients_[slot_idx];
    if (!slot.write_buf.empty() || slot.pending_response_count >= 1u) {
        return;  // Backpressure: drain pending response before reading further requests
    }
    std::array<uint8_t, kIpcReadChunkBytes> buf{};
    size_t bytes_read_this_tick = 0;
    size_t frames_this_tick = 0;

    auto process_buffered_bytes = [&]() -> bool {
        const auto now = std::chrono::steady_clock::now();
        while (slot.occupied &&
               slot.read_off < slot.read_buf.size() &&
               frames_this_tick < kMaxFramesPerTick &&
               slot.write_buf.empty() &&
               slot.pending_response_count == 0) {
            const bool had_partial = slot.decoder.has_partial_frame();
            const uint8_t* ptr = reinterpret_cast<const uint8_t*>(slot.read_buf.data() + slot.read_off);
            const size_t rem = slot.read_buf.size() - slot.read_off;
            const FrameDecoder::FeedResult fr = slot.decoder.feed(ptr, rem);
            slot.read_off += fr.bytes_consumed;

            if (!had_partial && slot.decoder.has_partial_frame()) {
                slot.frame_started_tp = now;
            }
            if (!slot.handshaken && slot.decoder.expected_length() > config_.handshake_max_bytes) {
                close_client_slot(slot_idx, true);
                return false;
            }
            if (fr.error != IpcErrorCode::None) {
                close_client_slot(slot_idx, true);
                return false;
            }
            if (fr.frame.has_value()) {
                ++frames_this_tick;
                slot.frame_started_tp = now;
                const std::string frame = *fr.frame;
                if (!slot.handshaken) {
                    handle_handshake_frame(slot_idx, frame);
                    if (!slot.occupied) return false;
                } else {
                    handle_protocol_frame(slot_idx, frame);
                    if (!slot.occupied) return false;
                }
            }
        }
        if (slot.occupied && slot.read_off >= slot.read_buf.size()) {
            slot.read_buf.clear();
            slot.read_off = 0;
        } else if (slot.occupied && slot.read_off > 0 && slot.read_off >= kIpcReadChunkBytes) {
            slot.read_buf.erase(0, slot.read_off);
            slot.read_off = 0;
        }
        return slot.occupied;
    };

    // First drain any unread coalesced bytes retained from an earlier tick
    if (slot.read_off < slot.read_buf.size()) {
        if (!process_buffered_bytes()) {
            return;
        }
    }

    while (slot.occupied &&
           slot.read_off >= slot.read_buf.size() &&
           bytes_read_this_tick < kMaxReadBytesPerTick &&
           frames_this_tick < kMaxFramesPerTick &&
           slot.write_buf.empty() &&
           slot.pending_response_count == 0) {
        const size_t to_read = std::min(buf.size(), kMaxReadBytesPerTick - bytes_read_this_tick);
        const ssize_t n = ::recv(slot.fd.get(), buf.data(), to_read, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            close_client_slot(slot_idx, true);
            return;
        }
        if (n == 0) {
            const IpcErrorCode eof_err = slot.decoder.on_eof();
            (void)eof_err;
            close_client_slot(slot_idx, true);
            return;
        }

        bytes_read_this_tick += static_cast<size_t>(n);
        slot.last_activity_tp = std::chrono::steady_clock::now();
        slot.read_buf.append(reinterpret_cast<const char*>(buf.data()), static_cast<size_t>(n));
        if (!process_buffered_bytes()) {
            return;
        }
    }
}

void BrokerServer::handle_handshake_frame(size_t slot_idx, const std::string& frame) {
    ClientConn& slot = clients_[slot_idx];
    ChannelRole role = ChannelRole::Control;
    std::optional<std::string> provided_sid;
    ProtocolError herr;
    if (!parse_and_validate_hello(frame, role, provided_sid, herr)) {
        close_client_slot(slot_idx, false);
        return;
    }

    if (role == ChannelRole::Execution) {
        if (conn_registry_.has_execution_owner() ||
            coordinator_.lifecycle().active_job().has_value() ||
            active_phase_running_ ||
            pending_run_phase_.active ||
            pending_cancel_.active ||
            owner_disconnect_cancel_pending_) {
            close_client_slot(slot_idx, false);
            return;
        }
        if (coordinator_.store().has_latched_failure() ||
            coordinator_.lifecycle().is_fatal_infrastructure_failure() ||
            coordinator_.lifecycle().is_cleanup_failed()) {
            close_client_slot(slot_idx, false);
            return;
        }
        auto seq_opt = RequestSequencer::create_trusted(config_.random_bytes);
        if (!seq_opt.has_value()) {
            close_client_slot(slot_idx, false);
            return;
        }
        const IpcErrorCode reg_err = conn_registry_.open_connection(ChannelRole::Execution, slot.connection_id);
        if (reg_err != IpcErrorCode::None) {
            close_client_slot(slot_idx, false);
            return;
        }
        ++session_generation_;
        sequencer_.emplace(std::move(*seq_opt));
        recent_request_order_.clear();
        recent_request_statuses_.clear();
        slot.handshaken = true;
        slot.role = ChannelRole::Execution;
        slot.session_id = sequencer_->session_id();
        slot.session_generation = session_generation_;
        slot.decoder.set_max_payload_bytes(kMaxFramePayloadBytes);
        slot.has_partial_or_idle_timer = false;
        queue_frame_to_slot(slot_idx, serialize_hello_response(ChannelRole::Execution, sequencer_->session_id()));
        return;
    }

    // Control handshake: must bind to existing execution session; never creates one
    if (!sequencer_.has_value() || !provided_sid.has_value() || *provided_sid != sequencer_->session_id()) {
        close_client_slot(slot_idx, false);
        return;
    }
    const IpcErrorCode reg_err = conn_registry_.open_connection(ChannelRole::Control, slot.connection_id);
    if (reg_err != IpcErrorCode::None) {
        close_client_slot(slot_idx, false);
        return;
    }
    slot.handshaken = true;
    slot.role = ChannelRole::Control;
    slot.session_id = sequencer_->session_id();
    slot.session_generation = session_generation_;
    slot.decoder.set_max_payload_bytes(kMaxFramePayloadBytes);
    slot.has_partial_or_idle_timer = false;
    queue_frame_to_slot(slot_idx, serialize_hello_response(ChannelRole::Control, sequencer_->session_id()));
}

void BrokerServer::handle_protocol_frame(size_t slot_idx, const std::string& frame) {
    ClientConn& slot = clients_[slot_idx];
    const uint64_t cid = slot.connection_id;
    const ChannelRole role = slot.role;

    if (!slot.handshaken ||
        !sequencer_.has_value() ||
        slot.session_generation != session_generation_ ||
        slot.session_id != sequencer_->session_id()) {
        close_client_slot(slot_idx, false);
        return;
    }

    IpcRequest req;
    ProtocolError perr;
    if (!parse_and_validate_request(frame, req, perr)) {
        queue_error_to_slot(
            slot_idx,
            IpcOp::GetStatus,
            "req-invalid",
            sequencer_.has_value() ? sequencer_->session_id() : "invalid-session",
            0,
            to_string(perr.code),
            perr.message);
        return;
    }

    if (!sequencer_.has_value()) {
        record_request_status(req.request_id, "rejected", true);
        queue_error_to_slot(
            slot_idx, req.op, req.request_id, req.session_id, req.seq,
            "ERR_SESSION_MISMATCH", "No active authenticated broker session");
        return;
    }

    const SequenceCheckResult seq_chk = sequencer_->validate_and_record(req, cid, role);
    if (!seq_chk.ok) {
        record_request_status(req.request_id, "rejected", true);
        queue_error_to_slot(
            slot_idx, req.op, req.request_id, req.session_id, req.seq,
            to_string(seq_chk.error.code), seq_chk.error.message);
        return;
    }

    // Control-channel responsiveness while a phase is running
    if (req.op == IpcOp::GetStatus) {
        IpcResponse resp;
        resp.protocol_version = kProtocolVersion;
        resp.op = IpcOp::GetStatus;
        resp.request_id = req.request_id;
        resp.session_id = sequencer_->session_id();
        resp.seq = req.seq;
        resp.ok = true;
        resp.state = coordinator_.lifecycle().state();
        resp.ready = is_ready();
        resp.cleanup_failed = coordinator_.lifecycle().is_cleanup_failed() ||
                              coordinator_.store().is_cleanup_failure_latched();
        if (coordinator_.lifecycle().active_job().has_value()) {
            resp.active_job_id = coordinator_.lifecycle().active_job()->job_id;
        }
        resp.execution_owner_connected = conn_registry_.has_execution_owner();
        resp.control_connections = static_cast<uint32_t>(conn_registry_.control_count());
        resp.last_mutating_seq = sequencer_->last_mutating_seq();
        if (req.query_request_id.has_value()) {
            const auto st = lookup_request_status(*req.query_request_id);
            resp.query_request_status = st.value_or("unknown");
        }
        record_request_status(req.request_id, "completed");
        std::string json_out;
        ProtocolError ser_err;
        if (serialize_response(resp, json_out, ser_err)) {
            queue_frame_to_slot(slot_idx, json_out);
        } else {
            handle_response_serialization_failure(slot_idx, false, "", "get_status");
        }
        return;
    }

    if (req.op == IpcOp::CancelJob) {
        if (!coordinator_.lifecycle().active_job().has_value() ||
            coordinator_.lifecycle().active_job()->job_id != req.job_id) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                "ERR_STALE_JOB", "cancel_job job_id does not match active job");
            return;
        }
        if (active_phase_running_) {
            if (pending_cancel_.active) {
                record_request_status(req.request_id, "rejected");
                queue_error_to_slot(
                    slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                    "ERR_JOB_TERMINATING", "Cancellation already in progress");
                return;
            }
            record_request_status(req.request_id, "active");
            pending_cancel_.active = true;
            pending_cancel_.connection_id = cid;
            pending_cancel_.session_generation = slot.session_generation;
            pending_cancel_.req = req;
            signal_active_phase_cancel();
            return;
        }

        // Inter-phase cancellation: verify cleanup synchronously before acknowledging
        cleanup_active_job_locked(true, false);
        if (coordinator_.lifecycle().is_cleanup_failed() || coordinator_.store().has_latched_failure()) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                "ERR_CLEANUP_FAILED", "Job cancellation cleanup failed; dirty state preserved");
            return;
        }
        record_request_status(req.request_id, "completed");
        IpcResponse resp;
        resp.protocol_version = kProtocolVersion;
        resp.op = IpcOp::CancelJob;
        resp.request_id = req.request_id;
        resp.session_id = sequencer_->session_id();
        resp.seq = req.seq;
        resp.ok = true;
        resp.state = coordinator_.lifecycle().state();
        resp.job_id = req.job_id;
        resp.cancelled = true;
        std::string json_out;
        ProtocolError ser_err;
        if (serialize_response(resp, json_out, ser_err)) {
            queue_frame_to_slot(slot_idx, json_out);
        } else {
            handle_response_serialization_failure(slot_idx, true, req.job_id, "cancel_job");
        }
        return;
    }

    // All remaining ops (begin_job, run_phase, finish_job) require Execution role & no active phase
    if (role != ChannelRole::Execution) {
        record_request_status(req.request_id, "rejected");
        queue_error_to_slot(
            slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
            "ERR_UNAUTHORIZED_CHANNEL", "Operation not permitted on control channel");
        return;
    }
    if (active_phase_running_ || pending_run_phase_.active) {
        record_request_status(req.request_id, "rejected");
        queue_error_to_slot(
            slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
            "ERR_PHASE_IN_PROGRESS", "A phase execution request is already in flight");
        return;
    }

    if (req.op == IpcOp::BeginJob) {
        if (!is_ready()) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                "ERR_CLEANUP_FAILED", "Broker is not ready for job admission");
            return;
        }
        ExecutionLimitOverrides overrides;
        if (req.limits.has_value()) {
            overrides.deadline_ms = req.limits->deadline_ms;
            overrides.memory_bytes = req.limits->memory_bytes;
        }
        bool req_compile = false;
        const AdmissionOutcome adm = sandbox_.admit_job(
            req.language,
            overrides,
            req.decoded_source,
            active_workspace_,
            req_compile);
        if (!adm.ok) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                adm.error_code.empty() ? "INTERNAL_ERROR" : adm.error_code,
                adm.error_message);
            return;
        }
        // Derive requires_compile from admitted lifecycle job snapshot
        req_compile = coordinator_.lifecycle().active_job()->requires_compile;
        sequencer_->bind_admitted_job(adm.job_id, cid);
        const auto now = std::chrono::steady_clock::now();
        job_admitted_tp_ = now;
        inter_phase_last_tp_ = now;

        record_request_status(req.request_id, "completed");
        IpcResponse resp;
        resp.protocol_version = kProtocolVersion;
        resp.op = IpcOp::BeginJob;
        resp.request_id = req.request_id;
        resp.session_id = sequencer_->session_id();
        resp.seq = req.seq;
        resp.ok = true;
        resp.state = coordinator_.lifecycle().state();
        resp.job_id = adm.job_id;
        resp.requires_compile = req_compile;
        std::string json_out;
        ProtocolError ser_err;
        if (serialize_response(resp, json_out, ser_err)) {
            queue_frame_to_slot(slot_idx, json_out);
        } else {
            handle_response_serialization_failure(slot_idx, true, adm.job_id, "begin_job");
        }
        return;
    }

    if (req.op == IpcOp::RunPhase) {
        if (!coordinator_.lifecycle().active_job().has_value() ||
            coordinator_.lifecycle().active_job()->job_id != req.job_id) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                "ERR_STALE_JOB", "run_phase job_id does not match active job");
            return;
        }
        record_request_status(req.request_id, "active");
        pending_run_phase_.active = true;
        pending_run_phase_.connection_id = cid;
        pending_run_phase_.session_generation = slot.session_generation;
        pending_run_phase_.req = std::move(req);
        return;
    }

    if (req.op == IpcOp::FinishJob) {
        if (!coordinator_.lifecycle().active_job().has_value() ||
            coordinator_.lifecycle().active_job()->job_id != req.job_id) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                "ERR_STALE_JOB", "finish_job job_id does not match active job");
            return;
        }
        const BrokerState st = coordinator_.lifecycle().state();
        if (st != BrokerState::JobAdmitted &&
            st != BrokerState::Compiled &&
            st != BrokerState::CompileFailed &&
            st != BrokerState::PhaseDone) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                "ERR_INVALID_TRANSITION", "finish_job rejected in current lifecycle state");
            return;
        }

        cleanup_active_job_locked(false, false);
        if (coordinator_.lifecycle().is_cleanup_failed() || coordinator_.store().has_latched_failure()) {
            record_request_status(req.request_id, "rejected");
            queue_error_to_slot(
                slot_idx, req.op, req.request_id, sequencer_->session_id(), req.seq,
                "ERR_CLEANUP_FAILED", "finish_job cleanup verification failed; dirty state preserved");
            return;
        }
        record_request_status(req.request_id, "completed");
        IpcResponse resp;
        resp.protocol_version = kProtocolVersion;
        resp.op = IpcOp::FinishJob;
        resp.request_id = req.request_id;
        resp.session_id = sequencer_->session_id();
        resp.seq = req.seq;
        resp.ok = true;
        resp.state = coordinator_.lifecycle().state();
        resp.job_id = req.job_id;
        resp.cleaned_up = true;
        std::string json_out;
        ProtocolError ser_err;
        if (serialize_response(resp, json_out, ser_err)) {
            queue_frame_to_slot(slot_idx, json_out);
        } else {
            handle_response_serialization_failure(slot_idx, true, req.job_id, "finish_job");
        }
        return;
    }
}

void BrokerServer::execute_pending_run_phase() {
    if (!pending_run_phase_.active) {
        return;
    }
    PendingRunPhase work = std::move(pending_run_phase_);
    pending_run_phase_ = PendingRunPhase{};

    // Fence queued run_phase against disconnect, session invalidation, cancellation, or shutdown
    if (shutdown_requested_ ||
        owner_disconnect_cancel_pending_ ||
        pending_cancel_.active ||
        !sequencer_.has_value() ||
        work.session_generation != session_generation_ ||
        !conn_registry_.has_execution_owner() ||
        *conn_registry_.execution_owner_id() != work.connection_id ||
        !coordinator_.lifecycle().active_job().has_value() ||
        coordinator_.lifecycle().active_job()->job_id != work.req.job_id) {
        record_request_status(work.req.request_id, "rejected");
        const size_t exec_slot = find_slot_by_id(work.connection_id);
        if (exec_slot < clients_.size() && clients_[exec_slot].session_generation == session_generation_) {
            queue_error_to_slot(
                exec_slot,
                IpcOp::RunPhase,
                work.req.request_id,
                sequencer_.has_value() ? sequencer_->session_id() : work.req.session_id,
                work.req.seq,
                "ERR_JOB_CANCELLED",
                "Queued run_phase fenced before launch due to cancellation, disconnect, or invalidation");
        }
        if (owner_disconnect_cancel_pending_) {
            owner_disconnect_cancel_pending_ = false;
            cleanup_active_job_locked(true, true);
        }
        return;
    }

    active_phase_running_ = true;
    active_phase_cancel_latched_ = false;
    drain_cancel_pipe();

    const std::string job_id = work.req.job_id;
    const std::string_view stdin_sv(
        reinterpret_cast<const char*>(work.req.decoded_stdin.data()),
        work.req.decoded_stdin.size());
    const uint64_t max_out = work.req.max_output_bytes.value_or(kMaxOutputDecodedBytes);

    const SandboxPhaseOutcome outcome = sandbox_.run_phase(
        job_id,
        active_workspace_,
        work.req.phase,
        work.req.phase_index,
        stdin_sv,
        max_out,
        cancel_pipe_r_.get(),
        [this]() { return active_phase_cancel_latched_ || shutdown_requested_; },
        [this](std::vector<pollfd>& pfds) { register_cooperative_poll_fds(pfds); },
        [this](const std::vector<pollfd>& ready) { service_cooperative_poll_fds(ready); });

    active_phase_running_ = false;
    inter_phase_last_tp_ = std::chrono::steady_clock::now();

    const size_t exec_slot = find_slot_by_id(work.connection_id);
    if (outcome.fatal_infrastructure_failure) {
        record_request_status(work.req.request_id, "rejected");
        if (exec_slot < clients_.size()) {
            queue_error_to_slot(
                exec_slot,
                IpcOp::RunPhase,
                work.req.request_id,
                sequencer_.has_value() ? sequencer_->session_id() : work.req.session_id,
                work.req.seq,
                "INTERNAL_ERROR",
                outcome.error_message.empty() ? "Fatal sandbox infrastructure failure" : outcome.error_message);
        }
    } else if (outcome.cancelled) {
        record_request_status(work.req.request_id, "rejected");
        if (exec_slot < clients_.size()) {
            queue_error_to_slot(
                exec_slot,
                IpcOp::RunPhase,
                work.req.request_id,
                sequencer_.has_value() ? sequencer_->session_id() : work.req.session_id,
                work.req.seq,
                "ERR_JOB_CANCELLED",
                outcome.error_message.empty() ? "Phase cancelled" : outcome.error_message);
        }
    } else if (!outcome.ok) {
        record_request_status(work.req.request_id, "rejected");
        if (exec_slot < clients_.size()) {
            queue_error_to_slot(
                exec_slot,
                IpcOp::RunPhase,
                work.req.request_id,
                sequencer_.has_value() ? sequencer_->session_id() : work.req.session_id,
                work.req.seq,
                outcome.error_code.empty() ? "INTERNAL_ERROR" : outcome.error_code,
                outcome.error_message);
        }
    } else {
        record_request_status(work.req.request_id, "completed");
        if (exec_slot < clients_.size()) {
            IpcResponse resp;
            resp.protocol_version = kProtocolVersion;
            resp.op = IpcOp::RunPhase;
            resp.request_id = work.req.request_id;
            resp.session_id = sequencer_.has_value() ? sequencer_->session_id() : work.req.session_id;
            resp.seq = work.req.seq;
            resp.ok = true;
            resp.state = coordinator_.lifecycle().state();
            resp.job_id = job_id;
            resp.phase = work.req.phase;
            resp.phase_index = work.req.phase_index;
            resp.status = outcome.status;
            resp.exit_code = outcome.exit_code;
            resp.signal = outcome.signal_name;
            resp.stdout_base64 = base64_encode(outcome.stdout_bytes);
            resp.stderr_base64 = base64_encode(outcome.stderr_bytes);
            resp.output_bytes = static_cast<uint32_t>(outcome.output_bytes);
            resp.output_truncated = outcome.output_truncated;
            resp.timed_out = outcome.timed_out;
            resp.oom_killed = outcome.oom_killed;
            resp.duration_ms = outcome.duration_ms;
            resp.memory_peak_bytes = outcome.memory_peak_bytes;
            if (work.req.phase == RunPhaseKind::Compile && outcome.status == "Success") {
                resp.artifact_verified = true;
            }
            std::string json_out;
            ProtocolError ser_err;
            if (serialize_response(resp, json_out, ser_err)) {
                queue_frame_to_slot(exec_slot, json_out);
            } else {
                handle_response_serialization_failure(exec_slot, true, job_id, "run_phase");
            }
        }
    }

    // Complete deferred cancellation or owner-disconnect cleanup AFTER run_phase has returned!
    if (pending_cancel_.active) {
        PendingCancelRequest pc = std::move(pending_cancel_);
        pending_cancel_ = PendingCancelRequest{};
        cleanup_active_job_locked(true, owner_disconnect_cancel_pending_);
        owner_disconnect_cancel_pending_ = false;
        const size_t ctrl_slot = find_slot_by_id(pc.connection_id);
        if (ctrl_slot < clients_.size()) {
            if (coordinator_.lifecycle().is_cleanup_failed() || coordinator_.store().has_latched_failure()) {
                record_request_status(pc.req.request_id, "rejected");
                queue_error_to_slot(
                    ctrl_slot, IpcOp::CancelJob, pc.req.request_id,
                    sequencer_.has_value() ? sequencer_->session_id() : pc.req.session_id,
                    pc.req.seq, "ERR_CLEANUP_FAILED", "Cancellation cleanup failed; dirty state preserved");
            } else {
                record_request_status(pc.req.request_id, "completed");
                IpcResponse cresp;
                cresp.protocol_version = kProtocolVersion;
                cresp.op = IpcOp::CancelJob;
                cresp.request_id = pc.req.request_id;
                cresp.session_id = sequencer_.has_value() ? sequencer_->session_id() : pc.req.session_id;
                cresp.seq = pc.req.seq;
                cresp.ok = true;
                cresp.state = coordinator_.lifecycle().state();
                cresp.job_id = pc.req.job_id;
                cresp.cancelled = true;
                std::string json_out;
                ProtocolError ser_err;
                if (serialize_response(cresp, json_out, ser_err)) {
                    queue_frame_to_slot(ctrl_slot, json_out);
                } else {
                    handle_response_serialization_failure(ctrl_slot, true, pc.req.job_id, "cancel_job_deferred");
                }
            }
        }
    } else if (owner_disconnect_cancel_pending_) {
        owner_disconnect_cancel_pending_ = false;
        cleanup_active_job_locked(true, true);
    }
}

void BrokerServer::cleanup_active_job_locked(bool is_cancel, bool invalidate_session_on_clean) {
    if (!coordinator_.lifecycle().active_job().has_value()) {
        if (invalidate_session_on_clean) {
            invalidate_session_and_close_control();
        }
        return;
    }
    const std::string job_id = coordinator_.lifecycle().active_job()->job_id;
    const CleanupOutcome cl = sandbox_.cleanup_job(job_id, is_cancel, active_workspace_);
    if (cl.ok && cl.marker_removed) {
        active_workspace_ = JobWorkspaceRecord{};
        if (sequencer_.has_value()) {
            sequencer_->clear_active_job();
            if (invalidate_session_on_clean) {
                invalidate_session_and_close_control();
            }
        }
    }
}

void BrokerServer::check_client_and_job_deadlines() {
    const auto now = std::chrono::steady_clock::now();
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (!clients_[i].occupied) continue;
        ClientConn& slot = clients_[i];
        if (!slot.handshaken) {
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - slot.accepted_tp).count();
            if (elapsed >= static_cast<long long>(config_.handshake_timeout_ms)) {
                close_client_slot(i, false);
                continue;
            }
        } else {
            if (slot.decoder.has_partial_frame()) {
                const auto p_elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - slot.frame_started_tp).count();
                if (p_elapsed >= static_cast<long long>(config_.incomplete_frame_timeout_ms)) {
                    close_client_slot(i, true);
                    continue;
                }
            }
            if (!slot.write_buf.empty()) {
                const auto w_elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - slot.write_started_tp).count();
                if (w_elapsed >= static_cast<long long>(config_.response_write_timeout_ms)) {
                    close_client_slot(i, true);
                    continue;
                }
            }
        }
    }

    if (coordinator_.lifecycle().active_job().has_value()) {
        const auto job_elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - job_admitted_tp_).count();
        if (job_elapsed >= static_cast<long long>(config_.total_job_lifetime_ms)) {
            if (active_phase_running_) {
                // Never clear an already-latched owner_disconnect_cancel_pending_
                signal_active_phase_cancel();
            } else {
                cleanup_active_job_locked(true, false);
            }
            return;
        }
        if (!active_phase_running_) {
            const auto idle_elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - inter_phase_last_tp_).count();
            if (idle_elapsed >= static_cast<long long>(config_.inter_phase_idle_timeout_ms)) {
                cleanup_active_job_locked(true, false);
            }
        }
    }
}

void BrokerServer::service_signal_fd() {
    if (config_.signal_read_fd < 0) {
        return;
    }
    std::array<char, 32> buf{};
    bool got_sig = false;
    while (true) {
        const ssize_t n = ::read(config_.signal_read_fd, buf.data(), buf.size());
        if (n > 0) {
            got_sig = true;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    if (got_sig) {
        request_shutdown();
    }
}

void BrokerServer::register_cooperative_poll_fds(std::vector<pollfd>& pfds) {
    coop_listen_idx_ = static_cast<size_t>(-1);
    coop_sig_idx_ = static_cast<size_t>(-1);
    coop_client_idx_.fill(static_cast<size_t>(-1));
    coop_client_conn_id_.fill(0);

    if (listen_fd_.valid() && !shutdown_requested_) {
        coop_listen_idx_ = pfds.size();
        pfds.push_back(pollfd{listen_fd_.get(), POLLIN, 0});
    }
    if (config_.signal_read_fd >= 0) {
        coop_sig_idx_ = pfds.size();
        pfds.push_back(pollfd{config_.signal_read_fd, POLLIN, 0});
    }
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (clients_[i].occupied && clients_[i].fd.valid()) {
            short events = 0;
            if (clients_[i].write_buf.empty() && clients_[i].pending_response_count == 0) {
                events |= POLLIN;
            }
            if (!clients_[i].write_buf.empty()) {
                events |= POLLOUT;
            }
            coop_client_idx_[i] = pfds.size();
            coop_client_conn_id_[i] = clients_[i].connection_id;
            pfds.push_back(pollfd{clients_[i].fd.get(), events, 0});
        }
    }
}

void BrokerServer::service_cooperative_poll_fds(const std::vector<pollfd>& ready_pfds) {
    std::array<bool, kMaxProductionIpcConnections> read_serviced{false, false};
    for (const auto& pfd : ready_pfds) {
        if (listen_fd_.valid() && pfd.fd == listen_fd_.get() && (pfd.revents & POLLIN) != 0) {
            accept_pending_connections();
        } else if (config_.signal_read_fd >= 0 && pfd.fd == config_.signal_read_fd &&
                   (pfd.revents & (POLLIN | POLLHUP)) != 0) {
            service_signal_fd();
        } else {
            for (size_t i = 0; i < clients_.size(); ++i) {
                if (clients_[i].occupied &&
                    coop_client_conn_id_[i] != 0 &&
                    clients_[i].connection_id == coop_client_conn_id_[i] &&
                    clients_[i].fd.get() == pfd.fd) {
                    if ((pfd.revents & (POLLERR | POLLNVAL)) != 0) {
                        close_client_slot(i, true);
                        break;
                    }
                    if ((pfd.revents & POLLOUT) != 0) {
                        handle_client_write(i);
                    }
                    if (clients_[i].occupied &&
                        clients_[i].connection_id == coop_client_conn_id_[i] &&
                        (pfd.revents & POLLHUP) != 0 &&
                        (!clients_[i].write_buf.empty() || (pfd.revents & POLLIN) == 0)) {
                        close_client_slot(i, true);
                        break;
                    }
                    if (clients_[i].occupied &&
                        clients_[i].connection_id == coop_client_conn_id_[i] &&
                        !read_serviced[i] &&
                        ((pfd.revents & (POLLIN | POLLHUP)) != 0 ||
                         clients_[i].read_off < clients_[i].read_buf.size())) {
                        read_serviced[i] = true;
                        handle_client_read(i);
                    }
                    break;
                }
            }
        }
    }
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (!read_serviced[i] &&
            clients_[i].occupied &&
            clients_[i].read_off < clients_[i].read_buf.size() &&
            clients_[i].write_buf.empty() &&
            clients_[i].pending_response_count == 0) {
            read_serviced[i] = true;
            handle_client_read(i);
        }
    }
    check_client_and_job_deadlines();
}

bool BrokerServer::poll_once(int timeout_ms) {
    if (shutdown_requested_ && !active_phase_running_) {
        return false;
    }

    std::vector<pollfd> pfds;
    size_t listen_idx = static_cast<size_t>(-1);
    size_t sig_idx = static_cast<size_t>(-1);
    std::array<size_t, kMaxProductionIpcConnections> c_idx{
        static_cast<size_t>(-1), static_cast<size_t>(-1)};
    std::array<uint64_t, kMaxProductionIpcConnections> c_conn_id{0, 0};

    bool has_pending_read_buf = false;
    if (listen_fd_.valid() && !shutdown_requested_) {
        listen_idx = pfds.size();
        pfds.push_back(pollfd{listen_fd_.get(), POLLIN, 0});
    }
    if (config_.signal_read_fd >= 0) {
        sig_idx = pfds.size();
        pfds.push_back(pollfd{config_.signal_read_fd, POLLIN, 0});
    }
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (clients_[i].occupied && clients_[i].fd.valid()) {
            short ev = 0;
            if (clients_[i].write_buf.empty() && clients_[i].pending_response_count == 0) {
                ev |= POLLIN;
                if (clients_[i].read_off < clients_[i].read_buf.size()) {
                    has_pending_read_buf = true;
                }
            }
            if (!clients_[i].write_buf.empty()) ev |= POLLOUT;
            c_idx[i] = pfds.size();
            c_conn_id[i] = clients_[i].connection_id;
            pfds.push_back(pollfd{clients_[i].fd.get(), ev, 0});
        }
    }

    const int effective_timeout = has_pending_read_buf ? 0 : timeout_ms;
    const int pr = pfds.empty() ? 0 : ::poll(pfds.data(), pfds.size(), effective_timeout);
    if (pr < 0 && errno != EINTR) {
        request_shutdown();
        return false;
    }
    std::array<bool, kMaxProductionIpcConnections> read_serviced{false, false};
    if (pr > 0) {
        if (sig_idx != static_cast<size_t>(-1) && (pfds[sig_idx].revents & (POLLIN | POLLHUP)) != 0) {
            service_signal_fd();
        }
        if (listen_idx != static_cast<size_t>(-1) && (pfds[listen_idx].revents & POLLIN) != 0) {
            accept_pending_connections();
        }
        for (size_t i = 0; i < clients_.size(); ++i) {
            if (c_idx[i] != static_cast<size_t>(-1) &&
                clients_[i].occupied &&
                clients_[i].connection_id == c_conn_id[i]) {
                const short rev = pfds[c_idx[i]].revents;
                if ((rev & (POLLERR | POLLNVAL)) != 0) {
                    close_client_slot(i, true);
                    continue;
                }
                if ((rev & POLLOUT) != 0) {
                    handle_client_write(i);
                }
                if (clients_[i].occupied &&
                    clients_[i].connection_id == c_conn_id[i] &&
                    (rev & POLLHUP) != 0 &&
                    (!clients_[i].write_buf.empty() || (rev & POLLIN) == 0)) {
                    close_client_slot(i, true);
                    continue;
                }
                if (clients_[i].occupied &&
                    clients_[i].connection_id == c_conn_id[i] &&
                    !read_serviced[i] &&
                    (rev & (POLLIN | POLLHUP)) != 0) {
                    read_serviced[i] = true;
                    handle_client_read(i);
                }
            }
        }
    }

    for (size_t i = 0; i < clients_.size(); ++i) {
        if (!read_serviced[i] &&
            clients_[i].occupied &&
            clients_[i].read_off < clients_[i].read_buf.size() &&
            clients_[i].write_buf.empty() &&
            clients_[i].pending_response_count == 0) {
            read_serviced[i] = true;
            handle_client_read(i);
        }
    }

    check_client_and_job_deadlines();
    if (pending_run_phase_.active && !shutdown_requested_) {
        execute_pending_run_phase();
    }
    return !shutdown_requested_;
}

int BrokerServer::run() {
    while (poll_once(25)) {}

    stop_accepting();
    if (coordinator_.lifecycle().active_job().has_value()) {
        cleanup_active_job_locked(true, true);
    }
    for (size_t i = 0; i < clients_.size(); ++i) {
        if (clients_[i].occupied) {
            close_client_slot(i, false);
        }
    }
    const CgroupResult cg_clean = cgroups_.verify_clean_state();
    const WorkspaceResult ws_clean = verify_jobs_root_clean(sandbox_.workspace_config());
    if (!cg_clean.ok || !ws_clean.ok) {
        const std::string reason = !cg_clean.ok
            ? ("Shutdown cgroup cleanliness check failed: " + cg_clean.error_message)
            : ("Shutdown workspace cleanliness check failed: " + ws_clean.error_message);
        coordinator_.lifecycle().latch_fatal_infrastructure_failure("ERR_CLEANUP_FAILED", reason);
        (void)coordinator_.store().record_cleanup_failure(
            "shutdown_cleanliness",
            !cg_clean.ok ? cg_clean.error_code : ws_clean.error_code,
            reason,
            std::nullopt);
        return 1;
    }
    const StateResult sd = coordinator_.graceful_shutdown();
    return sd.ok ? 0 : 1;
}

}  // namespace oj::broker
