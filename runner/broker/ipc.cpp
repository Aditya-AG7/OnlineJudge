#include "ipc.hpp"

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstring>
#include <fcntl.h>
#include <limits>
#include <poll.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace oj::broker {

namespace {

bool set_fd_cloexec_nonblock(int fd) noexcept {
    if (fd < 0) {
        return false;
    }
    const int fd_flags = ::fcntl(fd, F_GETFD, 0);
    if (fd_flags < 0 || ::fcntl(fd, F_SETFD, fd_flags | FD_CLOEXEC) < 0) {
        return false;
    }
    const int status_flags = ::fcntl(fd, F_GETFL, 0);
    if (status_flags < 0 || ::fcntl(fd, F_SETFL, status_flags | O_NONBLOCK) < 0) {
        return false;
    }
    return true;
}

int remaining_ms(std::chrono::steady_clock::time_point deadline) noexcept {
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) {
        return 0;
    }
    const auto diff = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
    if (diff <= 0) {
        return 1;
    }
    if (diff > std::numeric_limits<int>::max()) {
        return std::numeric_limits<int>::max();
    }
    return static_cast<int>(diff);
}

bool make_sockaddr_un(const std::string& path, sockaddr_un& addr, socklen_t& addr_len) noexcept {
    if (path.empty() || path.size() >= sizeof(addr.sun_path)) {
        return false;
    }
    if (path.find('\0') != std::string::npos) {
        return false;
    }
    std::memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    std::memcpy(addr.sun_path, path.data(), path.size());
    addr.sun_path[path.size()] = '\0';
    addr_len = static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + path.size() + 1);
    return true;
}

}  // namespace

const char* to_string(IpcErrorCode code) noexcept {
    switch (code) {
        case IpcErrorCode::None: return "NONE";
        case IpcErrorCode::CleanEof: return "CLEAN_EOF";
        case IpcErrorCode::TruncatedFrame: return "TRUNCATED_FRAME";
        case IpcErrorCode::ZeroLengthFrame: return "ZERO_LENGTH_FRAME";
        case IpcErrorCode::OversizedFrame: return "OVERSIZED_FRAME";
        case IpcErrorCode::TimeoutInitialFrame: return "TIMEOUT_INITIAL_FRAME";
        case IpcErrorCode::TimeoutIncompleteFrame: return "TIMEOUT_INCOMPLETE_FRAME";
        case IpcErrorCode::TimeoutWrite: return "TIMEOUT_WRITE";
        case IpcErrorCode::SocketError: return "SOCKET_ERROR";
        case IpcErrorCode::InvalidArgument: return "INVALID_ARGUMENT";
        case IpcErrorCode::ConnectionLimitExceeded: return "CONNECTION_LIMIT_EXCEEDED";
        case IpcErrorCode::ChannelAlreadyOccupied: return "CHANNEL_ALREADY_OCCUPIED";
    }
    return "UNKNOWN";
}

const char* to_string(ChannelRole role) noexcept {
    switch (role) {
        case ChannelRole::Execution: return "execution";
        case ChannelRole::Control: return "control";
    }
    return "unknown";
}

IpcErrorCode ConnectionRegistry::open_connection(ChannelRole role, uint64_t connection_id) noexcept {
    if (connection_id == 0) {
        return IpcErrorCode::InvalidArgument;
    }
    for (const auto& slot : slots_) {
        if (slot.occupied && slot.connection_id == connection_id) {
            return IpcErrorCode::InvalidArgument;
        }
        if (slot.occupied && slot.role == role) {
            return IpcErrorCode::ChannelAlreadyOccupied;
        }
    }
    for (auto& slot : slots_) {
        if (!slot.occupied) {
            slot.occupied = true;
            slot.connection_id = connection_id;
            slot.role = role;
            return IpcErrorCode::None;
        }
    }
    return IpcErrorCode::ConnectionLimitExceeded;
}

std::optional<ChannelRole> ConnectionRegistry::close_connection(uint64_t connection_id) noexcept {
    for (auto& slot : slots_) {
        if (slot.occupied && slot.connection_id == connection_id) {
            const ChannelRole role = slot.role;
            slot = Slot{};
            return role;
        }
    }
    return std::nullopt;
}

size_t ConnectionRegistry::active_count() const noexcept {
    size_t count = 0;
    for (const auto& slot : slots_) {
        if (slot.occupied) {
            ++count;
        }
    }
    return count;
}

bool ConnectionRegistry::has_execution_owner() const noexcept {
    return execution_owner_id().has_value();
}

std::optional<uint64_t> ConnectionRegistry::execution_owner_id() const noexcept {
    for (const auto& slot : slots_) {
        if (slot.occupied && slot.role == ChannelRole::Execution) {
            return slot.connection_id;
        }
    }
    return std::nullopt;
}

size_t ConnectionRegistry::control_count() const noexcept {
    size_t count = 0;
    for (const auto& slot : slots_) {
        if (slot.occupied && slot.role == ChannelRole::Control) {
            ++count;
        }
    }
    return count;
}

bool ConnectionRegistry::contains(uint64_t connection_id) const noexcept {
    for (const auto& slot : slots_) {
        if (slot.occupied && slot.connection_id == connection_id) {
            return true;
        }
    }
    return false;
}

FrameDecoder::FeedResult FrameDecoder::feed(const uint8_t* data, size_t len) {
    FeedResult result;
    if (state_ == State::Failed) {
        result.error = last_error_;
        return result;
    }
    if (len == 0) {
        return result;
    }
    if (data == nullptr) {
        state_ = State::Failed;
        last_error_ = IpcErrorCode::InvalidArgument;
        result.error = last_error_;
        return result;
    }

    size_t offset = 0;
    while (offset < len) {
        if (state_ == State::ReadingHeader) {
            const size_t needed = kFrameHeaderBytes - header_pos_;
            const size_t take = std::min(needed, len - offset);
            std::memcpy(header_buf_.data() + header_pos_, data + offset, take);
            header_pos_ += take;
            offset += take;

            if (header_pos_ == kFrameHeaderBytes) {
                const uint32_t frame_len =
                    (static_cast<uint32_t>(header_buf_[0]) << 24) |
                    (static_cast<uint32_t>(header_buf_[1]) << 16) |
                    (static_cast<uint32_t>(header_buf_[2]) << 8) |
                    static_cast<uint32_t>(header_buf_[3]);

                // Validate frame length strictly BEFORE allocating payload buffer.
                if (frame_len == 0) {
                    state_ = State::Failed;
                    last_error_ = IpcErrorCode::ZeroLengthFrame;
                    result.error = last_error_;
                    result.bytes_consumed = offset;
                    return result;
                }
                if (frame_len > max_payload_bytes_) {
                    state_ = State::Failed;
                    last_error_ = IpcErrorCode::OversizedFrame;
                    result.error = last_error_;
                    result.bytes_consumed = offset;
                    return result;
                }

                expected_length_ = frame_len;
                payload_.clear();
                payload_.reserve(expected_length_);
                state_ = State::ReadingPayload;
            }
        } else if (state_ == State::ReadingPayload) {
            const size_t needed = static_cast<size_t>(expected_length_) - payload_.size();
            const size_t take = std::min(needed, len - offset);
            payload_.append(reinterpret_cast<const char*>(data + offset), take);
            offset += take;

            if (payload_.size() == static_cast<size_t>(expected_length_)) {
                std::string completed = std::move(payload_);
                reset();
                result.bytes_consumed = offset;
                result.frame = std::move(completed);
                return result;
            }
        }
    }

    result.bytes_consumed = offset;
    return result;
}

IpcErrorCode FrameDecoder::on_eof() noexcept {
    if (state_ == State::Failed) {
        return last_error_;
    }
    if (has_partial_frame()) {
        state_ = State::Failed;
        last_error_ = IpcErrorCode::TruncatedFrame;
        return last_error_;
    }
    return IpcErrorCode::CleanEof;
}

bool FrameDecoder::has_partial_frame() const noexcept {
    return header_pos_ > 0 || state_ == State::ReadingPayload;
}

void FrameDecoder::reset() noexcept {
    state_ = State::ReadingHeader;
    last_error_ = IpcErrorCode::None;
    header_buf_.fill(0);
    header_pos_ = 0;
    expected_length_ = 0;
    if (payload_.capacity() > 65536u) {
        std::string().swap(payload_);
    } else {
        payload_.clear();
    }
}

void IpcFrameReader::reset() noexcept {
    decoder_.reset();
    pending_offset_ = 0;
    pending_len_ = 0;
}

IpcErrorCode IpcFrameReader::read_frame(
    int fd,
    std::string& out_frame,
    int initial_deadline_ms,
    int incomplete_deadline_ms) {
    if (fd < 0 || initial_deadline_ms <= 0 || incomplete_deadline_ms <= 0) {
        return IpcErrorCode::InvalidArgument;
    }

    out_frame.clear();

    // First drain any already-buffered coalesced bytes from a prior recv().
    if (pending_offset_ < pending_len_) {
        const auto fed = decoder_.feed(read_buf_.data() + pending_offset_, pending_len_ - pending_offset_);
        pending_offset_ += fed.bytes_consumed;
        if (pending_offset_ == pending_len_) {
            pending_offset_ = 0;
            pending_len_ = 0;
        }
        if (fed.error != IpcErrorCode::None) {
            return fed.error;
        }
        if (fed.frame.has_value()) {
            out_frame = std::move(*fed.frame);
            return IpcErrorCode::None;
        }
    }

    const auto initial_deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(initial_deadline_ms);
    bool have_incomplete_deadline = decoder_.has_partial_frame();
    auto incomplete_deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(incomplete_deadline_ms);

    while (true) {
        const int wait_ms = have_incomplete_deadline
            ? remaining_ms(incomplete_deadline)
            : remaining_ms(initial_deadline);

        if (wait_ms <= 0) {
            return have_incomplete_deadline
                ? IpcErrorCode::TimeoutIncompleteFrame
                : IpcErrorCode::TimeoutInitialFrame;
        }

        pollfd pfd{};
        pfd.fd = fd;
        pfd.events = POLLIN;
        const int poll_rc = ::poll(&pfd, 1, wait_ms);
        if (poll_rc < 0) {
            if (errno == EINTR) {
                continue;
            }
            return IpcErrorCode::SocketError;
        }
        if (poll_rc == 0) {
            return have_incomplete_deadline
                ? IpcErrorCode::TimeoutIncompleteFrame
                : IpcErrorCode::TimeoutInitialFrame;
        }

        const ssize_t n = ::recv(fd, read_buf_.data(), read_buf_.size(), 0);
        if (n < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
                continue;
            }
            return IpcErrorCode::SocketError;
        }
        if (n == 0) {
            return decoder_.on_eof();
        }

        if (!have_incomplete_deadline) {
            have_incomplete_deadline = true;
            incomplete_deadline =
                std::chrono::steady_clock::now() + std::chrono::milliseconds(incomplete_deadline_ms);
        }

        pending_offset_ = 0;
        pending_len_ = static_cast<size_t>(n);

        const auto fed = decoder_.feed(read_buf_.data(), pending_len_);
        pending_offset_ = fed.bytes_consumed;
        if (pending_offset_ == pending_len_) {
            pending_offset_ = 0;
            pending_len_ = 0;
        }
        if (fed.error != IpcErrorCode::None) {
            return fed.error;
        }
        if (fed.frame.has_value()) {
            out_frame = std::move(*fed.frame);
            return IpcErrorCode::None;
        }
    }
}

bool encode_frame(const std::string& payload, std::vector<uint8_t>& out, IpcErrorCode* err) {
    if (payload.empty()) {
        if (err) *err = IpcErrorCode::ZeroLengthFrame;
        return false;
    }
    if (payload.size() > kMaxFramePayloadBytes) {
        if (err) *err = IpcErrorCode::OversizedFrame;
        return false;
    }

    const uint32_t len = static_cast<uint32_t>(payload.size());
    out.resize(kFrameHeaderBytes + payload.size());
    out[0] = static_cast<uint8_t>((len >> 24) & 0xFFu);
    out[1] = static_cast<uint8_t>((len >> 16) & 0xFFu);
    out[2] = static_cast<uint8_t>((len >> 8) & 0xFFu);
    out[3] = static_cast<uint8_t>(len & 0xFFu);
    std::memcpy(out.data() + kFrameHeaderBytes, payload.data(), payload.size());
    if (err) *err = IpcErrorCode::None;
    return true;
}

std::pair<UniqueFd, UniqueFd> create_unix_socketpair(IpcErrorCode* err) {
    int fds[2] = {-1, -1};
#ifdef SOCK_NONBLOCK
    const int sock_type = SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC;
    if (::socketpair(AF_UNIX, sock_type, 0, fds) < 0) {
        if (err) *err = IpcErrorCode::SocketError;
        return {UniqueFd{}, UniqueFd{}};
    }
#else
    if (::socketpair(AF_UNIX, SOCK_STREAM, 0, fds) < 0) {
        if (err) *err = IpcErrorCode::SocketError;
        return {UniqueFd{}, UniqueFd{}};
    }
    if (!set_fd_cloexec_nonblock(fds[0]) || !set_fd_cloexec_nonblock(fds[1])) {
        ::close(fds[0]);
        ::close(fds[1]);
        if (err) *err = IpcErrorCode::SocketError;
        return {UniqueFd{}, UniqueFd{}};
    }
#endif
    if (err) *err = IpcErrorCode::None;
    return {UniqueFd{fds[0]}, UniqueFd{fds[1]}};
}

UniqueFd bind_unix_listener(const std::string& socket_path, int backlog, IpcErrorCode* err) {
    sockaddr_un addr{};
    socklen_t addr_len = 0;
    if (!make_sockaddr_un(socket_path, addr, addr_len) || backlog <= 0) {
        if (err) *err = IpcErrorCode::InvalidArgument;
        return UniqueFd{};
    }

    UniqueFd fd(::socket(AF_UNIX, SOCK_STREAM, 0));
    if (!fd || !set_fd_cloexec_nonblock(fd.get())) {
        if (err) *err = IpcErrorCode::SocketError;
        return UniqueFd{};
    }

    if (::bind(fd.get(), reinterpret_cast<const sockaddr*>(&addr), addr_len) < 0) {
        if (err) *err = IpcErrorCode::SocketError;
        return UniqueFd{};
    }

    if (::listen(fd.get(), backlog) < 0) {
        if (err) *err = IpcErrorCode::SocketError;
        return UniqueFd{};
    }

    if (err) *err = IpcErrorCode::None;
    return fd;
}

UniqueFd accept_unix_client(int listen_fd, int timeout_ms, IpcErrorCode* err) {
    if (listen_fd < 0 || timeout_ms <= 0) {
        if (err) *err = IpcErrorCode::InvalidArgument;
        return UniqueFd{};
    }

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    while (true) {
        const int wait_ms = remaining_ms(deadline);
        if (wait_ms <= 0) {
            if (err) *err = IpcErrorCode::TimeoutInitialFrame;
            return UniqueFd{};
        }

        pollfd pfd{};
        pfd.fd = listen_fd;
        pfd.events = POLLIN;
        const int rc = ::poll(&pfd, 1, wait_ms);
        if (rc < 0) {
            if (errno == EINTR) {
                continue;
            }
            if (err) *err = IpcErrorCode::SocketError;
            return UniqueFd{};
        }
        if (rc == 0) {
            if (err) *err = IpcErrorCode::TimeoutInitialFrame;
            return UniqueFd{};
        }

        const int client_raw = ::accept(listen_fd, nullptr, nullptr);
        if (client_raw < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
                continue;
            }
            if (err) *err = IpcErrorCode::SocketError;
            return UniqueFd{};
        }

        UniqueFd client_fd(client_raw);
        if (!set_fd_cloexec_nonblock(client_fd.get())) {
            if (err) *err = IpcErrorCode::SocketError;
            return UniqueFd{};
        }
        if (err) *err = IpcErrorCode::None;
        return client_fd;
    }
}

UniqueFd connect_unix_client(const std::string& socket_path, int timeout_ms, IpcErrorCode* err) {
    sockaddr_un addr{};
    socklen_t addr_len = 0;
    if (!make_sockaddr_un(socket_path, addr, addr_len) || timeout_ms <= 0) {
        if (err) *err = IpcErrorCode::InvalidArgument;
        return UniqueFd{};
    }

    UniqueFd fd(::socket(AF_UNIX, SOCK_STREAM, 0));
    if (!fd || !set_fd_cloexec_nonblock(fd.get())) {
        if (err) *err = IpcErrorCode::SocketError;
        return UniqueFd{};
    }

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    if (::connect(fd.get(), reinterpret_cast<const sockaddr*>(&addr), addr_len) == 0) {
        if (err) *err = IpcErrorCode::None;
        return fd;
    }
    if (errno != EINPROGRESS) {
        if (err) *err = IpcErrorCode::SocketError;
        return UniqueFd{};
    }

    while (true) {
        const int wait_ms = remaining_ms(deadline);
        if (wait_ms <= 0) {
            if (err) *err = IpcErrorCode::TimeoutInitialFrame;
            return UniqueFd{};
        }

        pollfd pfd{};
        pfd.fd = fd.get();
        pfd.events = POLLOUT;
        const int rc = ::poll(&pfd, 1, wait_ms);
        if (rc < 0) {
            if (errno == EINTR) {
                continue;
            }
            if (err) *err = IpcErrorCode::SocketError;
            return UniqueFd{};
        }
        if (rc == 0) {
            if (err) *err = IpcErrorCode::TimeoutInitialFrame;
            return UniqueFd{};
        }

        int so_err = 0;
        socklen_t so_len = sizeof(so_err);
        if (::getsockopt(fd.get(), SOL_SOCKET, SO_ERROR, &so_err, &so_len) < 0 || so_err != 0) {
            if (err) *err = IpcErrorCode::SocketError;
            return UniqueFd{};
        }
        if (err) *err = IpcErrorCode::None;
        return fd;
    }
}

IpcErrorCode write_frame_with_deadline(int fd, const std::vector<uint8_t>& frame, int write_deadline_ms) {
    if (fd < 0 || frame.size() <= kFrameHeaderBytes ||
        frame.size() > kFrameHeaderBytes + kMaxFramePayloadBytes || write_deadline_ms <= 0) {
        return IpcErrorCode::InvalidArgument;
    }

    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(write_deadline_ms);
    size_t sent = 0;

    while (sent < frame.size()) {
        const int wait_ms = remaining_ms(deadline);
        if (wait_ms <= 0) {
            return IpcErrorCode::TimeoutWrite;
        }

        pollfd pfd{};
        pfd.fd = fd;
        pfd.events = POLLOUT;
        const int rc = ::poll(&pfd, 1, wait_ms);
        if (rc < 0) {
            if (errno == EINTR) {
                continue;
            }
            return IpcErrorCode::SocketError;
        }
        if (rc == 0) {
            return IpcErrorCode::TimeoutWrite;
        }

        int flags = 0;
#ifdef MSG_NOSIGNAL
        flags |= MSG_NOSIGNAL;
#endif
        const ssize_t n = ::send(fd, frame.data() + sent, frame.size() - sent, flags);
        if (n < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
                continue;
            }
            return IpcErrorCode::SocketError;
        }
        if (n == 0) {
            return IpcErrorCode::SocketError;
        }
        sent += static_cast<size_t>(n);
    }

    return IpcErrorCode::None;
}

}  // namespace oj::broker
