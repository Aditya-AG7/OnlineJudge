#ifndef ONLINEJUDGE_BROKER_IPC_HPP
#define ONLINEJUDGE_BROKER_IPC_HPP

#include "unique_fd.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace oj::broker {

inline constexpr uint32_t kMaxFramePayloadBytes = 4194304u;  // 4 MiB
inline constexpr size_t kFrameHeaderBytes = 4u;
inline constexpr size_t kMaxProductionIpcConnections = 2u;
inline constexpr int kInitialFrameDeadlineMs = 5000;
inline constexpr int kIncompleteFrameDeadlineMs = 5000;
inline constexpr int kResponseWriteDeadlineMs = 5000;
inline constexpr size_t kIpcReadChunkBytes = 65536u;

enum class IpcErrorCode {
    None = 0,
    CleanEof,
    TruncatedFrame,
    ZeroLengthFrame,
    OversizedFrame,
    TimeoutInitialFrame,
    TimeoutIncompleteFrame,
    TimeoutWrite,
    SocketError,
    InvalidArgument,
    ConnectionLimitExceeded,
    ChannelAlreadyOccupied,
};

const char* to_string(IpcErrorCode code) noexcept;

enum class ChannelRole {
    Execution = 0,
    Control = 1,
};

const char* to_string(ChannelRole role) noexcept;

/**
 * Enforces bounded production IPC connection limits:
 * at most 2 authenticated connections (1 execution channel + 1 control channel).
 */
class ConnectionRegistry {
public:
    IpcErrorCode open_connection(ChannelRole role, uint64_t connection_id) noexcept;
    std::optional<ChannelRole> close_connection(uint64_t connection_id) noexcept;

    size_t active_count() const noexcept;
    bool has_execution_owner() const noexcept;
    std::optional<uint64_t> execution_owner_id() const noexcept;
    size_t control_count() const noexcept;
    bool contains(uint64_t connection_id) const noexcept;

private:
    struct Slot {
        bool occupied = false;
        uint64_t connection_id = 0;
        ChannelRole role = ChannelRole::Control;
    };

    std::array<Slot, kMaxProductionIpcConnections> slots_{};
};

/**
 * Bounded incremental decoder for 4-byte big-endian length-prefixed frames.
 * Rejects zero-length and oversized (> 4,194,304 bytes) frames before allocating
 * any payload buffer.
 */
class FrameDecoder {
public:
    FrameDecoder() noexcept = default;
    explicit FrameDecoder(uint32_t max_payload_bytes) noexcept
        : max_payload_bytes_(max_payload_bytes == 0 ? kMaxFramePayloadBytes : max_payload_bytes) {}

    struct FeedResult {
        IpcErrorCode error = IpcErrorCode::None;
        size_t bytes_consumed = 0;
        std::optional<std::string> frame;
    };

    void set_max_payload_bytes(uint32_t max_payload_bytes) noexcept {
        max_payload_bytes_ = (max_payload_bytes == 0 || max_payload_bytes > kMaxFramePayloadBytes)
            ? kMaxFramePayloadBytes
            : max_payload_bytes;
    }
    uint32_t max_payload_bytes() const noexcept { return max_payload_bytes_; }

    FeedResult feed(const uint8_t* data, size_t len);
    IpcErrorCode on_eof() noexcept;
    bool has_partial_frame() const noexcept;
    uint32_t expected_length() const noexcept { return expected_length_; }
    size_t buffered_payload_bytes() const noexcept { return payload_.size(); }
    void reset() noexcept;

private:
    enum class State {
        ReadingHeader,
        ReadingPayload,
        Failed,
    };

    uint32_t max_payload_bytes_ = kMaxFramePayloadBytes;
    State state_ = State::ReadingHeader;
    IpcErrorCode last_error_ = IpcErrorCode::None;
    std::array<uint8_t, kFrameHeaderBytes> header_buf_{};
    size_t header_pos_ = 0;
    uint32_t expected_length_ = 0;
    std::string payload_;
};

/**
 * Fixed-capacity buffered socket reader preserving coalesced bytes across calls.
 */
class IpcFrameReader {
public:
    IpcErrorCode read_frame(
        int fd,
        std::string& out_frame,
        int initial_deadline_ms = kInitialFrameDeadlineMs,
        int incomplete_deadline_ms = kIncompleteFrameDeadlineMs);

    bool has_partial_frame() const noexcept { return decoder_.has_partial_frame(); }
    void reset() noexcept;

private:
    FrameDecoder decoder_;
    std::array<uint8_t, kIpcReadChunkBytes> read_buf_{};
    size_t pending_offset_ = 0;
    size_t pending_len_ = 0;
};

bool encode_frame(const std::string& payload, std::vector<uint8_t>& out, IpcErrorCode* err = nullptr);

std::pair<UniqueFd, UniqueFd> create_unix_socketpair(IpcErrorCode* err = nullptr);
UniqueFd bind_unix_listener(const std::string& socket_path, int backlog = 8, IpcErrorCode* err = nullptr);
UniqueFd accept_unix_client(int listen_fd, int timeout_ms, IpcErrorCode* err = nullptr);
UniqueFd connect_unix_client(const std::string& socket_path, int timeout_ms, IpcErrorCode* err = nullptr);

IpcErrorCode write_frame_with_deadline(
    int fd,
    const std::vector<uint8_t>& frame,
    int write_deadline_ms = kResponseWriteDeadlineMs);

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_IPC_HPP
