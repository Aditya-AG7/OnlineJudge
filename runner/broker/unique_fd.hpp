#ifndef ONLINEJUDGE_BROKER_UNIQUE_FD_HPP
#define ONLINEJUDGE_BROKER_UNIQUE_FD_HPP

#include <cerrno>
#include <unistd.h>
#include <utility>

namespace oj::broker {

/**
 * Move-only RAII wrapper for POSIX file descriptors.
 * Prevents copying, double-close, and descriptor leaks.
 */
class UniqueFd {
public:
    UniqueFd() noexcept = default;

    explicit UniqueFd(int fd) noexcept : fd_(fd) {}

    ~UniqueFd() noexcept {
        reset();
    }

    UniqueFd(const UniqueFd&) = delete;
    UniqueFd& operator=(const UniqueFd&) = delete;

    UniqueFd(UniqueFd&& other) noexcept : fd_(other.release()) {}

    UniqueFd& operator=(UniqueFd&& other) noexcept {
        if (this != &other) {
            reset(other.release());
        }
        return *this;
    }

    int get() const noexcept {
        return fd_;
    }

    bool valid() const noexcept {
        return fd_ >= 0;
    }

    explicit operator bool() const noexcept {
        return valid();
    }

    int release() noexcept {
        const int released = fd_;
        fd_ = -1;
        return released;
    }

    void reset(int new_fd = -1) noexcept {
        if (fd_ == new_fd) {
            return;
        }
        const int saved_errno = errno;
        if (fd_ >= 0) {
            // Do not retry ::close on EINTR on Linux; descriptor is already invalidated.
            ::close(fd_);
        }
        fd_ = new_fd;
        errno = saved_errno;
    }

    void swap(UniqueFd& other) noexcept {
        std::swap(fd_, other.fd_);
    }

private:
    int fd_ = -1;
};

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_UNIQUE_FD_HPP
