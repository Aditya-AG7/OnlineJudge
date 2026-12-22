#include "state.hpp"
#include "cgroups.hpp"
#include "workspace.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#include <utility>

namespace oj::broker {

namespace {

using Json = nlohmann::json;

bool is_valid_instance_or_boot_id(std::string_view s) noexcept {
    if (s.empty() || s.size() > 64u) {
        return false;
    }
    for (unsigned char ch : s) {
        const bool ok =
            (ch >= 'A' && ch <= 'Z') ||
            (ch >= 'a' && ch <= 'z') ||
            (ch >= '0' && ch <= '9') ||
            ch == '_' ||
            ch == '-';
        if (!ok) {
            return false;
        }
    }
    return true;
}

bool is_valid_utc_timestamp(std::string_view s) noexcept {
    // Expect YYYY-MM-DDTHH:MM:SSZ or YYYY-MM-DDTHH:MM:SS.sssZ
    if (s.size() != 20u && s.size() != 24u) {
        return false;
    }
    auto is_digit = [](char c) { return c >= '0' && c <= '9'; };
    for (size_t i : {0u, 1u, 2u, 3u, 5u, 6u, 8u, 9u, 11u, 12u, 14u, 15u, 17u, 18u}) {
        if (!is_digit(s[i])) return false;
    }
    if (s[4] != '-' || s[7] != '-' || s[10] != 'T' || s[13] != ':' || s[16] != ':') {
        return false;
    }
    if (s.size() == 20u) {
        return s[19] == 'Z';
    }
    return s[19] == '.' && is_digit(s[20]) && is_digit(s[21]) && is_digit(s[22]) && s[23] == 'Z';
}

bool is_allowed_profile(std::string_view p) noexcept {
    return p == "azure-small" || p == "standard";
}

bool is_allowed_failure_source(std::string_view s) noexcept {
    return s == "startup" || s == "execution" || s == "shutdown" || s == "infrastructure";
}

std::string sanitize_reason(std::string_view raw) {
    std::string out;
    out.reserve(std::min<size_t>(raw.size(), 512u));
    for (unsigned char ch : raw) {
        if (out.size() >= 512u) {
            break;
        }
        if (ch < 0x20u || ch == 0x7Fu) {
            out.push_back(' ');
        } else {
            out.push_back(static_cast<char>(ch));
        }
    }
    if (out.empty() || !is_nonempty_trimmed_utf8(out)) {
        return "Broker cleanup or durability failure recorded";
    }
    return out;
}

bool check_keys_allowlist(
    const Json& obj,
    std::initializer_list<const char*> allowed,
    std::string& err_msg) {
    for (auto it = obj.begin(); it != obj.end(); ++it) {
        bool found = false;
        for (const char* k : allowed) {
            if (it.key() == k) {
                found = true;
                break;
            }
        }
        if (!found) {
            err_msg = "Unexpected field in state JSON";
            return false;
        }
    }
    return true;
}

bool get_req_version_1(const Json& obj, std::string& err_msg) {
    if (!obj.contains("version") || !obj.at("version").is_number_integer()) {
        err_msg = "Missing or non-integer schema version";
        return false;
    }
    const Json& v = obj.at("version");
    uint64_t ver = 0;
    if (v.is_number_unsigned()) {
        ver = v.get<uint64_t>();
    } else {
        const int64_t sv = v.get<int64_t>();
        if (sv < 0) {
            err_msg = "Unsupported schema version";
            return false;
        }
        ver = static_cast<uint64_t>(sv);
    }
    if (ver != kStateSchemaVersion) {
        err_msg = "Unsupported state schema version";
        return false;
    }
    return true;
}

bool get_req_string(const Json& obj, const char* key, std::string& out, std::string& err_msg) {
    if (!obj.contains(key) || !obj.at(key).is_string()) {
        err_msg = std::string("Missing or non-string field: ") + key;
        return false;
    }
    out = obj.at(key).get<std::string>();
    if (!is_valid_utf8(out)) {
        err_msg = std::string("Invalid UTF-8 in field: ") + key;
        return false;
    }
    return true;
}

bool get_opt_nullable_string(
    const Json& obj,
    const char* key,
    std::optional<std::string>& out,
    std::string& err_msg) {
    if (!obj.contains(key)) {
        err_msg = std::string("Missing field: ") + key;
        return false;
    }
    const Json& v = obj.at(key);
    if (v.is_null()) {
        out.reset();
        return true;
    }
    if (!v.is_string()) {
        err_msg = std::string("Field must be string or null: ") + key;
        return false;
    }
    std::string s = v.get<std::string>();
    if (!is_valid_utf8(s)) {
        err_msg = std::string("Invalid UTF-8 in field: ") + key;
        return false;
    }
    out = std::move(s);
    return true;
}

std::string serialize_initialized_record(const InitializedRecord& rec) {
    Json j = Json::object();
    j["version"] = rec.version;
    j["profile"] = rec.profile;
    j["initialized_at"] = rec.initialized_at;
    return j.dump(2, ' ', false, Json::error_handler_t::strict) + "\n";
}

std::string serialize_session_record(const SessionRecord& rec) {
    Json j = Json::object();
    j["version"] = rec.version;
    j["state"] = to_string(rec.state);
    j["broker_instance_id"] = rec.broker_instance_id.has_value() ? Json(*rec.broker_instance_id) : Json(nullptr);
    j["boot_id"] = rec.boot_id.has_value() ? Json(*rec.boot_id) : Json(nullptr);
    j["started_at"] = rec.started_at.has_value() ? Json(*rec.started_at) : Json(nullptr);
    j["closed_at"] = rec.closed_at.has_value() ? Json(*rec.closed_at) : Json(nullptr);
    return j.dump(2, ' ', false, Json::error_handler_t::strict) + "\n";
}

std::string serialize_active_job_marker(const ActiveJobMarker& marker) {
    Json j = Json::object();
    j["version"] = marker.version;
    j["job_id"] = marker.job_id;
    j["broker_instance_id"] = marker.broker_instance_id;
    j["admitted_at"] = marker.admitted_at;
    j["admission_state"] = marker.admission_state;
    return j.dump(2, ' ', false, Json::error_handler_t::strict) + "\n";
}

std::string serialize_cleanup_failure_record(const CleanupFailureRecord& rec) {
    Json j = Json::object();
    j["version"] = rec.version;
    j["cleanup_failed"] = rec.cleanup_failed;
    j["source"] = rec.source;
    j["code"] = rec.code;
    j["reason"] = rec.reason;
    j["broker_instance_id"] = rec.broker_instance_id;
    j["job_id"] = rec.job_id.has_value() ? Json(*rec.job_id) : Json(nullptr);
    j["failed_at"] = rec.failed_at;
    return j.dump(2, ' ', false, Json::error_handler_t::strict) + "\n";
}

std::optional<std::string> generate_broker_instance_id(const RandomBytesFn& rng) {
    if (!rng) {
        return std::nullopt;
    }
    std::array<uint8_t, 16> bytes{};
    if (!rng(bytes.data(), bytes.size())) {
        return std::nullopt;
    }
    bytes[6] = static_cast<uint8_t>((bytes[6] & 0x0Fu) | 0x40u);
    bytes[8] = static_cast<uint8_t>((bytes[8] & 0x3Fu) | 0x80u);
    constexpr char kHex[] = "0123456789abcdef";
    std::string id;
    id.reserve(40u);
    id.append("brk-");
    for (size_t i = 0; i < bytes.size(); ++i) {
        if (i == 4u || i == 6u || i == 8u || i == 10u) {
            id.push_back('-');
        }
        id.push_back(kHex[(bytes[i] >> 4) & 0x0Fu]);
        id.push_back(kHex[bytes[i] & 0x0Fu]);
    }
    return id;
}

bool checked_write_all(const FsOps& fs, int fd, const std::string& data) {
    size_t offset = 0;
    while (offset < data.size()) {
        const ssize_t n = fs.write_fn(fd, data.data() + offset, data.size() - offset);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return false;
        }
        if (n == 0) {
            errno = EIO;
            return false;
        }
        offset += static_cast<size_t>(n);
    }
    return true;
}

bool checked_fsync(const FsOps& fs, int fd) {
    while (true) {
        if (fs.fsync_fn(fd) == 0) {
            return true;
        }
        if (errno == EINTR) {
            continue;
        }
        return false;
    }
}

inline constexpr size_t kMaxStateDirEntries = 64u;

bool validate_dir_stat(
    const struct stat& st,
    uid_t expected_uid,
    std::optional<dev_t> expected_dev,
    std::string& err_msg) {
    if (!S_ISDIR(st.st_mode)) {
        err_msg = "State path is not a directory";
        return false;
    }
    if ((st.st_mode & 0777) != 0700) {
        err_msg = "State directory permissions must be strictly 0700";
        return false;
    }
    if (st.st_uid != expected_uid) {
        err_msg = "State directory ownership mismatch";
        return false;
    }
    if (expected_dev.has_value() && st.st_dev != *expected_dev) {
        err_msg = "Unexpected mount crossing detected in state directory";
        return false;
    }
    return true;
}

bool validate_file_stat(
    const struct stat& st,
    uid_t expected_uid,
    bool check_size,
    bool require_single_link,
    std::optional<dev_t> expected_dev,
    std::string& err_msg) {
    if (!S_ISREG(st.st_mode)) {
        err_msg = "State file is not a regular file (FIFO/device/socket/symlink forbidden)";
        return false;
    }
    if (require_single_link && st.st_nlink != 1) {
        err_msg = "Unexpected hard-linked state file (nlink != 1)";
        return false;
    }
    if ((st.st_mode & 0777) != 0600) {
        err_msg = "State file permissions must be strictly 0600";
        return false;
    }
    if (st.st_uid != expected_uid) {
        err_msg = "State file ownership mismatch";
        return false;
    }
    if (expected_dev.has_value() && st.st_dev != *expected_dev) {
        err_msg = "Unexpected mount crossing detected in state file";
        return false;
    }
    if (check_size && (st.st_size < 0 || static_cast<uint64_t>(st.st_size) > kMaxStateFileBytes)) {
        err_msg = "State file exceeds maximum size";
        return false;
    }
    return true;
}

bool is_allowed_root_entry(std::string_view name) noexcept {
    return name == "." ||
           name == ".." ||
           name == "initialized.json" ||
           name == "session.json" ||
           name == "broker.lock" ||
           name == "active" ||
           name == "cleanup-failure.json";
}

}  // namespace

const char* to_string(SessionMarkerState state) noexcept {
    switch (state) {
        case SessionMarkerState::Clean: return "CLEAN";
        case SessionMarkerState::Open: return "OPEN";
    }
    return "UNKNOWN";
}

std::optional<SessionMarkerState> parse_session_marker_state(std::string_view raw) noexcept {
    if (raw == "CLEAN") return SessionMarkerState::Clean;
    if (raw == "OPEN") return SessionMarkerState::Open;
    return std::nullopt;
}

FsOps default_fs_ops() {
    FsOps ops;
    ops.lstat_fn = [](const char* path, struct stat* st) { return ::lstat(path, st); };
    ops.open_fn = [](const char* path, int flags, mode_t mode) { return ::open(path, flags, mode); };
    ops.openat_fn = [](int dirfd, const char* path, int flags, mode_t mode) { return ::openat(dirfd, path, flags, mode); };
    ops.mkdirat_fn = [](int dirfd, const char* path, mode_t mode) { return ::mkdirat(dirfd, path, mode); };
    ops.mkdir_fn = [](const char* path, mode_t mode) { return ::mkdir(path, mode); };
    ops.fstat_fn = [](int fd, struct stat* st) { return ::fstat(fd, st); };
    ops.fstatat_fn = [](int dirfd, const char* path, struct stat* st, int flags) { return ::fstatat(dirfd, path, st, flags); };
    ops.flock_fn = [](int fd, int operation) { return ::flock(fd, operation); };
    ops.read_fn = [](int fd, void* buf, size_t count) { return ::read(fd, buf, count); };
    ops.write_fn = [](int fd, const void* buf, size_t count) { return ::write(fd, buf, count); };
    ops.fsync_fn = [](int fd) { return ::fsync(fd); };
    ops.close_fn = [](int fd) { return ::close(fd); };
    ops.renameat_fn = [](int odf, const char* op, int ndf, const char* np) { return ::renameat(odf, op, ndf, np); };
    ops.renameat2_fn = [](int odf, const char* op, int ndf, const char* np, unsigned int flags) {
        return ::renameat2(odf, op, ndf, np, flags);
    };
    ops.unlinkat_fn = [](int dirfd, const char* path, int flags) { return ::unlinkat(dirfd, path, flags); };
    ops.fdopendir_fn = [](int fd) { return ::fdopendir(fd); };
    ops.readdir_fn = [](DIR* dirp) { return ::readdir(dirp); };
    ops.closedir_fn = [](DIR* dirp) { return ::closedir(dirp); };
    return ops;
}

std::optional<std::string> system_utc_timestamp() {
    std::timespec ts{};
    if (::clock_gettime(CLOCK_REALTIME, &ts) != 0) {
        return std::nullopt;
    }
    std::tm tm_utc{};
    if (::gmtime_r(&ts.tv_sec, &tm_utc) == nullptr) {
        return std::nullopt;
    }
    char buf[32]{};
    const int ms = static_cast<int>(ts.tv_nsec / 1000000L);
    const int written = std::snprintf(
        buf,
        sizeof(buf),
        "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
        tm_utc.tm_year + 1900,
        tm_utc.tm_mon + 1,
        tm_utc.tm_mday,
        tm_utc.tm_hour,
        tm_utc.tm_min,
        tm_utc.tm_sec,
        ms);
    if (written != 24) {
        return std::nullopt;
    }
    return std::string(buf, static_cast<size_t>(written));
}

std::optional<std::string> system_boot_id() {
    UniqueFd fd(::open("/proc/sys/kernel/random/boot_id", O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
    if (!fd) {
        return std::nullopt;
    }
    char buf[64]{};
    const ssize_t n = ::read(fd.get(), buf, sizeof(buf) - 1u);
    if (n <= 0) {
        return std::nullopt;
    }
    std::string raw(buf, static_cast<size_t>(n));
    while (!raw.empty() && (raw.back() == '\n' || raw.back() == '\r' || raw.back() == ' ')) {
        raw.pop_back();
    }
    if (!is_valid_instance_or_boot_id(raw)) {
        return std::nullopt;
    }
    return raw;
}

uid_t StateConfig::effective_uid() const noexcept {
    return use_current_euid ? ::geteuid() : expected_uid;
}

bool parse_initialized_record(std::string_view json_text, InitializedRecord& out, std::string& err_msg) {
    Json root;
    ProtocolError perr;
    if (!parse_strict_json_object(json_text, root, perr, kMaxStateFileBytes)) {
        err_msg = perr.message;
        return false;
    }
    if (!check_keys_allowlist(root, {"version", "profile", "initialized_at"}, err_msg) ||
        !get_req_version_1(root, err_msg) ||
        !get_req_string(root, "profile", out.profile, err_msg) ||
        !get_req_string(root, "initialized_at", out.initialized_at, err_msg)) {
        return false;
    }
    if (!is_allowed_profile(out.profile)) {
        err_msg = "Unsupported initialized.json profile";
        return false;
    }
    if (!is_valid_utc_timestamp(out.initialized_at)) {
        err_msg = "Invalid initialized_at UTC timestamp";
        return false;
    }
    out.version = kStateSchemaVersion;
    return true;
}

bool parse_session_record(std::string_view json_text, SessionRecord& out, std::string& err_msg) {
    Json root;
    ProtocolError perr;
    if (!parse_strict_json_object(json_text, root, perr, kMaxStateFileBytes)) {
        err_msg = perr.message;
        return false;
    }
    std::string state_str;
    if (!check_keys_allowlist(
            root,
            {"version", "state", "broker_instance_id", "boot_id", "started_at", "closed_at"},
            err_msg) ||
        !get_req_version_1(root, err_msg) ||
        !get_req_string(root, "state", state_str, err_msg) ||
        !get_opt_nullable_string(root, "broker_instance_id", out.broker_instance_id, err_msg) ||
        !get_opt_nullable_string(root, "boot_id", out.boot_id, err_msg) ||
        !get_opt_nullable_string(root, "started_at", out.started_at, err_msg) ||
        !get_opt_nullable_string(root, "closed_at", out.closed_at, err_msg)) {
        return false;
    }
    const auto parsed_state = parse_session_marker_state(state_str);
    if (!parsed_state.has_value()) {
        err_msg = "Unsupported session state";
        return false;
    }
    out.state = *parsed_state;
    out.version = kStateSchemaVersion;

    if (out.broker_instance_id.has_value() && !is_valid_instance_or_boot_id(*out.broker_instance_id)) {
        err_msg = "Invalid broker_instance_id";
        return false;
    }
    if (out.boot_id.has_value() && !is_valid_instance_or_boot_id(*out.boot_id)) {
        err_msg = "Invalid boot_id";
        return false;
    }
    if (out.started_at.has_value() && !is_valid_utc_timestamp(*out.started_at)) {
        err_msg = "Invalid started_at timestamp";
        return false;
    }
    if (out.closed_at.has_value() && !is_valid_utc_timestamp(*out.closed_at)) {
        err_msg = "Invalid closed_at timestamp";
        return false;
    }

    if (out.state == SessionMarkerState::Open) {
        if (!out.broker_instance_id.has_value() ||
            !out.boot_id.has_value() ||
            !out.started_at.has_value() ||
            out.closed_at.has_value()) {
            err_msg = "OPEN session must contain broker_instance_id, boot_id, started_at and null closed_at";
            return false;
        }
    }
    return true;
}

bool parse_active_job_marker(std::string_view json_text, ActiveJobMarker& out, std::string& err_msg) {
    Json root;
    ProtocolError perr;
    if (!parse_strict_json_object(json_text, root, perr, kMaxStateFileBytes)) {
        err_msg = perr.message;
        return false;
    }
    if (!check_keys_allowlist(
            root,
            {"version", "job_id", "broker_instance_id", "admitted_at", "admission_state"},
            err_msg) ||
        !get_req_version_1(root, err_msg) ||
        !get_req_string(root, "job_id", out.job_id, err_msg) ||
        !get_req_string(root, "broker_instance_id", out.broker_instance_id, err_msg) ||
        !get_req_string(root, "admitted_at", out.admitted_at, err_msg) ||
        !get_req_string(root, "admission_state", out.admission_state, err_msg)) {
        return false;
    }
    if (!is_valid_broker_job_id(out.job_id)) {
        err_msg = "Invalid active-job marker job_id";
        return false;
    }
    if (!is_valid_instance_or_boot_id(out.broker_instance_id)) {
        err_msg = "Invalid active-job marker broker_instance_id";
        return false;
    }
    if (!is_valid_utc_timestamp(out.admitted_at)) {
        err_msg = "Invalid active-job marker admitted_at";
        return false;
    }
    if (out.admission_state != "JOB_ADMITTED") {
        err_msg = "Invalid active-job marker admission_state";
        return false;
    }
    out.version = kStateSchemaVersion;
    return true;
}

bool parse_cleanup_failure_record(std::string_view json_text, CleanupFailureRecord& out, std::string& err_msg) {
    Json root;
    ProtocolError perr;
    if (!parse_strict_json_object(json_text, root, perr, kMaxStateFileBytes)) {
        err_msg = perr.message;
        return false;
    }
    if (!check_keys_allowlist(
            root,
            {"version", "cleanup_failed", "source", "code", "reason", "broker_instance_id", "job_id", "failed_at"},
            err_msg) ||
        !get_req_version_1(root, err_msg)) {
        return false;
    }
    if (!root.contains("cleanup_failed") || !root.at("cleanup_failed").is_boolean() ||
        root.at("cleanup_failed").get<bool>() != true) {
        err_msg = "cleanup_failed must be true";
        return false;
    }
    out.cleanup_failed = true;
    if (!get_req_string(root, "source", out.source, err_msg) ||
        !get_req_string(root, "code", out.code, err_msg) ||
        !get_req_string(root, "reason", out.reason, err_msg) ||
        !get_req_string(root, "broker_instance_id", out.broker_instance_id, err_msg) ||
        !get_opt_nullable_string(root, "job_id", out.job_id, err_msg) ||
        !get_req_string(root, "failed_at", out.failed_at, err_msg)) {
        return false;
    }
    if (!is_allowed_failure_source(out.source)) {
        err_msg = "Disallowed cleanup-failure source";
        return false;
    }
    if (!is_allowed_error_code(out.code)) {
        err_msg = "Disallowed cleanup-failure code";
        return false;
    }
    if (out.reason.empty() || out.reason.size() > 512u || !is_nonempty_trimmed_utf8(out.reason)) {
        err_msg = "Invalid cleanup-failure reason";
        return false;
    }
    if (!is_valid_instance_or_boot_id(out.broker_instance_id)) {
        err_msg = "Invalid cleanup-failure broker_instance_id";
        return false;
    }
    if (out.job_id.has_value() && !is_valid_broker_job_id(*out.job_id)) {
        err_msg = "Invalid cleanup-failure job_id";
        return false;
    }
    if (!is_valid_utc_timestamp(out.failed_at)) {
        err_msg = "Invalid cleanup-failure failed_at";
        return false;
    }
    out.version = kStateSchemaVersion;
    return true;
}

StateResult initialize_state_root(const StateConfig& config, const FsOps& fs) {
    auto fail = [](std::string code, std::string msg) {
        return StateResult{false, std::move(code), std::move(msg)};
    };

    if (config.state_root.empty() || config.state_root.find('\0') != std::string::npos) {
        return fail("ERR_INVALID_ARGUMENT", "Invalid state_root path");
    }
    if (!is_allowed_profile(config.profile)) {
        return fail("ERR_INVALID_ARGUMENT", "Unsupported resource profile for state initialization");
    }
    const uid_t expected_uid = config.effective_uid();
    const auto ts_opt = config.clock_utc ? config.clock_utc() : system_utc_timestamp();
    if (!ts_opt.has_value() || !is_valid_utc_timestamp(*ts_opt)) {
        return fail("ERR_INVALID_STATE", "Unable to acquire valid UTC timestamp for initialization");
    }

    UniqueFd root_parent;
    {
        const size_t slash = config.state_root.rfind('/');
        if (slash == std::string::npos || slash + 1u >= config.state_root.size()) {
            return fail("ERR_INVALID_ARGUMENT", "state_root must be an absolute path with a valid directory name");
        }
        const std::string parent_path = (slash == 0u) ? "/" : config.state_root.substr(0, slash);
        RootPinOptions p_opts;
        p_opts.ancestor_policy = config.ancestor_policy;
        p_opts.expected_root_uid = std::nullopt;
        p_opts.reject_group_or_world_write_on_root =
            !(config.ancestor_policy == AncestorWritablePolicy::AllowStickyTestTmp && parent_path == "/tmp");
        PinnedDir pinned_parent;
        const FsResult p_res = pin_trusted_root_dir(parent_path, p_opts, pinned_parent);
        if (!p_res.ok) {
            return fail(p_res.error_code.empty() ? "ERR_UNSAFE_ANCESTOR" : p_res.error_code, p_res.error_message);
        }
        root_parent = std::move(pinned_parent.fd);
    }

    struct stat root_st{};
    if (fs.lstat_fn(config.state_root.c_str(), &root_st) != 0) {
        if (errno != ENOENT) {
            return fail("ERR_STATE_INIT_FAILED", "Failed to stat state_root");
        }
        if (fs.mkdir_fn(config.state_root.c_str(), 0700) != 0) {
            return fail("ERR_STATE_INIT_FAILED", "Failed to create state_root with mode 0700");
        }
        if (fs.lstat_fn(config.state_root.c_str(), &root_st) != 0) {
            return fail("ERR_STATE_INIT_FAILED", "Failed to verify newly created state_root");
        }
    }

    if (S_ISLNK(root_st.st_mode)) {
        return fail("ERR_SYMLINK_DETECTED", "Refusing symlink state_root");
    }
    std::string stat_err;
    if (!validate_dir_stat(root_st, expected_uid, std::nullopt, stat_err)) {
        return fail("ERR_INVALID_PERMISSIONS", stat_err);
    }

    RootPinOptions root_opts;
    root_opts.ancestor_policy = config.ancestor_policy;
    root_opts.expected_root_uid = expected_uid;
    root_opts.reject_group_or_world_write_on_root = true;
    root_opts.required_root_mode = 0700;
    PinnedDir pinned_root;
    const FsResult rpin = pin_trusted_root_dir(config.state_root, root_opts, pinned_root);
    if (!rpin.ok) {
        return fail(rpin.error_code.empty() ? "ERR_STATE_INIT_FAILED" : rpin.error_code, rpin.error_message);
    }
    UniqueFd root_fd(std::move(pinned_root.fd));
    if (fs.fstat_fn(root_fd.get(), &root_st) != 0 ||
        !validate_dir_stat(root_st, expected_uid, std::nullopt, stat_err)) {
        return fail("ERR_INVALID_PERMISSIONS", "state_root descriptor validation failed");
    }

    // Refuse to initialize an unexpected non-empty existing state root.
    int scan_fd_raw = fs.openat_fn(root_fd.get(), ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
    if (scan_fd_raw < 0) {
        return fail("ERR_STATE_INIT_FAILED", "Failed to open directory stream for state_root");
    }
    DIR* dirp = fs.fdopendir_fn(scan_fd_raw);
    if (!dirp) {
        (void)fs.close_fn(scan_fd_raw);
        return fail("ERR_STATE_INIT_FAILED", "fdopendir failed on state_root");
    }
    bool has_entries = false;
    errno = 0;
    while (struct dirent* ent = fs.readdir_fn(dirp)) {
        const std::string_view name(ent->d_name);
        if (name != "." && name != "..") {
            has_entries = true;
            break;
        }
    }
    const int readdir_err = errno;
    (void)fs.closedir_fn(dirp);
    if (readdir_err != 0) {
        return fail("ERR_STATE_INIT_FAILED", "Failed scanning state_root");
    }
    if (has_entries) {
        return fail("ERR_STATE_ALREADY_EXISTS", "Refusing to initialize non-empty or existing state_root");
    }

    if (fs.mkdirat_fn(root_fd.get(), "active", 0700) != 0) {
        return fail("ERR_STATE_INIT_FAILED", "Failed to create active/ directory");
    }
    UniqueFd active_fd(fs.openat_fn(root_fd.get(), "active", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0));
    if (!active_fd) {
        return fail("ERR_STATE_INIT_FAILED", "Failed to open active/ directory");
    }
    struct stat active_st{};
    if (fs.fstat_fn(active_fd.get(), &active_st) != 0 ||
        !validate_dir_stat(active_st, expected_uid, root_st.st_dev, stat_err)) {
        return fail("ERR_INVALID_PERMISSIONS", "active/ directory validation failed");
    }
    if (!checked_fsync(fs, active_fd.get())) {
        return fail("ERR_DURABILITY_FAILED", "Failed to fsync active/ directory");
    }

    auto write_init_file = [&](const char* tmp_name, const char* final_name, const std::string& body) -> StateResult {
        int raw_tmp = fs.openat_fn(
            root_fd.get(),
            tmp_name,
            O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
            0600);
        if (raw_tmp < 0) {
            return fail("ERR_DURABILITY_FAILED", "Failed creating temp state file during initialization");
        }
        UniqueFd tmp_fd(raw_tmp);
        struct stat tst{};
        if (fs.fstat_fn(tmp_fd.get(), &tst) != 0 ||
            !validate_file_stat(tst, expected_uid, false, true, root_st.st_dev, stat_err)) {
            (void)fs.unlinkat_fn(root_fd.get(), tmp_name, 0);
            return fail("ERR_INVALID_PERMISSIONS", "Temp file stat validation failed");
        }
        if (!checked_write_all(fs, tmp_fd.get(), body) || !checked_fsync(fs, tmp_fd.get())) {
            (void)fs.unlinkat_fn(root_fd.get(), tmp_name, 0);
            return fail("ERR_DURABILITY_FAILED", "Failed writing/fsyncing initialization file");
        }
        const int close_fd = tmp_fd.release();
        if (fs.close_fn(close_fd) != 0) {
            (void)fs.unlinkat_fn(root_fd.get(), tmp_name, 0);
            return fail("ERR_DURABILITY_FAILED", "Checked close failed during initialization");
        }
        if (fs.renameat2_fn(root_fd.get(), tmp_name, root_fd.get(), final_name, RENAME_NOREPLACE) != 0) {
            (void)fs.unlinkat_fn(root_fd.get(), tmp_name, 0);
            return fail("ERR_DURABILITY_FAILED", "Atomic publication failed during initialization");
        }
        return StateResult{true, "", ""};
    };

    InitializedRecord init_rec;
    init_rec.profile = config.profile;
    init_rec.initialized_at = *ts_opt;
    auto r1 = write_init_file(".tmp.init", "initialized.json", serialize_initialized_record(init_rec));
    if (!r1.ok) return r1;

    SessionRecord sess_rec;
    sess_rec.state = SessionMarkerState::Clean;
    auto r2 = write_init_file(".tmp.session", "session.json", serialize_session_record(sess_rec));
    if (!r2.ok) return r2;

    if (!checked_fsync(fs, root_fd.get())) {
        return fail("ERR_DURABILITY_FAILED", "Failed fsyncing state_root after initialization");
    }
    return StateResult{true, "", ""};
}

StateResult verify_state_root_clean_readonly(
    const StateConfig& config,
    const FsOps& fs) {
    if (config.state_root.empty()) {
        return StateResult{false, "ERR_INVALID_CONFIG", "state_root must not be empty"};
    }
    const uid_t expected_uid = config.effective_uid();

    RootPinOptions root_pin_opts;
    root_pin_opts.ancestor_policy = config.ancestor_policy;
    root_pin_opts.expected_root_uid = expected_uid;
    root_pin_opts.reject_group_or_world_write_on_root = true;
    root_pin_opts.required_root_mode = std::nullopt;
    PinnedDir pinned_root;
    const FsResult root_res = pin_trusted_root_dir(config.state_root, root_pin_opts, pinned_root);
    if (!root_res.ok) {
        std::string code = root_res.error_code;
        if (code.empty() || code == "ERR_FILESYSTEM_OP_FAILED") {
            code = (root_res.err_no == ENOENT) ? "ERR_MISSING_STATE" : "ERR_STATE_UNREADABLE";
        }
        return StateResult{false, code, root_res.error_message};
    }

    const int root_fd = pinned_root.fd.get();
    struct stat root_st{};
    if (fs.fstat_fn(root_fd, &root_st) != 0) {
        return StateResult{false, "ERR_STATE_UNREADABLE", "fstat failed on state_root"};
    }
    std::string stat_err;
    if (!validate_dir_stat(root_st, expected_uid, std::nullopt, stat_err)) {
        return StateResult{false, "ERR_INVALID_PERMISSIONS", stat_err};
    }
    uint64_t root_mnt_id = 0;
    const bool has_root_mnt_id = query_fd_mnt_id(root_fd, root_mnt_id);

    // 1. Bounded scan of state_root entries; reject unexpected files/temp files.
    const int scan_raw = fs.openat_fn(root_fd, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
    if (scan_raw < 0) {
        return StateResult{false, "ERR_STATE_UNREADABLE", "Failed opening state_root for read-only scan"};
    }
    DIR* dirp = fs.fdopendir_fn(scan_raw);
    if (!dirp) {
        (void)fs.close_fn(scan_raw);
        return StateResult{false, "ERR_STATE_UNREADABLE", "fdopendir failed on state_root"};
    }
    size_t seen = 0;
    errno = 0;
    while (struct dirent* ent = fs.readdir_fn(dirp)) {
        if (++seen > kMaxStateDirEntries) {
            (void)fs.closedir_fn(dirp);
            return StateResult{false, "ERR_UNEXPECTED_STATE_ARTIFACT", "State directory exceeds bounded entry limit"};
        }
        const std::string_view name(ent->d_name);
        if (!is_allowed_root_entry(name)) {
            (void)fs.closedir_fn(dirp);
            return StateResult{false, "ERR_UNEXPECTED_STATE_ARTIFACT", "Unexpected artifact in state_root"};
        }
    }
    if (errno != 0) {
        (void)fs.closedir_fn(dirp);
        return StateResult{false, "ERR_STATE_UNREADABLE", "readdir failed on state_root"};
    }
    (void)fs.closedir_fn(dirp);

    // 2. Helper for read-only regular file verification & reading
    auto read_ro = [&](const char* filename, std::string& out_content, std::string& ec, std::string& em) -> bool {
        struct stat l_st{};
        if (fs.fstatat_fn(root_fd, filename, &l_st, AT_SYMLINK_NOFOLLOW) != 0) {
            ec = (errno == ENOENT) ? "ERR_MISSING_STATE" : "ERR_STATE_UNREADABLE";
            em = std::string("Missing or unreadable state file: ") + filename;
            return false;
        }
        if (S_ISLNK(l_st.st_mode)) {
            ec = "ERR_SYMLINK_DETECTED";
            em = std::string("Symlink forbidden for state file: ") + filename;
            return false;
        }
        int raw_fd = -1;
        while (true) {
            raw_fd = fs.openat_fn(root_fd, filename, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0);
            if (raw_fd >= 0 || errno != EINTR) break;
        }
        if (raw_fd < 0) {
            ec = (errno == ELOOP) ? "ERR_SYMLINK_DETECTED" : "ERR_STATE_UNREADABLE";
            em = std::string("Unable to open state file: ") + filename;
            return false;
        }
        UniqueFd fd(raw_fd);
        struct stat st{};
        if (fs.fstat_fn(fd.get(), &st) != 0 ||
            !validate_file_stat(st, expected_uid, true, true, root_st.st_dev, stat_err) ||
            st.st_dev != l_st.st_dev || st.st_ino != l_st.st_ino) {
            ec = "ERR_INVALID_PERMISSIONS";
            em = stat_err.empty() ? "State file validation failed" : stat_err;
            return false;
        }
        if (has_root_mnt_id) {
            uint64_t mnt = 0;
            if (query_fd_mnt_id(fd.get(), mnt) && mnt != root_mnt_id) {
                ec = "ERR_MOUNT_CROSSING";
                em = "State file crossed mount boundary";
                return false;
            }
        }
        out_content.clear();
        std::array<char, 4096> buf{};
        while (true) {
            const ssize_t n = fs.read_fn(fd.get(), buf.data(), buf.size());
            if (n < 0) {
                if (errno == EINTR) continue;
                ec = "ERR_STATE_UNREADABLE";
                em = std::string("Read failed on ") + filename;
                return false;
            }
            if (n == 0) break;
            if (out_content.size() + static_cast<size_t>(n) > kMaxStateFileBytes) {
                ec = "ERR_OVERSIZED_STATE";
                em = "State file exceeded 64 KiB read cap";
                return false;
            }
            out_content.append(buf.data(), static_cast<size_t>(n));
        }
        return true;
    };

    // 3. Reject cleanup-failure.json (present or unreadable)
    struct stat cf_st{};
    if (fs.fstatat_fn(root_fd, "cleanup-failure.json", &cf_st, AT_SYMLINK_NOFOLLOW) == 0) {
        return StateResult{false, "ERR_CLEANUP_FAILED", "Persistent cleanup-failure.json exists in state_root"};
    } else if (errno != ENOENT) {
        return StateResult{false, "ERR_CLEANUP_FAILED", "Failed inspecting cleanup-failure.json"};
    }

    // 4. Validate broker.lock if present (must not be held or unsafe; never create it)
    struct stat lk_lstat{};
    if (fs.fstatat_fn(root_fd, "broker.lock", &lk_lstat, AT_SYMLINK_NOFOLLOW) == 0) {
        if (S_ISLNK(lk_lstat.st_mode)) {
            return StateResult{false, "ERR_SYMLINK_DETECTED", "broker.lock cannot be a symlink"};
        }
        int lk_raw = fs.openat_fn(root_fd, "broker.lock", O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0);
        if (lk_raw < 0) {
            return StateResult{false, "ERR_STATE_LOCK_FAILED", "Failed opening broker.lock for read-only inspection"};
        }
        UniqueFd lk_fd(lk_raw);
        struct stat lk_st{};
        if (fs.fstat_fn(lk_fd.get(), &lk_st) != 0 ||
            !validate_file_stat(lk_st, expected_uid, false, true, root_st.st_dev, stat_err) ||
            lk_st.st_dev != lk_lstat.st_dev || lk_st.st_ino != lk_lstat.st_ino) {
            return StateResult{false, "ERR_INVALID_PERMISSIONS", "broker.lock failed file validation"};
        }
        if (fs.flock_fn(lk_fd.get(), LOCK_EX | LOCK_NB) != 0) {
            if (errno == EWOULDBLOCK || errno == EAGAIN) {
                return StateResult{false, "ERR_STATE_LOCK_HELD", "broker.lock is currently held by a running broker"};
            }
            return StateResult{false, "ERR_STATE_LOCK_FAILED", "Failed testing broker.lock"};
        }
        (void)fs.flock_fn(lk_fd.get(), LOCK_UN);
    } else if (errno != ENOENT) {
        return StateResult{false, "ERR_STATE_UNREADABLE", "Failed inspecting broker.lock"};
    }

    // 5. Validate initialized.json
    std::string init_content, ec, em;
    if (!read_ro("initialized.json", init_content, ec, em)) {
        return StateResult{false, ec, em};
    }
    InitializedRecord init_rec;
    std::string parse_err;
    if (!parse_initialized_record(init_content, init_rec, parse_err)) {
        return StateResult{false, "ERR_INVALID_STATE", "Invalid initialized.json: " + parse_err};
    }
    if (init_rec.profile != config.profile) {
        return StateResult{false, "ERR_PROFILE_MISMATCH", "initialized.json profile mismatch"};
    }

    // 6. Validate active/ directory is present, safe, and empty
    struct stat active_lstat{};
    if (fs.fstatat_fn(root_fd, "active", &active_lstat, AT_SYMLINK_NOFOLLOW) != 0) {
        return StateResult{false, "ERR_MISSING_STATE", "Missing active/ directory"};
    }
    if (S_ISLNK(active_lstat.st_mode)) {
        return StateResult{false, "ERR_SYMLINK_DETECTED", "active/ directory cannot be a symlink"};
    }
    int active_raw = fs.openat_fn(root_fd, "active", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
    if (active_raw < 0) {
        return StateResult{false, (errno == ELOOP) ? "ERR_SYMLINK_DETECTED" : "ERR_MISSING_STATE", "Invalid active/ directory"};
    }
    UniqueFd active_fd(active_raw);
    struct stat active_st{};
    if (fs.fstat_fn(active_fd.get(), &active_st) != 0 ||
        !validate_dir_stat(active_st, expected_uid, root_st.st_dev, stat_err) ||
        active_st.st_dev != active_lstat.st_dev || active_st.st_ino != active_lstat.st_ino) {
        return StateResult{false, "ERR_INVALID_PERMISSIONS", "active/ directory validation failed"};
    }
    if (has_root_mnt_id) {
        uint64_t active_mnt = 0;
        if (query_fd_mnt_id(active_fd.get(), active_mnt) && active_mnt != root_mnt_id) {
            return StateResult{false, "ERR_MOUNT_CROSSING", "active/ directory crossed mount boundary"};
        }
    }
    DIR* act_dirp = fs.fdopendir_fn(active_fd.get());
    if (!act_dirp) {
        return StateResult{false, "ERR_STATE_UNREADABLE", "fdopendir failed on active/"};
    }
    active_fd.release();
    errno = 0;
    while (struct dirent* ent = fs.readdir_fn(act_dirp)) {
        const std::string_view name(ent->d_name);
        if (name != "." && name != "..") {
            (void)fs.closedir_fn(act_dirp);
            return StateResult{false, "ERR_DIRTY_ACTIVE_STATE", "Active job markers remain in active/"};
        }
    }
    if (errno != 0) {
        (void)fs.closedir_fn(act_dirp);
        return StateResult{false, "ERR_STATE_UNREADABLE", "readdir failed on active/"};
    }
    (void)fs.closedir_fn(act_dirp);

    // 7. Validate session.json is strictly CLEAN
    std::string sess_content;
    if (!read_ro("session.json", sess_content, ec, em)) {
        return StateResult{false, ec, em};
    }
    SessionRecord sess_rec;
    if (!parse_session_record(sess_content, sess_rec, parse_err)) {
        return StateResult{false, "ERR_INVALID_STATE", "Invalid session.json: " + parse_err};
    }
    if (sess_rec.state != SessionMarkerState::Clean) {
        return StateResult{false, "ERR_DIRTY_SESSION", "session.json is OPEN (unclean shutdown)"};
    }

    return StateResult{true, "", ""};
}

BrokerStateStore::BrokerStateStore(StateConfig config, FsOps fs)
    : config_(std::move(config)), fs_(std::move(fs)) {}

StateResult BrokerStateStore::fail_and_latch(
    bool latch_durability,
    bool latch_cleanup,
    const std::string& code,
    const std::string& message) {
    if (latch_durability) {
        durability_failed_ = true;
    }
    if (latch_cleanup) {
        cleanup_failure_latched_ = true;
    }
    if (latched_error_code_.empty()) {
        latched_error_code_ = code;
        latched_error_message_ = message;
    }
    return StateResult{false, code, message};
}

StateResult BrokerStateStore::atomic_write_file_at(
    int dir_fd,
    const std::string& final_name,
    const std::string& content,
    bool no_replace) {
    if (dir_fd < 0) {
        return fail_and_latch(true, false, "ERR_DURABILITY_FAILED", "Invalid target directory descriptor");
    }
    const uid_t expected_uid = config_.effective_uid();
    ++tmp_counter_;
    const std::string tmp_name =
        ".tmp." + std::to_string(static_cast<long long>(::getpid())) + "." + std::to_string(tmp_counter_);

    int raw_tmp = -1;
    while (true) {
        raw_tmp = fs_.openat_fn(
            dir_fd,
            tmp_name.c_str(),
            O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
            0600);
        if (raw_tmp >= 0 || errno != EINTR) {
            break;
        }
    }
    if (raw_tmp < 0) {
        return fail_and_latch(true, false, "ERR_DURABILITY_FAILED", "Failed creating exclusive temporary state file");
    }
    UniqueFd tmp_fd(raw_tmp);

    struct stat tst{};
    std::string stat_err;
    if (fs_.fstat_fn(tmp_fd.get(), &tst) != 0 ||
        !validate_file_stat(tst, expected_uid, false, true, root_dev_, stat_err)) {
        (void)fs_.unlinkat_fn(dir_fd, tmp_name.c_str(), 0);
        return fail_and_latch(true, false, "ERR_INVALID_PERMISSIONS", "Temporary state file failed stat validation");
    }
    if (has_root_mnt_id_) {
        uint64_t tmp_mnt = 0;
        if (query_fd_mnt_id(tmp_fd.get(), tmp_mnt) && tmp_mnt != root_mnt_id_) {
            (void)fs_.unlinkat_fn(dir_fd, tmp_name.c_str(), 0);
            return fail_and_latch(true, false, "ERR_MOUNT_CROSSING", "Temporary state file crossed mount boundary");
        }
    }

    if (!checked_write_all(fs_, tmp_fd.get(), content)) {
        (void)fs_.unlinkat_fn(dir_fd, tmp_name.c_str(), 0);
        return fail_and_latch(true, false, "ERR_DURABILITY_FAILED", "Failed writing complete state file");
    }

    if (!checked_fsync(fs_, tmp_fd.get())) {
        (void)fs_.unlinkat_fn(dir_fd, tmp_name.c_str(), 0);
        return fail_and_latch(true, false, "ERR_DURABILITY_FAILED", "File fsync failed during state write");
    }

    const int close_fd = tmp_fd.release();
    if (fs_.close_fn(close_fd) != 0) {
        (void)fs_.unlinkat_fn(dir_fd, tmp_name.c_str(), 0);
        return fail_and_latch(true, false, "ERR_DURABILITY_FAILED", "Checked close failed during state write");
    }

    const int rename_rc = no_replace
        ? fs_.renameat2_fn(dir_fd, tmp_name.c_str(), dir_fd, final_name.c_str(), RENAME_NOREPLACE)
        : fs_.renameat_fn(dir_fd, tmp_name.c_str(), dir_fd, final_name.c_str());

    if (rename_rc != 0) {
        const int saved_errno = errno;
        (void)fs_.unlinkat_fn(dir_fd, tmp_name.c_str(), 0);
        if (no_replace && saved_errno == EEXIST) {
            return fail_and_latch(
                true,
                false,
                "ERR_STATE_ALREADY_EXISTS",
                "Refusing to overwrite existing state marker");
        }
        return fail_and_latch(true, false, "ERR_DURABILITY_FAILED", "Atomic rename publication failed");
    }

    if (!checked_fsync(fs_, dir_fd)) {
        // Rename succeeded, but directory fsync failed -> durability is uncertain; fail closed!
        return fail_and_latch(
            true,
            false,
            "ERR_UNCERTAIN_DURABILITY",
            "Containing directory fsync failed after rename; durability uncertain");
    }

    return StateResult{true, "", ""};
}

StateResult BrokerStateStore::read_regular_file_at(
    int dir_fd,
    const char* filename,
    std::string& out_content,
    std::string& err_code,
    std::string& err_msg) const {
    out_content.clear();

    // Inspect target without following symlinks or opening FIFOs/devices that could block or trigger side effects.
    struct stat l_st{};
    if (fs_.fstatat_fn(dir_fd, filename, &l_st, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno == ENOENT) {
            err_code = "ERR_MISSING_STATE";
            err_msg = std::string("Missing required state file: ") + filename;
        } else {
            err_code = "ERR_STATE_UNREADABLE";
            err_msg = std::string("Failed inspecting state file: ") + filename;
        }
        return StateResult{false, err_code, err_msg};
    }
    if (S_ISLNK(l_st.st_mode)) {
        err_code = "ERR_SYMLINK_DETECTED";
        err_msg = "Refusing symlink state file";
        return StateResult{false, err_code, err_msg};
    }
    if (!S_ISREG(l_st.st_mode)) {
        err_code = "ERR_INVALID_PERMISSIONS";
        err_msg = "Refusing non-regular state file (FIFO/device/socket/dir)";
        return StateResult{false, err_code, err_msg};
    }

    int raw_fd = -1;
    while (true) {
        raw_fd = fs_.openat_fn(dir_fd, filename, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0);
        if (raw_fd >= 0 || errno != EINTR) {
            break;
        }
    }
    if (raw_fd < 0) {
        if (errno == ELOOP) {
            err_code = "ERR_SYMLINK_DETECTED";
            err_msg = "Refusing symlink state file";
        } else if (errno == ENOENT) {
            err_code = "ERR_MISSING_STATE";
            err_msg = std::string("Missing required state file: ") + filename;
        } else {
            err_code = "ERR_STATE_UNREADABLE";
            err_msg = std::string("Unable to open state file: ") + filename;
        }
        return StateResult{false, err_code, err_msg};
    }
    UniqueFd fd(raw_fd);

    struct stat st{};
    if (fs_.fstat_fn(fd.get(), &st) != 0) {
        err_code = "ERR_STATE_UNREADABLE";
        err_msg = std::string("fstat failed on ") + filename;
        return StateResult{false, err_code, err_msg};
    }
    std::string stat_err;
    if (!validate_file_stat(st, config_.effective_uid(), true, true, root_dev_, stat_err)) {
        err_code = "ERR_INVALID_PERMISSIONS";
        err_msg = stat_err;
        return StateResult{false, err_code, err_msg};
    }
    if (st.st_dev != l_st.st_dev || st.st_ino != l_st.st_ino) {
        err_code = "ERR_INVALID_PERMISSIONS";
        err_msg = "State file identity changed between fstatat and fstat";
        return StateResult{false, err_code, err_msg};
    }
    if (has_root_mnt_id_) {
        uint64_t file_mnt = 0;
        if (query_fd_mnt_id(fd.get(), file_mnt) && file_mnt != root_mnt_id_) {
            err_code = "ERR_MOUNT_CROSSING";
            err_msg = "State file crossed a mount boundary";
            return StateResult{false, err_code, err_msg};
        }
    }

    out_content.reserve(static_cast<size_t>(st.st_size));
    std::array<char, 4096> buf{};
    while (true) {
        const ssize_t n = fs_.read_fn(fd.get(), buf.data(), buf.size());
        if (n < 0) {
            if (errno == EINTR) continue;
            err_code = "ERR_STATE_UNREADABLE";
            err_msg = std::string("Read failed on ") + filename;
            return StateResult{false, err_code, err_msg};
        }
        if (n == 0) {
            break;
        }
        if (out_content.size() + static_cast<size_t>(n) > kMaxStateFileBytes) {
            err_code = "ERR_OVERSIZED_STATE";
            err_msg = "State file exceeded 64 KiB read cap";
            return StateResult{false, err_code, err_msg};
        }
        out_content.append(buf.data(), static_cast<size_t>(n));
    }

    return StateResult{true, "", ""};
}

StateResult BrokerStateStore::scan_directory_entries(
    int dir_fd,
    std::vector<std::string>& out_names,
    std::string& err_msg) const {
    out_names.clear();
    const int scan_raw = fs_.openat_fn(dir_fd, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
    if (scan_raw < 0) {
        err_msg = "Failed opening directory descriptor for scan";
        return StateResult{false, "ERR_STATE_UNREADABLE", err_msg};
    }
    DIR* dirp = fs_.fdopendir_fn(scan_raw);
    if (!dirp) {
        (void)fs_.close_fn(scan_raw);
        err_msg = "fdopendir failed during state scan";
        return StateResult{false, "ERR_STATE_UNREADABLE", err_msg};
    }
    errno = 0;
    size_t seen = 0;
    while (struct dirent* ent = fs_.readdir_fn(dirp)) {
        if (++seen > kMaxStateDirEntries) {
            (void)fs_.closedir_fn(dirp);
            out_names.clear();
            err_msg = "State directory exceeds bounded entry limit";
            return StateResult{false, "ERR_UNEXPECTED_STATE_ARTIFACT", err_msg};
        }
        out_names.emplace_back(ent->d_name);
    }
    const int saved_errno = errno;
    (void)fs_.closedir_fn(dirp);
    if (saved_errno != 0) {
        err_msg = "readdir failed during state scan";
        return StateResult{false, "ERR_STATE_UNREADABLE", err_msg};
    }
    return StateResult{true, "", ""};
}

bool BrokerStateStore::verify_active_lock_held(std::string& err_code, std::string& err_msg) const {
    if (!lock_fd_.valid() || !root_dir_fd_.valid() || lock_ino_ == 0) {
        err_code = "ERR_STATE_LOCK_FAILED";
        err_msg = "Exclusive broker.lock ownership is not held by this store instance";
        return false;
    }
    struct stat fd_st{};
    if (fs_.fstat_fn(lock_fd_.get(), &fd_st) != 0) {
        err_code = "ERR_STATE_LOCK_FAILED";
        err_msg = "Failed fstat on held broker.lock descriptor";
        return false;
    }
    if (fd_st.st_dev != lock_dev_ || fd_st.st_ino != lock_ino_) {
        err_code = "ERR_STATE_LOCK_FAILED";
        err_msg = "Held broker.lock descriptor identity mismatch";
        return false;
    }
    struct stat path_st{};
    if (fs_.fstatat_fn(root_dir_fd_.get(), "broker.lock", &path_st, AT_SYMLINK_NOFOLLOW) != 0 ||
        S_ISLNK(path_st.st_mode) ||
        !S_ISREG(path_st.st_mode) ||
        path_st.st_dev != lock_dev_ ||
        path_st.st_ino != lock_ino_) {
        err_code = "ERR_STATE_LOCK_FAILED";
        err_msg = "state_root/broker.lock is missing, symlinked, or replaced beneath active lock";
        return false;
    }
    if (has_root_mnt_id_) {
        uint64_t lock_mnt = 0;
        if (query_fd_mnt_id(lock_fd_.get(), lock_mnt) && lock_mnt != root_mnt_id_) {
            err_code = "ERR_MOUNT_CROSSING";
            err_msg = "broker.lock crossed a mount boundary";
            return false;
        }
    }
    return true;
}

StateResult BrokerStateStore::startup(const CleanResourceVerifyFn& verify_clean_resources) {
    session_open_ = false;
    root_dir_fd_.reset();
    active_dir_fd_.reset();
    lock_fd_.reset();
    root_dev_ = 0;
    lock_dev_ = 0;
    lock_ino_ = 0;
    root_mnt_id_ = 0;
    has_root_mnt_id_ = false;

    auto release_unopen_handles = [&]() {
        active_dir_fd_.reset();
        lock_fd_.reset();
        root_dir_fd_.reset();
        root_dev_ = 0;
        lock_dev_ = 0;
        lock_ino_ = 0;
        root_mnt_id_ = 0;
        has_root_mnt_id_ = false;
    };

    if (!verify_clean_resources) {
        return fail_and_latch(
            true,
            false,
            "ERR_RESOURCE_VERIFICATION_FAILED",
            "Mandatory startup clean-resource verification callback is missing");
    }

    if (config_.state_root.empty() || config_.state_root.find('\0') != std::string::npos) {
        return fail_and_latch(true, false, "ERR_INVALID_ARGUMENT", "Invalid state_root path");
    }
    if (!is_allowed_profile(config_.profile)) {
        return fail_and_latch(true, false, "ERR_INVALID_ARGUMENT", "Unsupported resource profile");
    }

    const uid_t expected_uid = config_.effective_uid();
    RootPinOptions root_pin_opts;
    root_pin_opts.ancestor_policy = config_.ancestor_policy;
    root_pin_opts.expected_root_uid = expected_uid;
    root_pin_opts.reject_group_or_world_write_on_root = true;
    root_pin_opts.required_root_mode = std::nullopt;
    PinnedDir pinned_root;
    const FsResult pin_res = pin_trusted_root_dir(config_.state_root, root_pin_opts, pinned_root);
    if (!pin_res.ok) {
        std::string code = pin_res.error_code;
        if (code.empty() || code == "ERR_FILESYSTEM_OP_FAILED") {
            code = (pin_res.err_no == ENOENT) ? "ERR_MISSING_STATE" : "ERR_STATE_UNREADABLE";
        } else if (pin_res.err_no == ENOENT) {
            code = "ERR_MISSING_STATE";
        }
        return fail_and_latch(true, false, code, pin_res.error_message);
    }

    root_dir_fd_ = std::move(pinned_root.fd);
    root_dev_ = pinned_root.dev;
    root_mnt_id_ = pinned_root.mnt_id;
    has_root_mnt_id_ = pinned_root.has_mnt_id;

    std::string stat_err;
    struct stat root_fstat{};
    if (fs_.fstat_fn(root_dir_fd_.get(), &root_fstat) != 0 ||
        !validate_dir_stat(root_fstat, expected_uid, std::nullopt, stat_err) ||
        root_fstat.st_dev != pinned_root.dev ||
        root_fstat.st_ino != pinned_root.ino) {
        release_unopen_handles();
        return fail_and_latch(true, false, "ERR_INVALID_PERMISSIONS",
            stat_err.empty() ? "state_root verification failed" : stat_err);
    }

    // 1. Acquire exclusive nonblocking lock on broker.lock and retain fd for session lifetime.
    // Check pre-existing broker.lock (if present) before O_CREAT open to reject FIFOs/devices/symlinks/hardlinks.
    struct stat lock_pre{};
    bool lock_existed = false;
    if (fs_.fstatat_fn(root_dir_fd_.get(), "broker.lock", &lock_pre, AT_SYMLINK_NOFOLLOW) == 0) {
        lock_existed = true;
        if (S_ISLNK(lock_pre.st_mode)) {
            release_unopen_handles();
            return fail_and_latch(true, false, "ERR_SYMLINK_DETECTED", "broker.lock cannot be a symlink");
        }
        if (!validate_file_stat(lock_pre, expected_uid, false, true, root_dev_, stat_err)) {
            release_unopen_handles();
            return fail_and_latch(true, false, "ERR_INVALID_PERMISSIONS", "broker.lock pre-open check failed: " + stat_err);
        }
    } else if (errno != ENOENT) {
        release_unopen_handles();
        return fail_and_latch(true, false, "ERR_STATE_LOCK_FAILED", "Failed inspecting broker.lock");
    }

    int raw_lock = -1;
    while (true) {
        raw_lock = fs_.openat_fn(
            root_dir_fd_.get(),
            "broker.lock",
            O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK,
            0600);
        if (raw_lock >= 0 || errno != EINTR) {
            break;
        }
    }
    if (raw_lock < 0) {
        const std::string code = (errno == ELOOP) ? "ERR_SYMLINK_DETECTED" : "ERR_STATE_LOCK_FAILED";
        release_unopen_handles();
        return fail_and_latch(true, false, code, "Failed opening broker.lock");
    }
    lock_fd_.reset(raw_lock);

    struct stat lock_st{};
    if (fs_.fstat_fn(lock_fd_.get(), &lock_st) != 0 ||
        !validate_file_stat(lock_st, expected_uid, false, true, root_dev_, stat_err) ||
        (lock_existed && (lock_st.st_dev != lock_pre.st_dev || lock_st.st_ino != lock_pre.st_ino))) {
        release_unopen_handles();
        return fail_and_latch(true, false, "ERR_INVALID_PERMISSIONS", "broker.lock failed file validation");
    }
    if (has_root_mnt_id_) {
        uint64_t lock_mnt = 0;
        if (query_fd_mnt_id(lock_fd_.get(), lock_mnt) && lock_mnt != root_mnt_id_) {
            release_unopen_handles();
            return fail_and_latch(true, false, "ERR_MOUNT_CROSSING", "broker.lock crossed mount boundary");
        }
    }
    while (fs_.flock_fn(lock_fd_.get(), LOCK_EX | LOCK_NB) != 0) {
        if (errno == EINTR) continue;
        const int saved_errno = errno;
        release_unopen_handles();
        if (saved_errno == EWOULDBLOCK || saved_errno == EAGAIN) {
            return fail_and_latch(true, false, "ERR_STATE_LOCK_HELD", "Exclusive broker.lock is held by another process");
        }
        return fail_and_latch(true, false, "ERR_STATE_LOCK_FAILED", "Failed acquiring exclusive broker.lock");
    }
    lock_dev_ = lock_st.st_dev;
    lock_ino_ = lock_st.st_ino;

    // 2. Scan state_root (bounded) and explicitly inspect cleanup-failure.json.
    std::vector<std::string> root_entries;
    std::string scan_err;
    const StateResult scan_res = scan_directory_entries(root_dir_fd_.get(), root_entries, scan_err);
    if (!scan_res.ok) {
        return fail_and_latch(true, false, scan_res.error_code, scan_err);
    }

    for (const auto& name : root_entries) {
        if (!is_allowed_root_entry(name)) {
            return fail_and_latch(
                true,
                true,
                "ERR_UNEXPECTED_STATE_ARTIFACT",
                "Unexpected artifact or leftover temp file in state_root");
        }
    }

    const FileInspectionResult cf_check = inspect_cleanup_failure();
    if (cf_check.presence == FilePresence::InspectionFailed) {
        return fail_and_latch(true, true, "ERR_CLEANUP_FAILED", cf_check.detail);
    }
    if (cf_check.presence == FilePresence::Present) {
        std::string cf_content;
        std::string ec;
        std::string em;
        if (!read_regular_file_at(root_dir_fd_.get(), "cleanup-failure.json", cf_content, ec, em).ok) {
            return fail_and_latch(true, true, "ERR_CLEANUP_FAILED", "Existing cleanup-failure.json unreadable or invalid: " + em);
        }
        CleanupFailureRecord cf_rec;
        std::string parse_err;
        if (!parse_cleanup_failure_record(cf_content, cf_rec, parse_err)) {
            return fail_and_latch(true, true, "ERR_CLEANUP_FAILED", "Existing cleanup-failure.json malformed: " + parse_err);
        }
        return fail_and_latch(
            false,
            true,
            "ERR_CLEANUP_FAILED",
            "Persistent cleanup-failure evidence present: " + cf_rec.reason);
    }

    // 3. Validate initialized.json
    std::string init_content;
    std::string ec;
    std::string em;
    if (!read_regular_file_at(root_dir_fd_.get(), "initialized.json", init_content, ec, em).ok) {
        return fail_and_latch(true, false, ec, em);
    }
    InitializedRecord init_rec;
    std::string parse_err;
    if (!parse_initialized_record(init_content, init_rec, parse_err)) {
        return fail_and_latch(true, false, "ERR_INVALID_STATE", "Invalid initialized.json: " + parse_err);
    }
    if (init_rec.profile != config_.profile) {
        return fail_and_latch(true, false, "ERR_PROFILE_MISMATCH", "initialized.json profile does not match configured profile");
    }

    // 4. Open and verify active/ directory is clean and empty.
    struct stat active_lstat{};
    if (fs_.fstatat_fn(root_dir_fd_.get(), "active", &active_lstat, AT_SYMLINK_NOFOLLOW) != 0) {
        return fail_and_latch(true, false, "ERR_MISSING_STATE", "Missing active/ directory");
    }
    if (S_ISLNK(active_lstat.st_mode)) {
        return fail_and_latch(true, false, "ERR_SYMLINK_DETECTED", "active/ directory cannot be a symlink");
    }
    int raw_active = fs_.openat_fn(root_dir_fd_.get(), "active", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0);
    if (raw_active < 0) {
        const std::string code = (errno == ELOOP) ? "ERR_SYMLINK_DETECTED" : "ERR_MISSING_STATE";
        return fail_and_latch(true, false, code, "Missing or invalid active/ directory");
    }
    active_dir_fd_.reset(raw_active);

    struct stat active_st{};
    if (fs_.fstat_fn(active_dir_fd_.get(), &active_st) != 0 ||
        !validate_dir_stat(active_st, expected_uid, root_dev_, stat_err) ||
        active_st.st_dev != active_lstat.st_dev ||
        active_st.st_ino != active_lstat.st_ino) {
        return fail_and_latch(true, false, "ERR_INVALID_PERMISSIONS", "active/ directory validation failed");
    }
    if (has_root_mnt_id_) {
        uint64_t active_mnt = 0;
        if (query_fd_mnt_id(active_dir_fd_.get(), active_mnt) && active_mnt != root_mnt_id_) {
            return fail_and_latch(true, false, "ERR_MOUNT_CROSSING", "active/ directory crossed mount boundary");
        }
    }

    std::string active_err;
    if (!active_directory_is_empty(active_err)) {
        return fail_and_latch(true, true, "ERR_DIRTY_ACTIVE_STATE", active_err);
    }

    // 5. Validate previous session is CLEAN.
    std::string sess_content;
    if (!read_regular_file_at(root_dir_fd_.get(), "session.json", sess_content, ec, em).ok) {
        return fail_and_latch(true, false, ec, em);
    }
    SessionRecord prev_sess;
    if (!parse_session_record(sess_content, prev_sess, parse_err)) {
        return fail_and_latch(true, false, "ERR_INVALID_STATE", "Invalid session.json: " + parse_err);
    }
    if (prev_sess.state != SessionMarkerState::Clean) {
        return fail_and_latch(
            true,
            true,
            "ERR_DIRTY_SESSION",
            "Previous broker session is OPEN (unclean shutdown); operator recovery required");
    }

    // 6. Run mandatory clean-resource verification before opening session.
    std::string res_err;
    if (!verify_clean_resources(res_err)) {
        return fail_and_latch(
            true,
            true,
            "ERR_RESOURCE_VERIFICATION_FAILED",
            res_err.empty() ? "Clean-resource verification failed on startup" : res_err);
    }

    // 7. Generate broker instance identity, boot ID, and durably publish OPEN session.
    const auto inst_opt = generate_broker_instance_id(config_.random_bytes);
    if (!inst_opt.has_value()) {
        return fail_and_latch(true, false, "ERR_RANDOMNESS_FAILURE", "Failed generating broker_instance_id");
    }
    const auto boot_opt = config_.boot_id_fn ? config_.boot_id_fn() : system_boot_id();
    if (!boot_opt.has_value() || !is_valid_instance_or_boot_id(*boot_opt)) {
        return fail_and_latch(true, false, "ERR_STATE_UNREADABLE", "Failed reading valid boot_id");
    }
    const auto ts_opt = config_.clock_utc ? config_.clock_utc() : system_utc_timestamp();
    if (!ts_opt.has_value() || !is_valid_utc_timestamp(*ts_opt)) {
        return fail_and_latch(true, false, "ERR_INVALID_STATE", "Failed generating UTC startup timestamp");
    }

    broker_instance_id_ = *inst_opt;
    boot_id_ = *boot_opt;
    started_at_ = *ts_opt;

    SessionRecord open_sess;
    open_sess.state = SessionMarkerState::Open;
    open_sess.broker_instance_id = broker_instance_id_;
    open_sess.boot_id = boot_id_;
    open_sess.started_at = started_at_;
    open_sess.closed_at = std::nullopt;

    const StateResult pub_res = atomic_write_file_at(
        root_dir_fd_.get(),
        "session.json",
        serialize_session_record(open_sess),
        false);
    if (!pub_res.ok) {
        return pub_res;
    }

    session_open_ = true;
    return StateResult{true, "", ""};
}

StateResult BrokerStateStore::publish_active_job_marker(const std::string& job_id) {
    if (!is_ready_for_admission()) {
        return StateResult{
            false,
            latched_error_code_.empty() ? "ERR_STATE_NOT_OPEN" : latched_error_code_,
            latched_error_message_.empty() ? "Broker state store is not open for admission" : latched_error_message_};
    }
    std::string lock_ec;
    std::string lock_em;
    if (!verify_active_lock_held(lock_ec, lock_em)) {
        return fail_and_latch(true, true, lock_ec, lock_em);
    }
    if (!is_valid_broker_job_id(job_id)) {
        return StateResult{false, "ERR_INVALID_JOB_ID", "Invalid broker job_id for active marker"};
    }
    const auto ts_opt = config_.clock_utc ? config_.clock_utc() : system_utc_timestamp();
    if (!ts_opt.has_value() || !is_valid_utc_timestamp(*ts_opt)) {
        return fail_and_latch(true, false, "ERR_INVALID_STATE", "Failed generating admission timestamp");
    }

    ActiveJobMarker marker;
    marker.job_id = job_id;
    marker.broker_instance_id = broker_instance_id_;
    marker.admitted_at = *ts_opt;
    marker.admission_state = "JOB_ADMITTED";

    const std::string filename = job_id + ".json";
    return atomic_write_file_at(
        active_dir_fd_.get(),
        filename,
        serialize_active_job_marker(marker),
        true);  // no_replace: never overwrite an existing job marker
}

StateResult BrokerStateStore::remove_active_job_marker(const std::string& job_id) {
    std::string lock_ec;
    std::string lock_em;
    if (!verify_active_lock_held(lock_ec, lock_em)) {
        return fail_and_latch(true, true, lock_ec, lock_em);
    }
    if (!session_open_ || !active_dir_fd_.valid()) {
        return fail_and_latch(true, true, "ERR_CLEANUP_FAILED", "active/ directory descriptor invalid or session not open");
    }
    if (!is_valid_broker_job_id(job_id)) {
        return fail_and_latch(true, true, "ERR_INVALID_JOB_ID", "Invalid job_id for marker removal");
    }
    if (has_latched_failure()) {
        return fail_and_latch(true, true, "ERR_CLEANUP_FAILED",
                              "Cannot remove active job marker while failure is latched");
    }
    const FileInspectionResult cf_insp = inspect_cleanup_failure();
    if (cf_insp.presence != FilePresence::Absent) {
        return fail_and_latch(
            true,
            true,
            "ERR_CLEANUP_FAILED",
            cf_insp.presence == FilePresence::Present
                ? "Cannot remove active job marker while cleanup-failure.json exists"
                : ("Failed to inspect cleanup-failure.json before marker removal: " + cf_insp.detail));
    }
    std::string verify_err;
    if (!verify_active_job_marker(job_id, verify_err)) {
        return fail_and_latch(true, true, "ERR_CLEANUP_FAILED", verify_err);
    }
    const std::string filename = job_id + ".json";
    while (true) {
        if (fs_.unlinkat_fn(active_dir_fd_.get(), filename.c_str(), 0) == 0) {
            break;
        }
        if (errno == EINTR) continue;
        return fail_and_latch(true, true, "ERR_CLEANUP_FAILED", "Failed removing active job marker");
    }
    if (!checked_fsync(fs_, active_dir_fd_.get())) {
        return fail_and_latch(
            true,
            true,
            "ERR_UNCERTAIN_DURABILITY",
            "Failed fsyncing active/ directory after marker removal");
    }
    return StateResult{true, "", ""};
}

StateResult BrokerStateStore::record_cleanup_failure(
    const std::string& source,
    const std::string& code,
    const std::string& reason,
    const std::optional<std::string>& job_id) {
    cleanup_failure_latched_ = true;
    const std::string norm_source = is_allowed_failure_source(source) ? source : "execution";
    const std::string norm_code = is_allowed_error_code(code) ? code : "ERR_CLEANUP_FAILED";
    const std::string norm_reason = sanitize_reason(reason);
    if (latched_error_code_.empty()) {
        latched_error_code_ = norm_code;
        latched_error_message_ = norm_reason;
    }

    // Require exclusive broker.lock ownership before mutating persistent state on disk.
    // Note: intentionally does NOT require session_open_==true so a locked startup failure
    // can still persist failure evidence, while an unlocked/competing/shut-down instance cannot.
    std::string lock_ec;
    std::string lock_em;
    if (!verify_active_lock_held(lock_ec, lock_em)) {
        return fail_and_latch(true, true, lock_ec, lock_em);
    }

    // Never silently overwrite, delete, or ignore an unreadable original cleanup-failure.json.
    const FileInspectionResult existing = inspect_cleanup_failure();
    if (existing.presence == FilePresence::Present) {
        return StateResult{true, "", ""};
    }
    if (existing.presence == FilePresence::InspectionFailed) {
        return fail_and_latch(
            true,
            true,
            existing.is_symlink ? "ERR_SYMLINK_DETECTED" : "ERR_STATE_UNREADABLE",
            existing.detail);
    }

    const auto ts_opt = config_.clock_utc ? config_.clock_utc() : system_utc_timestamp();
    const std::string failed_at = (ts_opt.has_value() && is_valid_utc_timestamp(*ts_opt))
        ? *ts_opt
        : "1970-01-01T00:00:00.000Z";
    const std::string inst = is_valid_instance_or_boot_id(broker_instance_id_)
        ? broker_instance_id_
        : "brk-uninitialized";

    CleanupFailureRecord rec;
    rec.cleanup_failed = true;
    rec.source = norm_source;
    rec.code = norm_code;
    rec.reason = norm_reason;
    rec.broker_instance_id = inst;
    rec.job_id = (job_id.has_value() && is_valid_broker_job_id(*job_id)) ? job_id : std::nullopt;
    rec.failed_at = failed_at;

    return atomic_write_file_at(
        root_dir_fd_.get(),
        "cleanup-failure.json",
        serialize_cleanup_failure_record(rec),
        true);  // RENAME_NOREPLACE: preserve original failure
}

bool BrokerStateStore::active_directory_is_empty(std::string& reason) const {
    if (!active_dir_fd_.valid()) {
        reason = "active/ directory descriptor is not open";
        return false;
    }
    std::vector<std::string> entries;
    std::string scan_err;
    if (!scan_directory_entries(active_dir_fd_.get(), entries, scan_err).ok) {
        reason = scan_err;
        return false;
    }
    for (const auto& name : entries) {
        if (name != "." && name != "..") {
            reason = "Residual active-job marker or artifact in active/ directory";
            return false;
        }
    }
    return true;
}

bool BrokerStateStore::verify_active_job_marker(const std::string& job_id, std::string& err_msg) const {
    if (!session_open_ || !active_dir_fd_.valid()) {
        err_msg = "Broker state session is not open";
        return false;
    }
    if (!is_valid_broker_job_id(job_id)) {
        err_msg = "Invalid broker job_id";
        return false;
    }
    const std::string fname = job_id + ".json";
    std::string content;
    std::string ec;
    if (!read_regular_file_at(active_dir_fd_.get(), fname.c_str(), content, ec, err_msg).ok) {
        return false;
    }
    ActiveJobMarker marker;
    if (!parse_active_job_marker(content, marker, err_msg)) {
        return false;
    }
    if (marker.job_id != job_id) {
        err_msg = "Active job marker job_id mismatch";
        return false;
    }
    if (marker.broker_instance_id != broker_instance_id_) {
        err_msg = "Active job marker broker_instance_id does not match current session";
        return false;
    }
    if (marker.admission_state != "JOB_ADMITTED") {
        err_msg = "Active job marker admission_state invalid";
        return false;
    }
    return true;
}

bool BrokerStateStore::has_active_job_marker(const std::string& job_id) const {
    std::string ignored;
    return verify_active_job_marker(job_id, ignored);
}

FileInspectionResult BrokerStateStore::inspect_cleanup_failure() const {
    FileInspectionResult res;
    if (!root_dir_fd_.valid()) {
        res.presence = FilePresence::InspectionFailed;
        res.err_no = EBADF;
        res.detail = "State root directory descriptor is not open";
        return res;
    }
    struct stat st{};
    if (fs_.fstatat_fn(root_dir_fd_.get(), "cleanup-failure.json", &st, AT_SYMLINK_NOFOLLOW) != 0) {
        const int saved_errno = errno;
        res.err_no = saved_errno;
        if (saved_errno == ENOENT) {
            res.presence = FilePresence::Absent;
            res.detail = "Absent";
        } else {
            res.presence = FilePresence::InspectionFailed;
            res.detail = "Failed inspecting cleanup-failure.json (errno=" + std::to_string(saved_errno) + ")";
        }
        return res;
    }
    if (S_ISLNK(st.st_mode)) {
        res.presence = FilePresence::InspectionFailed;
        res.is_symlink = true;
        res.detail = "cleanup-failure.json is a symbolic link";
        return res;
    }
    std::string stat_err;
    if (!validate_file_stat(st, config_.effective_uid(), true, true, root_dev_, stat_err)) {
        res.presence = FilePresence::InspectionFailed;
        res.detail = stat_err;
        return res;
    }
    res.presence = FilePresence::Present;
    return res;
}

bool BrokerStateStore::cleanup_failure_exists() const {
    return inspect_cleanup_failure().presence == FilePresence::Present;
}

StateResult BrokerStateStore::publish_clean_shutdown() {
    std::string lock_ec;
    std::string lock_em;
    if (!verify_active_lock_held(lock_ec, lock_em)) {
        return fail_and_latch(true, true, lock_ec, lock_em);
    }
    if (!session_open_ || !root_dir_fd_.valid()) {
        return StateResult{false, "ERR_STATE_NOT_OPEN", "Cannot publish CLEAN session when store is not open"};
    }
    if (has_latched_failure()) {
        return StateResult{
            false,
            latched_error_code_.empty() ? "ERR_CLEANUP_FAILED" : latched_error_code_,
            "Refusing CLEAN session publication while durability or cleanup failure is latched"};
    }
    const FileInspectionResult cf_check = inspect_cleanup_failure();
    if (cf_check.presence == FilePresence::Present) {
        return fail_and_latch(
            false,
            true,
            "ERR_CLEANUP_FAILED",
            "Refusing CLEAN session publication while cleanup-failure.json exists");
    }
    if (cf_check.presence == FilePresence::InspectionFailed) {
        return fail_and_latch(
            true,
            true,
            "ERR_STATE_UNREADABLE",
            "Refusing CLEAN session publication: " + cf_check.detail);
    }
    std::string active_err;
    if (!active_directory_is_empty(active_err)) {
        return fail_and_latch(false, true, "ERR_DIRTY_ACTIVE_STATE", active_err);
    }

    const auto ts_opt = config_.clock_utc ? config_.clock_utc() : system_utc_timestamp();
    if (!ts_opt.has_value() || !is_valid_utc_timestamp(*ts_opt)) {
        return fail_and_latch(true, false, "ERR_INVALID_STATE", "Failed generating UTC shutdown timestamp");
    }

    SessionRecord clean_sess;
    clean_sess.state = SessionMarkerState::Clean;
    clean_sess.broker_instance_id = broker_instance_id_;
    clean_sess.boot_id = boot_id_;
    clean_sess.started_at = started_at_;
    clean_sess.closed_at = *ts_opt;

    const StateResult pub_res = atomic_write_file_at(
        root_dir_fd_.get(),
        "session.json",
        serialize_session_record(clean_sess),
        false);
    if (!pub_res.ok) {
        // Atomic write already latched durability_failed_ and recorded original error in latched_error_*.
        // Record persistent cleanup-failure evidence, keep session_open_ and broker.lock intact, and fail closed.
        const StateResult cf_pub = record_cleanup_failure("shutdown", pub_res.error_code, pub_res.error_message);
        (void)cf_pub;
        return pub_res;
    }

    session_open_ = false;
    active_dir_fd_.reset();
    root_dir_fd_.reset();
    lock_fd_.reset();
    lock_dev_ = 0;
    lock_ino_ = 0;
    root_dev_ = 0;
    root_mnt_id_ = 0;
    has_root_mnt_id_ = false;
    return StateResult{true, "", ""};
}

BrokerAdmissionCoordinator::BrokerAdmissionCoordinator(
    LifecycleMachine& lifecycle,
    BrokerStateStore& store) noexcept
    : lifecycle_(lifecycle), store_(store) {}

AdmissionOutcome BrokerAdmissionCoordinator::admit_job(
    const std::string& language,
    bool requires_compile,
    ExecutionLimitOverrides limits,
    const SetupJobResourcesFn& setup_resources_cb,
    const VerifyJobCleanupFn& partial_cleanup_cb) {
    AdmissionOutcome out;
    out.state = lifecycle_.state();

    if (!setup_resources_cb) {
        out.error_code = "ERR_INVALID_ARGUMENT";
        out.error_message = "Explicit resource-setup operation callback is required for admission";
        return out;
    }
    if (!partial_cleanup_cb) {
        out.error_code = "ERR_INVALID_ARGUMENT";
        out.error_message = "Explicit partial-cleanup callback is required when admission can create resources";
        return out;
    }

    if (!store_.is_ready_for_admission()) {
        out.error_code = store_.latched_error_code().empty()
            ? "ERR_STATE_NOT_OPEN"
            : store_.latched_error_code();
        out.error_message = store_.latched_error_message().empty()
            ? "Broker state store is not open and healthy for admission"
            : store_.latched_error_message();
        return out;
    }

    const TransitionResult tr = lifecycle_.begin_job(language, requires_compile, limits);
    if (!tr.ok) {
        out.state = tr.state;
        out.error_code = tr.error_code;
        out.error_message = tr.error_message;
        return out;
    }

    const StateResult marker_res = store_.publish_active_job_marker(tr.job_id);
    if (!marker_res.ok) {
        // Marker publication failed: never invoke setup callback; latch failure and block further admission.
        lifecycle_.latch_fatal_infrastructure_failure(marker_res.error_code, marker_res.error_message);
        (void)lifecycle_.request_cancel(tr.job_id);
        (void)lifecycle_.confirm_cleanup(tr.job_id, false, marker_res.error_message);
        out.state = lifecycle_.state();
        out.job_id = tr.job_id;
        out.error_code = marker_res.error_code;
        out.error_message = marker_res.error_message;
        out.setup_callback_invoked = false;
        return out;
    }

    out.setup_callback_invoked = true;
    std::string setup_err;
    bool setup_ok = false;
    try {
        setup_ok = setup_resources_cb(tr.job_id, language, limits, setup_err);
    } catch (const std::exception& ex) {
        setup_ok = false;
        setup_err = ex.what();
    } catch (...) {
        setup_ok = false;
        setup_err = "Unexpected exception during resource setup";
    }

    if (!setup_ok) {
        const std::string reason = setup_err.empty() ? "Simulated resource setup failed" : setup_err;
        // Preserve active marker, latch fatal infrastructure failure, attempt persistent cleanup-failure.json,
        // and initiate coordinated cleanup once for any partially created resources.
        lifecycle_.latch_fatal_infrastructure_failure("INTERNAL_ERROR", reason);
        (void)store_.record_cleanup_failure("infrastructure", "INTERNAL_ERROR", reason, tr.job_id);

        const TransitionResult cancel_tr = lifecycle_.request_cancel(tr.job_id);
        if (cancel_tr.ok) {
            bool partial_ok = true;
            std::string partial_reason;
            if (partial_cleanup_cb) {
                try {
                    const CleanupVerification ver = partial_cleanup_cb(tr.job_id);
                    partial_ok = ver.all_verified();
                    partial_reason = ver.failure_reason;
                } catch (const std::exception& ex) {
                    partial_ok = false;
                    partial_reason = ex.what();
                } catch (...) {
                    partial_ok = false;
                    partial_reason = "Partial resource cleanup threw an exception";
                }
            }
            (void)lifecycle_.confirm_cleanup(
                tr.job_id,
                partial_ok,
                partial_ok ? "" : (partial_reason.empty() ? "Partial resource cleanup failed" : partial_reason));
        }

        out.state = lifecycle_.state();
        out.job_id = tr.job_id;
        out.error_code = "INTERNAL_ERROR";
        out.error_message = reason;
        return out;
    }

    out.ok = true;
    out.job_id = tr.job_id;
    out.state = lifecycle_.state();
    return out;
}

CleanupOutcome BrokerAdmissionCoordinator::cleanup_job(
    const std::string& job_id,
    bool is_cancel,
    const VerifyJobCleanupFn& verify_cleanup_cb) {
    CleanupOutcome out;

    const TransitionResult tr = is_cancel
        ? lifecycle_.request_cancel(job_id)
        : lifecycle_.begin_finish(job_id);
    if (!tr.ok) {
        out.state = tr.state;
        out.error_code = tr.error_code;
        out.error_message = tr.error_message;
        return out;
    }

    CleanupVerification ver;
    if (verify_cleanup_cb) {
        try {
            ver = verify_cleanup_cb(job_id);
        } catch (const std::exception& ex) {
            ver.failure_reason = ex.what();
        } catch (...) {
            ver.failure_reason = "Cleanup verification callback threw an unexpected exception";
        }
    }

    if (!ver.all_verified()) {
        const std::string reason = ver.failure_reason.empty()
            ? "Sandbox cleanup verification checks did not all pass"
            : ver.failure_reason;
        (void)lifecycle_.confirm_cleanup(job_id, false, reason);
        const StateResult cf_res = store_.record_cleanup_failure(
            is_cancel ? "shutdown" : "execution",
            "ERR_CLEANUP_FAILED",
            reason,
            job_id);
        out.state = lifecycle_.state();
        out.error_code = "ERR_CLEANUP_FAILED";
        out.error_message = reason;
        out.marker_removed = false;
        out.failure_record_persisted = cf_res.ok;
        return out;
    }

    if (lifecycle_.is_fatal_infrastructure_failure() || lifecycle_.is_cleanup_failed() || store_.has_latched_failure()) {
        const std::string code = lifecycle_.fatal_infrastructure_failure_code().empty()
            ? "INTERNAL_ERROR"
            : lifecycle_.fatal_infrastructure_failure_code();
        const std::string reason = lifecycle_.fatal_infrastructure_failure_reason().empty()
            ? "Unresolved infrastructure or cleanup failure prevents active marker removal"
            : lifecycle_.fatal_infrastructure_failure_reason();
        const StateResult cf_res = store_.record_cleanup_failure("infrastructure", code, reason, job_id);
        const TransitionResult conf_res = lifecycle_.confirm_cleanup(job_id, true);
        out.ok = false;
        out.state = conf_res.state;
        out.error_code = code;
        out.error_message = reason;
        out.marker_removed = false;
        out.failure_record_persisted = cf_res.ok;
        return out;
    }

    const StateResult rm_res = store_.remove_active_job_marker(job_id);
    if (!rm_res.ok) {
        (void)lifecycle_.confirm_cleanup(job_id, false, rm_res.error_message);
        const StateResult cf_res = store_.record_cleanup_failure(
            "execution",
            rm_res.error_code,
            rm_res.error_message,
            job_id);
        out.state = lifecycle_.state();
        out.error_code = rm_res.error_code;
        out.error_message = rm_res.error_message;
        out.marker_removed = false;
        out.failure_record_persisted = cf_res.ok;
        return out;
    }

    out.marker_removed = true;
    const TransitionResult conf_res = lifecycle_.confirm_cleanup(job_id, true);
    out.state = conf_res.state;
    out.ok = conf_res.ok;
    return out;
}

AdmissionOutcome BrokerAdmissionCoordinator::admit_job_with_resources(
    const std::string& language,
    bool requires_compile,
    ExecutionLimitOverrides limits,
    std::string_view source_bytes,
    const WorkspaceConfig& ws_config,
    CgroupManager& cgroups,
    JobWorkspaceRecord& out_workspace,
    PhaseCgroupHandle& out_phase_cgroup,
    WorkspaceSetupFaultStage injected_ws_fault) {
    out_workspace = JobWorkspaceRecord{};
    out_phase_cgroup = PhaseCgroupHandle{};
    cgroups.set_session_active(store_.is_open());

    auto setup_cb = [&](const std::string& jid, const std::string&, const ExecutionLimitOverrides& job_limits, std::string& err_out) -> bool {
        const WorkspaceResult ws_res = create_job_workspace_tracked(
            ws_config,
            store_,
            jid,
            language,
            source_bytes,
            out_workspace,
            injected_ws_fault);
        if (!ws_res.ok) {
            err_out = ws_res.error_code + ": " + ws_res.error_message;
            return false;
        }

        const RunPhaseKind init_phase = requires_compile ? RunPhaseKind::Compile : RunPhaseKind::Execute;
        const std::optional<uint32_t> init_idx =
            requires_compile ? std::nullopt : std::optional<uint32_t>(0u);
        const CgroupResult cg_res = cgroups.prepare_phase_cgroup_for_job(
            jid,
            language,
            init_phase,
            init_idx,
            job_limits,
            out_phase_cgroup);
        if (!cg_res.ok) {
            err_out = cg_res.error_code + ": " + cg_res.error_message;
            return false;
        }
        return true;
    };

    auto partial_clean_cb = [&](const std::string&) -> CleanupVerification {
        CleanupVerification v;
        v.child_terminated_and_reaped = true;
        if (out_phase_cgroup.valid()) {
            const CgroupResult cg_rm = cgroups.cleanup_phase_cgroup(
                out_phase_cgroup,
                ProcessSupervisionResult{true, "partial_setup_rollback"});
            v.cgroup_recursively_empty = cg_rm.ok;
            v.cgroup_removed = cg_rm.ok;
            if (!cg_rm.ok) {
                v.failure_reason = cg_rm.error_message;
            }
        } else {
            v.cgroup_recursively_empty = true;
            v.cgroup_removed = true;
        }

        if (out_workspace.has_created_resources() && v.cgroup_recursively_empty) {
            const WorkspaceResult ws_rm = cleanup_job_workspace_record(
                ws_config,
                out_workspace,
                CleanupPreconditions{true, true});
            v.workspace_removed = ws_rm.ok;
            if (!ws_rm.ok) {
                v.failure_reason = v.failure_reason.empty()
                    ? ws_rm.error_message
                    : (v.failure_reason + "; " + ws_rm.error_message);
            }
        } else if (!out_workspace.has_created_resources()) {
            v.workspace_removed = true;
        } else {
            v.workspace_removed = false;
        }
        v.no_infrastructure_or_verification_failures = v.cgroup_removed && v.workspace_removed;
        return v;
    };

    return admit_job(language, requires_compile, limits, setup_cb, partial_clean_cb);
}

CleanupOutcome BrokerAdmissionCoordinator::cleanup_job_with_resources(
    const std::string& job_id,
    bool is_cancel,
    const WorkspaceConfig& ws_config,
    CgroupManager& cgroups,
    JobWorkspaceRecord& workspace,
    const PhaseCgroupHandle& phase_cgroup,
    const ProcessSupervisionResult& process_supervision) {
    return cleanup_job(job_id, is_cancel, [&](const std::string& jid) -> CleanupVerification {
        CleanupVerification v;
        if (!process_supervision.terminated_and_reaped) {
            v.failure_reason = "Process termination and reaping not confirmed";
            return v;
        }
        v.child_terminated_and_reaped = true;

        if (cgroups.has_active_phase() || phase_cgroup.valid()) {
            const CgroupResult cg_rm = cgroups.cleanup_phase_cgroup(phase_cgroup, process_supervision);
            if (!cg_rm.ok) {
                v.failure_reason = cg_rm.error_message;
                return v;
            }
        }
        v.cgroup_recursively_empty = true;
        v.cgroup_removed = true;

        if (!workspace.has_created_resources() || workspace.job_id != jid) {
            v.failure_reason = "Missing or mismatched tracked JobWorkspaceRecord for cleanup";
            return v;
        }
        const WorkspaceResult ws_rm = cleanup_job_workspace_record(ws_config, workspace, CleanupPreconditions{true, true});
        if (!ws_rm.ok) {
            v.failure_reason = ws_rm.error_message;
            return v;
        }
        v.workspace_removed = true;
        v.no_infrastructure_or_verification_failures = true;
        return v;
    });
}

StateResult BrokerAdmissionCoordinator::graceful_shutdown() {
    const TransitionResult tr = lifecycle_.begin_shutdown();
    if (!tr.ok || !lifecycle_.is_clean_shutdown_complete()) {
        const std::string code = !tr.error_code.empty() ? tr.error_code : "ERR_CLEANUP_FAILED";
        const std::string msg = !tr.error_message.empty()
            ? tr.error_message
            : "Cannot complete clean shutdown while jobs or failures remain unresolved";
        if (lifecycle_.is_cleanup_failed() || lifecycle_.is_fatal_infrastructure_failure()) {
            const auto job_id_opt = lifecycle_.active_job().has_value()
                ? std::optional<std::string>(lifecycle_.active_job()->job_id)
                : std::nullopt;
            (void)store_.record_cleanup_failure("shutdown", code, msg, job_id_opt);
        }
        return StateResult{false, code, msg};
    }

    return store_.publish_clean_shutdown();
}

}  // namespace oj::broker
