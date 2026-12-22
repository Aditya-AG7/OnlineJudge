#include "ipc.hpp"
#include "lifecycle.hpp"
#include "protocol.hpp"
#include "unique_fd.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstdint>
#include <cstring>
#include <fcntl.h>
#include <iostream>
#include <string>
#include <sys/socket.h>
#include <unistd.h>
#include <vector>

using namespace oj::broker;

namespace {

int g_tests_run = 0;
int g_tests_failed = 0;

#define EXPECT_TRUE(cond)                                                                   \
    do {                                                                                    \
        if (!(cond)) {                                                                      \
            std::cerr << "FAIL [" << __FILE__ << ":" << __LINE__ << "] " #cond << "\n";     \
            return false;                                                                   \
        }                                                                                   \
    } while (0)

#define EXPECT_EQ(a, b)                                                                     \
    do {                                                                                    \
        const auto& _va = (a);                                                              \
        const auto& _vb = (b);                                                              \
        if (!(_va == _vb)) {                                                                \
            std::cerr << "FAIL [" << __FILE__ << ":" << __LINE__ << "] " #a " != " #b       \
                      << "\n";                                                              \
            return false;                                                                   \
        }                                                                                   \
    } while (0)

const std::string kSampleJobId = "job-11111111-2222-4333-8444-555555555555";
const std::string kForeignJobId = "job-aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee";

std::vector<uint8_t> make_frame_header(uint32_t len) {
    return {
        static_cast<uint8_t>((len >> 24) & 0xFFu),
        static_cast<uint8_t>((len >> 16) & 0xFFu),
        static_cast<uint8_t>((len >> 8) & 0xFFu),
        static_cast<uint8_t>(len & 0xFFu),
    };
}

bool test_unique_fd_raii() {
    int pipe_fds[2] = {-1, -1};
    EXPECT_EQ(::pipe(pipe_fds), 0);

    int raw_read_fd = pipe_fds[0];
    int raw_write_fd = pipe_fds[1];

    {
        UniqueFd rfd(raw_read_fd);
        UniqueFd wfd(raw_write_fd);
        EXPECT_TRUE(rfd.valid());
        EXPECT_TRUE(wfd.valid());
        EXPECT_EQ(rfd.get(), raw_read_fd);

        UniqueFd rfd_moved(std::move(rfd));
        EXPECT_TRUE(!rfd.valid());
        EXPECT_EQ(rfd.get(), -1);
        EXPECT_EQ(rfd_moved.get(), raw_read_fd);
        EXPECT_TRUE(::fcntl(raw_read_fd, F_GETFD) != -1);

        rfd_moved.reset(raw_read_fd);
        EXPECT_TRUE(::fcntl(raw_read_fd, F_GETFD) != -1);

        int extra_fds[2] = {-1, -1};
        EXPECT_EQ(::pipe(extra_fds), 0);
        UniqueFd e0(extra_fds[0]);
        UniqueFd e1(extra_fds[1]);
        e0 = std::move(rfd_moved);
        EXPECT_EQ(::fcntl(extra_fds[0], F_GETFD), -1);
        EXPECT_EQ(errno, EBADF);
        EXPECT_EQ(e0.get(), raw_read_fd);

        const int released = e1.release();
        EXPECT_EQ(released, extra_fds[1]);
        EXPECT_TRUE(!e1.valid());
        EXPECT_EQ(::close(released), 0);
    }

    EXPECT_EQ(::fcntl(raw_read_fd, F_GETFD), -1);
    EXPECT_EQ(errno, EBADF);
    EXPECT_EQ(::fcntl(raw_write_fd, F_GETFD), -1);
    EXPECT_EQ(errno, EBADF);
    return true;
}

bool test_frame_zero_and_oversized_before_alloc() {
    {
        FrameDecoder dec;
        const auto zero_hdr = make_frame_header(0u);
        const auto res = dec.feed(zero_hdr.data(), zero_hdr.size());
        EXPECT_EQ(res.error, IpcErrorCode::ZeroLengthFrame);
        EXPECT_EQ(dec.expected_length(), 0u);
        EXPECT_EQ(dec.buffered_payload_bytes(), 0u);
    }
    {
        FrameDecoder dec;
        const auto big_hdr = make_frame_header(kMaxFramePayloadBytes + 1u);
        const auto res = dec.feed(big_hdr.data(), big_hdr.size());
        EXPECT_EQ(res.error, IpcErrorCode::OversizedFrame);
        EXPECT_EQ(dec.expected_length(), 0u);
        EXPECT_EQ(dec.buffered_payload_bytes(), 0u);
    }
    {
        FrameDecoder dec;
        const auto max_u32_hdr = make_frame_header(0xFFFFFFFFu);
        const auto res = dec.feed(max_u32_hdr.data(), max_u32_hdr.size());
        EXPECT_EQ(res.error, IpcErrorCode::OversizedFrame);
        EXPECT_EQ(dec.expected_length(), 0u);
        EXPECT_EQ(dec.buffered_payload_bytes(), 0u);
    }
    {
        std::vector<uint8_t> out;
        IpcErrorCode err = IpcErrorCode::None;
        EXPECT_TRUE(!encode_frame("", out, &err));
        EXPECT_EQ(err, IpcErrorCode::ZeroLengthFrame);

        std::string too_big(kMaxFramePayloadBytes + 1u, 'a');
        EXPECT_TRUE(!encode_frame(too_big, out, &err));
        EXPECT_EQ(err, IpcErrorCode::OversizedFrame);
    }
    return true;
}

bool test_frame_fragmented_coalesced_and_truncated() {
    std::vector<uint8_t> f1, f2, f3;
    EXPECT_TRUE(encode_frame("{\"a\":1}", f1));
    EXPECT_TRUE(encode_frame("{\"b\":2}", f2));
    EXPECT_TRUE(encode_frame("{\"c\":3}", f3));

    std::vector<uint8_t> combined;
    combined.insert(combined.end(), f1.begin(), f1.end());
    combined.insert(combined.end(), f2.begin(), f2.end());
    combined.insert(combined.end(), f3.begin(), f3.end());

    FrameDecoder dec;
    std::vector<std::string> decoded;
    for (size_t i = 0; i < combined.size(); ++i) {
        const auto res = dec.feed(&combined[i], 1);
        EXPECT_EQ(res.error, IpcErrorCode::None);
        EXPECT_EQ(res.bytes_consumed, 1u);
        if (res.frame.has_value()) {
            decoded.push_back(*res.frame);
        }
    }
    EXPECT_EQ(decoded.size(), 3u);
    EXPECT_EQ(decoded[0], "{\"a\":1}");
    EXPECT_EQ(decoded[1], "{\"b\":2}");
    EXPECT_EQ(decoded[2], "{\"c\":3}");
    EXPECT_EQ(dec.on_eof(), IpcErrorCode::CleanEof);

    decoded.clear();
    size_t offset = 0;
    while (offset < combined.size()) {
        const auto res = dec.feed(combined.data() + offset, combined.size() - offset);
        EXPECT_EQ(res.error, IpcErrorCode::None);
        EXPECT_TRUE(res.bytes_consumed > 0);
        offset += res.bytes_consumed;
        if (res.frame.has_value()) {
            decoded.push_back(*res.frame);
        }
    }
    EXPECT_EQ(decoded.size(), 3u);
    EXPECT_EQ(dec.on_eof(), IpcErrorCode::CleanEof);

    FrameDecoder trunc_hdr;
    EXPECT_EQ(trunc_hdr.feed(f1.data(), 2).error, IpcErrorCode::None);
    EXPECT_EQ(trunc_hdr.on_eof(), IpcErrorCode::TruncatedFrame);

    FrameDecoder trunc_pay;
    EXPECT_EQ(trunc_pay.feed(f1.data(), f1.size() - 1).error, IpcErrorCode::None);
    EXPECT_EQ(trunc_pay.on_eof(), IpcErrorCode::TruncatedFrame);

    return true;
}

bool test_valid_fixtures_all_operations() {
    // 1. get_status
    {
        const std::string json =
            R"({"protocol_version":1,"op":"get_status","request_id":"req-1","session_id":"sess-1","seq":1,"query_request_id":"req-0"})";
        IpcRequest req;
        ProtocolError err;
        EXPECT_TRUE(parse_and_validate_request(json, req, err));
        EXPECT_EQ(req.op, IpcOp::GetStatus);
        EXPECT_EQ(*req.query_request_id, "req-0");

        IpcResponse resp;
        resp.op = IpcOp::GetStatus;
        resp.request_id = req.request_id;
        resp.session_id = req.session_id;
        resp.seq = req.seq;
        resp.ok = true;
        resp.state = BrokerState::Idle;
        resp.ready = false;
        resp.cleanup_failed = false;
        resp.execution_owner_connected = false;
        resp.control_connections = 1;
        resp.last_mutating_seq = 0;
        resp.query_request_status = "unknown";

        std::string out_json;
        EXPECT_TRUE(serialize_response(resp, out_json, err));
        IpcResponse parsed_resp;
        EXPECT_TRUE(parse_and_validate_response(out_json, parsed_resp, err));
        EXPECT_EQ(parsed_resp.state, BrokerState::Idle);
    }

    // 2. begin_job (NO job_id in request; broker-generated UUIDv4 in response; Azure-small ceiling 301989888)
    {
        const std::string src_b64 = base64_encode("int main() { return 0; }");
        const std::string json =
            "{\"protocol_version\":1,\"op\":\"begin_job\",\"request_id\":\"req-2\","
            "\"session_id\":\"sess-1\",\"seq\":2,\"language\":\"cpp\","
            "\"source_base64\":\"" + src_b64 + "\",\"limits\":{\"deadline_ms\":5000,\"memory_bytes\":301989888}}";
        IpcRequest req;
        ProtocolError err;
        EXPECT_TRUE(parse_and_validate_request(json, req, err));
        EXPECT_EQ(req.op, IpcOp::BeginJob);
        EXPECT_EQ(req.decoded_source, "int main() { return 0; }");
        EXPECT_EQ(*req.limits->deadline_ms, 5000u);
        EXPECT_EQ(*req.limits->memory_bytes, 301989888ULL);

        IpcResponse resp;
        resp.op = IpcOp::BeginJob;
        resp.request_id = "req-2";
        resp.session_id = "sess-1";
        resp.seq = 2;
        resp.ok = true;
        resp.job_id = kSampleJobId;
        resp.state = BrokerState::JobAdmitted;
        resp.requires_compile = true;
        std::string out_json;
        EXPECT_TRUE(serialize_response(resp, out_json, err));
        IpcResponse parsed_resp;
        EXPECT_TRUE(parse_and_validate_response(out_json, parsed_resp, err));
        EXPECT_EQ(parsed_resp.job_id, kSampleJobId);
    }

    // 3. run_phase (compile & execute; no limits permitted)
    {
        const std::string compile_json =
            "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"req-3\","
            "\"session_id\":\"sess-1\",\"seq\":3,\"job_id\":\"" + kSampleJobId +
            "\",\"phase\":\"compile\",\"max_output_bytes\":65536}";
        IpcRequest req;
        ProtocolError err;
        EXPECT_TRUE(parse_and_validate_request(compile_json, req, err));
        EXPECT_EQ(req.phase, RunPhaseKind::Compile);

        const std::string stdin_b64 = base64_encode("42\n");
        const std::string exec_json =
            "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"req-4\","
            "\"session_id\":\"sess-1\",\"seq\":4,\"job_id\":\"" + kSampleJobId +
            "\",\"phase\":\"execute\",\"phase_index\":0,\"stdin_base64\":\"" + stdin_b64 +
            "\",\"max_output_bytes\":1048576}";
        EXPECT_TRUE(parse_and_validate_request(exec_json, req, err));
        EXPECT_EQ(req.phase, RunPhaseKind::Execute);
        EXPECT_EQ(*req.phase_index, 0u);

        IpcResponse resp;
        resp.op = IpcOp::RunPhase;
        resp.request_id = "req-4";
        resp.session_id = "sess-1";
        resp.seq = 4;
        resp.ok = true;
        resp.job_id = kSampleJobId;
        resp.phase = RunPhaseKind::Execute;
        resp.phase_index = 0;
        resp.state = BrokerState::PhaseDone;
        resp.status = "Success";
        resp.exit_code = 0;
        resp.stdout_base64 = base64_encode("42\n");
        resp.stderr_base64 = "";
        resp.output_bytes = 3;
        resp.output_truncated = false;
        resp.timed_out = false;
        resp.oom_killed = false;
        resp.duration_ms = 12;
        resp.memory_peak_bytes = 4096000;
        std::string out_json;
        EXPECT_TRUE(serialize_response(resp, out_json, err));
        IpcResponse parsed_resp;
        EXPECT_TRUE(parse_and_validate_response(out_json, parsed_resp, err, 1048576u));
        EXPECT_EQ(parsed_resp.status, "Success");
    }

    // 4. cancel_job
    {
        const std::string json =
            "{\"protocol_version\":1,\"op\":\"cancel_job\",\"request_id\":\"req-5\","
            "\"session_id\":\"sess-1\",\"seq\":5,\"job_id\":\"" + kSampleJobId + "\",\"reason\":\"client_abort\"}";
        IpcRequest req;
        ProtocolError err;
        EXPECT_TRUE(parse_and_validate_request(json, req, err));
        EXPECT_EQ(*req.reason, "client_abort");

        IpcResponse resp;
        resp.op = IpcOp::CancelJob;
        resp.request_id = "req-5";
        resp.session_id = "sess-1";
        resp.seq = 5;
        resp.ok = true;
        resp.job_id = kSampleJobId;
        resp.state = BrokerState::Cancelling;
        resp.cancelled = true;
        std::string out_json;
        EXPECT_TRUE(serialize_response(resp, out_json, err));
        IpcResponse parsed_resp;
        EXPECT_TRUE(parse_and_validate_response(out_json, parsed_resp, err));
        EXPECT_EQ(parsed_resp.cancelled, true);
    }

    // 5. finish_job
    {
        const std::string json =
            "{\"protocol_version\":1,\"op\":\"finish_job\",\"request_id\":\"req-6\","
            "\"session_id\":\"sess-1\",\"seq\":6,\"job_id\":\"" + kSampleJobId + "\"}";
        IpcRequest req;
        ProtocolError err;
        EXPECT_TRUE(parse_and_validate_request(json, req, err));

        IpcResponse resp;
        resp.op = IpcOp::FinishJob;
        resp.request_id = "req-6";
        resp.session_id = "sess-1";
        resp.seq = 6;
        resp.ok = true;
        resp.job_id = kSampleJobId;
        resp.state = BrokerState::Idle;
        resp.cleaned_up = true;
        std::string out_json;
        EXPECT_TRUE(serialize_response(resp, out_json, err));
        IpcResponse parsed_resp;
        EXPECT_TRUE(parse_and_validate_response(out_json, parsed_resp, err));
        EXPECT_EQ(parsed_resp.cleaned_up, true);
    }

    return true;
}

bool test_schema_rejections_and_phase_b1_contracts() {
    IpcRequest req;
    ProtocolError err;
    const std::string src_b64 = base64_encode("print(1)");

    // 1. Rejection of caller-supplied begin_job job_id
    EXPECT_TRUE(!parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"begin_job\",\"request_id\":\"r1\",\"session_id\":\"s1\","
        "\"seq\":1,\"job_id\":\"" + kSampleJobId + "\",\"language\":\"python\",\"source_base64\":\"" + src_b64 + "\"}",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::UnknownField);

    // 2. Rejection of invalid job_id format in run_phase / cancel_job / finish_job
    for (const char* bad_jid : {"job-1", "../escape", "job-11111111-2222-3333-8444-555555555555", "job-11111111-2222-4333-0444-555555555555", "job-11111111-2222-4333-8444-55555555555G"}) {
        const std::string bad_run =
            std::string("{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"r1\",\"session_id\":\"s1\",\"seq\":1,\"job_id\":\"") +
            bad_jid + "\",\"phase\":\"execute\",\"phase_index\":0}";
        EXPECT_TRUE(!parse_and_validate_request(bad_run, req, err));
        EXPECT_EQ(err.code, ProtocolErrorCode::InvalidIdentifier);
    }

    // 3. Rejection of phase-level limits override on run_phase
    EXPECT_TRUE(!parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"r1\",\"session_id\":\"s1\","
        "\"seq\":1,\"job_id\":\"" + kSampleJobId + "\",\"phase\":\"execute\",\"phase_index\":0,"
        "\"limits\":{\"deadline_ms\":1000}}",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::UnknownField);

    // 4. Rejection of memory_bytes > Azure-small wire ceiling (301,989,888) and deadline_ms > 10,000
    EXPECT_TRUE(!parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"begin_job\",\"request_id\":\"r1\",\"session_id\":\"s1\","
        "\"seq\":1,\"language\":\"python\",\"source_base64\":\"" + src_b64 + "\","
        "\"limits\":{\"memory_bytes\":301989889}}",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::OutOfRangeInteger);

    EXPECT_TRUE(!parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"begin_job\",\"request_id\":\"r1\",\"session_id\":\"s1\","
        "\"seq\":1,\"language\":\"python\",\"source_base64\":\"" + src_b64 + "\","
        "\"limits\":{\"deadline_ms\":10001}}",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::OutOfRangeInteger);

    // Rejection of rlimit_as_mb
    EXPECT_TRUE(!parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"begin_job\",\"request_id\":\"r1\",\"session_id\":\"s1\","
        "\"seq\":1,\"language\":\"python\",\"source_base64\":\"" + src_b64 + "\","
        "\"limits\":{\"rlimit_as_mb\":256}}",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::UnknownField);

    // 5. 64-char limit on request_id and session_id (64 OK, 65 rejected)
    const std::string id64(64, 'a');
    const std::string id65(65, 'a');
    EXPECT_TRUE(parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"get_status\",\"request_id\":\"" + id64 + "\",\"session_id\":\"" + id64 + "\",\"seq\":1}",
        req,
        err));
    EXPECT_TRUE(!parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"get_status\",\"request_id\":\"" + id65 + "\",\"session_id\":\"s1\",\"seq\":1}",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidIdentifier);
    EXPECT_TRUE(!parse_and_validate_request(
        "{\"protocol_version\":1,\"op\":\"get_status\",\"request_id\":\"r1\",\"session_id\":\"" + id65 + "\",\"seq\":1}",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidIdentifier);

    // 6. Nesting depth limit of 4 (root=1, depth 4 allowed by parser, depth 5 rejected)
    // Depth 5: { "a": { "b": { "c": { "d": {} } } } }
    EXPECT_TRUE(!parse_and_validate_request(
        R"({"a":{"b":{"c":{"d":{}}}}})",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::ExcessiveNesting);

    // Duplicate keys, unsupported ops (shutdown), non-object, trailing data
    EXPECT_TRUE(!parse_and_validate_request(
        R"({"protocol_version":1,"protocol_version":1,"op":"get_status","request_id":"r1","session_id":"s1","seq":1})",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::DuplicateJsonKey);

    EXPECT_TRUE(!parse_and_validate_request(
        R"({"protocol_version":1,"op":"shutdown","request_id":"r1","session_id":"s1","seq":1})",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::UnsupportedOperation);

    EXPECT_TRUE(!parse_and_validate_request(
        R"({"protocol_version":1,"op":"get_status","request_id":"r1","session_id":"s1","seq":1}{})",
        req,
        err));

    // Invalid UTF-8 & integer > MAX_SAFE_INTEGER
    std::string bad_utf8 = "{\"protocol_version\":1,\"op\":\"get_status\",\"request_id\":\"r\xFF\",\"session_id\":\"s1\",\"seq\":1}";
    EXPECT_TRUE(!parse_and_validate_request(bad_utf8, req, err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidUtf8);

    EXPECT_TRUE(!parse_and_validate_request(
        R"({"protocol_version":1,"op":"get_status","request_id":"r1","session_id":"s1","seq":9007199254740992})",
        req,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::OutOfRangeInteger);

    // 7. Response numeric bounds, exit_code/signal mutual consistency, signal/error allowlists, and requested max_output_bytes
    IpcResponse resp;
    // Unsafe integer in response duration_ms
    EXPECT_TRUE(!parse_and_validate_response(
        "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"r1\",\"session_id\":\"s1\",\"seq\":1,\"ok\":true,"
        "\"job_id\":\"" + kSampleJobId + "\",\"phase\":\"execute\",\"phase_index\":0,\"state\":\"PHASE_DONE\","
        "\"status\":\"Success\",\"exit_code\":0,\"signal\":null,\"stdout_base64\":\"\",\"stderr_base64\":\"\","
        "\"output_bytes\":0,\"output_truncated\":false,\"timed_out\":false,\"oom_killed\":false,"
        "\"duration_ms\":9007199254740992,\"memory_peak_bytes\":0}",
        resp,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::OutOfRangeInteger);

    // Both exit_code and signal non-null rejected
    EXPECT_TRUE(!parse_and_validate_response(
        "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"r1\",\"session_id\":\"s1\",\"seq\":1,\"ok\":true,"
        "\"job_id\":\"" + kSampleJobId + "\",\"phase\":\"execute\",\"phase_index\":0,\"state\":\"RuntimeError\","
        "\"status\":\"RuntimeError\",\"exit_code\":1,\"signal\":\"SIGKILL\",\"stdout_base64\":\"\",\"stderr_base64\":\"\","
        "\"output_bytes\":0,\"output_truncated\":false,\"timed_out\":false,\"oom_killed\":false,"
        "\"duration_ms\":1,\"memory_peak_bytes\":0}",
        resp,
        err));
    // Wait: state in JSON above was RuntimeError -> check state validation or PHASE_DONE
    EXPECT_TRUE(!parse_and_validate_response(
        "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"r1\",\"session_id\":\"s1\",\"seq\":1,\"ok\":true,"
        "\"job_id\":\"" + kSampleJobId + "\",\"phase\":\"execute\",\"phase_index\":0,\"state\":\"PHASE_DONE\","
        "\"status\":\"RuntimeError\",\"exit_code\":1,\"signal\":\"SIGKILL\",\"stdout_base64\":\"\",\"stderr_base64\":\"\","
        "\"output_bytes\":0,\"output_truncated\":false,\"timed_out\":false,\"oom_killed\":false,"
        "\"duration_ms\":1,\"memory_peak_bytes\":0}",
        resp,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidFieldType);

    // Disallowed signal name rejected
    EXPECT_TRUE(!parse_and_validate_response(
        "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"r1\",\"session_id\":\"s1\",\"seq\":1,\"ok\":true,"
        "\"job_id\":\"" + kSampleJobId + "\",\"phase\":\"execute\",\"phase_index\":0,\"state\":\"PHASE_DONE\","
        "\"status\":\"RuntimeError\",\"exit_code\":null,\"signal\":\"SIGFAKE\",\"stdout_base64\":\"\",\"stderr_base64\":\"\","
        "\"output_bytes\":0,\"output_truncated\":false,\"timed_out\":false,\"oom_killed\":false,"
        "\"duration_ms\":1,\"memory_peak_bytes\":0}",
        resp,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidFieldType);

    // Disallowed error code rejected
    EXPECT_TRUE(!parse_and_validate_response(
        R"({"protocol_version":1,"op":"get_status","request_id":"r1","session_id":"s1","seq":1,"ok":false,"error":{"code":"ARBITRARY_UNLISTED_CODE","message":"bad"}})",
        resp,
        err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidIdentifier);

    // Request-specific output limit enforcement (< 2 MiB)
    const std::string out_100 = base64_encode(std::string(100, 'A'));
    EXPECT_TRUE(!parse_and_validate_response(
        "{\"protocol_version\":1,\"op\":\"run_phase\",\"request_id\":\"r1\",\"session_id\":\"s1\",\"seq\":1,\"ok\":true,"
        "\"job_id\":\"" + kSampleJobId + "\",\"phase\":\"execute\",\"phase_index\":0,\"state\":\"PHASE_DONE\","
        "\"status\":\"Success\",\"exit_code\":0,\"signal\":null,\"stdout_base64\":\"" + out_100 + "\",\"stderr_base64\":\"\","
        "\"output_bytes\":100,\"output_truncated\":false,\"timed_out\":false,\"oom_killed\":false,"
        "\"duration_ms\":1,\"memory_peak_bytes\":0}",
        resp,
        err,
        64u));
    EXPECT_EQ(err.code, ProtocolErrorCode::OversizedPayloadField);

    // 8. Phase 11.1.7C.1 bounded parser structure & direct entry-point size enforcement
    nlohmann::json raw_obj;
    // Arrays rejected unconditionally
    EXPECT_TRUE(!parse_strict_json_object("[1,2,3]", raw_obj, err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidFieldType);
    EXPECT_TRUE(!parse_strict_json_object(R"({"a":[1]})", raw_obj, err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidFieldType);

    // Key > 64 UTF-8 bytes rejected without echoing untrusted key
    const std::string key65(65, 'K');
    EXPECT_TRUE(!parse_strict_json_object("{\"" + key65 + "\":1}", raw_obj, err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidIdentifier);
    EXPECT_TRUE(err.message.find(key65) == std::string::npos);

    // Key <= 64 UTF-8 bytes accepted
    const std::string key64(64, 'k');
    EXPECT_TRUE(parse_strict_json_object("{\"" + key64 + "\":1}", raw_obj, err));

    // > 128 JSON values/containers rejected during SAX parse
    {
        std::string many_keys = "{";
        for (size_t i = 0; i < kMaxJsonNodesPerFrame; ++i) {
            if (i > 0) many_keys += ",";
            many_keys += "\"k" + std::to_string(i) + "\":1";
        }
        many_keys += "}";
        // Root object + 128 scalar values = 129 nodes > 128
        EXPECT_TRUE(!parse_strict_json_object(many_keys, raw_obj, err));
        EXPECT_TRUE(err.code != ProtocolErrorCode::None);
    }

    // Malformed JSON error message does not echo untrusted token text
    EXPECT_TRUE(!parse_strict_json_object("{\"bad_SECRET_SENTINEL\": UNTRUSTED_TOKEN}", raw_obj, err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidJson);
    EXPECT_TRUE(err.message.find("SECRET_SENTINEL") == std::string::npos);
    EXPECT_TRUE(err.message.find("UNTRUSTED_TOKEN") == std::string::npos);

    // Direct entry points enforce kMaxFramePayloadBytes (4 MiB)
    {
        const std::string oversized_payload(kMaxFramePayloadBytes + 1u, ' ');
        EXPECT_TRUE(!parse_strict_json_object(oversized_payload, raw_obj, err));
        EXPECT_EQ(err.code, ProtocolErrorCode::OversizedPayloadField);
        EXPECT_TRUE(!parse_and_validate_request(oversized_payload, req, err));
        EXPECT_EQ(err.code, ProtocolErrorCode::OversizedPayloadField);
        EXPECT_TRUE(!parse_and_validate_response(oversized_payload, resp, err));
        EXPECT_EQ(err.code, ProtocolErrorCode::OversizedPayloadField);
    }

    return true;
}

bool test_base64_and_binary_roundtrip() {
    std::vector<uint8_t> out;
    ProtocolError err;

    EXPECT_TRUE(!base64_decode_strict("abc", 1024, out, &err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidBase64);
    EXPECT_TRUE(!base64_decode_strict("ab-d", 1024, out, &err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidBase64);
    EXPECT_TRUE(!base64_decode_strict("====", 1024, out, &err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidBase64);
    EXPECT_TRUE(!base64_decode_strict("SGVsbG9=", 1024, out, &err));
    EXPECT_EQ(err.code, ProtocolErrorCode::InvalidBase64);
    EXPECT_TRUE(!base64_decode_strict("SGVs=G8=", 1024, out, &err));
    EXPECT_TRUE(base64_decode_strict("SGVsbG8=", 1024, out, &err));
    EXPECT_EQ(std::string(out.begin(), out.end()), "Hello");

    EXPECT_TRUE(!base64_decode_strict("AB==", 1024, out, &err));
    EXPECT_TRUE(!base64_decode_strict("AAB=", 1024, out, &err));

    std::vector<uint8_t> binary(512);
    for (size_t i = 0; i < binary.size(); ++i) {
        binary[i] = static_cast<uint8_t>(i & 0xFFu);
    }
    const std::string encoded = base64_encode(binary);
    EXPECT_TRUE(base64_decode_strict(encoded, 1024, out, &err));
    EXPECT_EQ(out, binary);

    EXPECT_TRUE(!base64_decode_strict(encoded, 511, out, &err));
    EXPECT_EQ(err.code, ProtocolErrorCode::OversizedPayloadField);
    return true;
}

bool test_max_sized_fixtures_within_4mib() {
    ProtocolError err;

    // 1. Max-sized begin_job (262,144 source bytes, 64-char IDs, Azure-small max limits, NO job_id)
    const std::string max_source(kMaxSourceDecodedBytes, 'x');
    IpcRequest begin_req;
    begin_req.protocol_version = kProtocolVersion;
    begin_req.op = IpcOp::BeginJob;
    begin_req.request_id = std::string(64, 'R');
    begin_req.session_id = std::string(64, 'S');
    begin_req.seq = kMaxSafeJsInteger;
    begin_req.language = "cpp";
    begin_req.source_base64 = base64_encode(max_source);
    begin_req.limits = CallerLimits{kMaxDeadlineOverrideMs, kMaxMemoryOverrideBytes};

    std::string begin_json;
    EXPECT_TRUE(serialize_request(begin_req, begin_json, err));
    EXPECT_TRUE(begin_json.size() <= kMaxFramePayloadBytes);
    std::vector<uint8_t> begin_frame;
    EXPECT_TRUE(encode_frame(begin_json, begin_frame));

    IpcRequest parsed_begin;
    EXPECT_TRUE(parse_and_validate_request(begin_json, parsed_begin, err));
    EXPECT_EQ(parsed_begin.decoded_source.size(), kMaxSourceDecodedBytes);

    // 2. Max-sized run_phase request (2,097,152 binary stdin bytes, broker UUIDv4 job_id, NO limits)
    std::vector<uint8_t> max_stdin(kMaxStdinDecodedBytes, 0xABu);
    max_stdin[0] = 0x00u;
    max_stdin.back() = 0xFFu;
    IpcRequest run_req;
    run_req.protocol_version = kProtocolVersion;
    run_req.op = IpcOp::RunPhase;
    run_req.request_id = std::string(64, 'R');
    run_req.session_id = std::string(64, 'S');
    run_req.seq = kMaxSafeJsInteger;
    run_req.job_id = kSampleJobId;
    run_req.phase = RunPhaseKind::Execute;
    run_req.phase_index = 99u;
    run_req.stdin_base64 = base64_encode(max_stdin);
    run_req.max_output_bytes = kMaxOutputDecodedBytes;

    std::string run_json;
    EXPECT_TRUE(serialize_request(run_req, run_json, err));
    EXPECT_TRUE(run_json.size() <= kMaxFramePayloadBytes);
    std::vector<uint8_t> run_frame;
    EXPECT_TRUE(encode_frame(run_json, run_frame));

    IpcRequest parsed_run;
    EXPECT_TRUE(parse_and_validate_request(run_json, parsed_run, err));
    EXPECT_EQ(parsed_run.decoded_stdin.size(), kMaxStdinDecodedBytes);

    // 3. Max-sized run_phase response (2,097,152 combined stdout + stderr bytes + worst-case escaped metadata)
    std::vector<uint8_t> max_out(1048577u, 0x01u);
    std::vector<uint8_t> max_err(1048575u, 0xFEu);
    const std::string worst_case_escaped_msg(512u, '\x01');

    IpcResponse run_resp;
    run_resp.protocol_version = kProtocolVersion;
    run_resp.op = IpcOp::RunPhase;
    run_resp.request_id = std::string(64, 'R');
    run_resp.session_id = std::string(64, 'S');
    run_resp.seq = kMaxSafeJsInteger;
    run_resp.ok = true;
    run_resp.job_id = kSampleJobId;
    run_resp.phase = RunPhaseKind::Execute;
    run_resp.phase_index = 99u;
    run_resp.state = BrokerState::PhaseDone;
    run_resp.status = "CompilationResourceLimitExceeded";
    run_resp.exit_code = std::nullopt;
    run_resp.signal = "SIGKILL";
    run_resp.stdout_base64 = base64_encode(max_out);
    run_resp.stderr_base64 = base64_encode(max_err);
    run_resp.output_bytes = kMaxOutputDecodedBytes;
    run_resp.output_truncated = true;
    run_resp.timed_out = true;
    run_resp.oom_killed = true;
    run_resp.duration_ms = kMaxSafeJsInteger;
    run_resp.memory_peak_bytes = kMaxSafeJsInteger;
    run_resp.phase_error = IpcPhaseError{"CGROUP_PARENT_TELEMETRY_MALFORMED", worst_case_escaped_msg};

    std::string resp_json;
    EXPECT_TRUE(serialize_response(run_resp, resp_json, err));
    EXPECT_TRUE(resp_json.size() <= kMaxFramePayloadBytes);
    std::vector<uint8_t> resp_frame;
    EXPECT_TRUE(encode_frame(resp_json, resp_frame));

    IpcResponse parsed_resp;
    EXPECT_TRUE(parse_and_validate_response(resp_json, parsed_resp, err, kMaxOutputDecodedBytes));
    EXPECT_EQ(parsed_resp.decoded_stdout.size() + parsed_resp.decoded_stderr.size(), kMaxOutputDecodedBytes);

    std::cout << "[MAX_FRAME_SIZES] begin_job_json=" << begin_json.size()
              << " begin_job_frame=" << begin_frame.size()
              << " run_phase_req_json=" << run_json.size()
              << " run_phase_req_frame=" << run_frame.size()
              << " run_phase_resp_json=" << resp_json.size()
              << " run_phase_resp_frame=" << resp_frame.size() << "\n";

    return true;
}

bool test_broker_job_id_generation_and_rng_failure() {
    // Valid UUIDv4 generation via getrandom()
    for (int i = 0; i < 16; ++i) {
        const auto id = generate_broker_job_id();
        EXPECT_TRUE(id.has_value());
        EXPECT_TRUE(is_valid_broker_job_id(*id));
    }

    // Randomness failure prevents admission without fallback
    LifecycleCallbacks failing_rng_cb;
    failing_rng_cb.random_bytes = [](uint8_t*, size_t) -> bool { return false; };
    LifecycleMachine lm_fail(failing_rng_cb);
    const auto fail_res = lm_fail.begin_job("python", false);
    EXPECT_TRUE(!fail_res.ok);
    EXPECT_EQ(fail_res.error_code, "ERR_RANDOMNESS_FAILURE");
    EXPECT_EQ(lm_fail.state(), BrokerState::Idle);
    EXPECT_TRUE(!lm_fail.active_job().has_value());

    return true;
}

bool test_lifecycle_state_machine_and_shutdown_infra_fixes() {
    int compile_calls = 0;
    int execute_calls = 0;
    int cancel_phase_calls = 0;
    int cleanup_calls = 0;

    LifecycleCallbacks cb;
    cb.on_start_compile = [&](const std::string&, const std::string&) { ++compile_calls; };
    cb.on_start_execute = [&](const std::string&, uint32_t) { ++execute_calls; };
    cb.on_cancel_active_phase = [&](const std::string&) { ++cancel_phase_calls; };
    cb.on_start_cleanup = [&](const std::string&, bool) { ++cleanup_calls; };

    LifecycleMachine lm(cb);
    EXPECT_EQ(lm.state(), BrokerState::Idle);

    // 1. Immutable job execution overrides stored at begin_job
    ExecutionLimitOverrides overrides{3500u, 134217728ULL};
    const auto j1 = lm.begin_job("cpp", true, overrides);
    EXPECT_TRUE(j1.ok);
    EXPECT_TRUE(is_valid_broker_job_id(j1.job_id));
    EXPECT_EQ(lm.active_job()->execution_limits.deadline_ms, std::optional<uint32_t>(3500u));
    EXPECT_EQ(lm.active_job()->execution_limits.memory_bytes, std::optional<uint64_t>(134217728ULL));

    // Only one active job; foreign job id rejected
    EXPECT_TRUE(!lm.begin_job("python", false).ok);
    EXPECT_TRUE(!lm.begin_execute(kForeignJobId, 0).ok);
    EXPECT_TRUE(!lm.begin_execute(j1.job_id, 0).ok);

    // 2. Successful compilation with failed artifact verification -> infrastructure failure
    EXPECT_TRUE(lm.begin_compile(j1.job_id).ok);
    const auto comp_infra = lm.complete_compile(j1.job_id, true, false);
    EXPECT_TRUE(comp_infra.ok);
    EXPECT_EQ(comp_infra.state, BrokerState::CompileFailed);
    EXPECT_TRUE(comp_infra.infrastructure_failure);
    EXPECT_EQ(comp_infra.error_code, "ERR_ARTIFACT_VERIFICATION_FAILED");
    EXPECT_TRUE(lm.active_job()->infrastructure_failure);
    const auto exec_after_infra = lm.begin_execute(j1.job_id, 0);
    EXPECT_TRUE(!exec_after_infra.ok);
    EXPECT_EQ(exec_after_infra.error_code, "ERR_ARTIFACT_VERIFICATION_FAILED");
    EXPECT_TRUE(lm.begin_finish(j1.job_id).ok);
    EXPECT_TRUE(lm.confirm_cleanup(j1.job_id, true).ok);
    // Phase 11.1.7C.1: fatal infrastructure failure remains latched after physical cleanup succeeds
    EXPECT_EQ(lm.state(), BrokerState::CleanupFailed);
    EXPECT_TRUE(lm.is_fatal_infrastructure_failure());
    const auto blocked_after_infra = lm.begin_job("c", true);
    EXPECT_TRUE(!blocked_after_infra.ok);
    EXPECT_EQ(blocked_after_infra.error_code, "ERR_ARTIFACT_VERIFICATION_FAILED");
    const auto sd_after_infra = lm.begin_shutdown();
    EXPECT_TRUE(!sd_after_infra.ok);
    EXPECT_EQ(lm.state(), BrokerState::CleanupFailed);
    EXPECT_TRUE(!lm.is_clean_shutdown_complete());

    // 3. Ordinary compile failure returns to IDLE after cleanup, then sequential execution 0..99
    LifecycleMachine lm_ord;
    const auto j_ce = lm_ord.begin_job("c", true);
    EXPECT_TRUE(j_ce.ok);
    EXPECT_TRUE(lm_ord.begin_compile(j_ce.job_id).ok);
    const auto comp_fail = lm_ord.complete_compile(j_ce.job_id, false, false);
    EXPECT_TRUE(comp_fail.ok && !comp_fail.infrastructure_failure);
    EXPECT_EQ(comp_fail.state, BrokerState::CompileFailed);
    EXPECT_TRUE(lm_ord.begin_finish(j_ce.job_id).ok);
    EXPECT_TRUE(lm_ord.confirm_cleanup(j_ce.job_id, true).ok);
    EXPECT_EQ(lm_ord.state(), BrokerState::Idle);
    EXPECT_TRUE(!lm_ord.is_fatal_infrastructure_failure());

    const auto j2 = lm_ord.begin_job("c", true);
    EXPECT_TRUE(j2.ok);
    EXPECT_TRUE(lm_ord.begin_compile(j2.job_id).ok);
    const auto comp_ok = lm_ord.complete_compile(j2.job_id, true, true);
    EXPECT_TRUE(comp_ok.ok && !comp_ok.infrastructure_failure);
    EXPECT_EQ(lm_ord.state(), BrokerState::Compiled);
    EXPECT_TRUE(!lm_ord.begin_execute(j2.job_id, 1).ok);
    for (uint32_t idx = 0; idx <= kMaxExecutionPhaseIndex; ++idx) {
        EXPECT_TRUE(lm_ord.begin_execute(j2.job_id, idx).ok);
        EXPECT_TRUE(!lm_ord.begin_execute(j2.job_id, idx + 1).ok);
        EXPECT_TRUE(lm_ord.complete_execute(j2.job_id, idx).ok);
    }
    EXPECT_TRUE(!lm_ord.begin_execute(j2.job_id, 100).ok);
    EXPECT_TRUE(lm_ord.begin_finish(j2.job_id).ok);
    EXPECT_TRUE(lm_ord.confirm_cleanup(j2.job_id, true).ok);
    EXPECT_EQ(lm_ord.state(), BrokerState::Idle);

    // 4. Shutdown during compilation + late compile completion cannot resurrect cancelled job
    {
        int local_cancel_phase = 0;
        int local_cleanup = 0;
        LifecycleCallbacks scb;
        scb.on_cancel_active_phase = [&](const std::string&) { ++local_cancel_phase; };
        scb.on_start_cleanup = [&](const std::string&, bool) { ++local_cleanup; };
        LifecycleMachine slm(scb);
        const auto sj = slm.begin_job("cpp", true);
        EXPECT_TRUE(sj.ok);
        EXPECT_TRUE(slm.begin_compile(sj.job_id).ok);

        const auto sd = slm.begin_shutdown();
        EXPECT_TRUE(sd.ok && sd.cleanup_started);
        EXPECT_EQ(slm.state(), BrokerState::Cancelling);
        EXPECT_TRUE(slm.is_shutdown_requested());
        EXPECT_TRUE(!slm.is_clean_shutdown_complete());
        EXPECT_EQ(local_cancel_phase, 1);
        EXPECT_EQ(local_cleanup, 1);
        EXPECT_TRUE(!slm.begin_job("python", false).ok);

        // Late compile completion cannot resurrect cancelled job
        const auto late = slm.complete_compile(sj.job_id, true, true);
        EXPECT_TRUE(!late.ok);
        EXPECT_EQ(late.error_code, "ERR_JOB_CANCELLED");
        EXPECT_EQ(slm.state(), BrokerState::Cancelling);

        // Repeated shutdown during existing cleanup does not trigger duplicate cleanup
        const auto sd2 = slm.begin_shutdown();
        EXPECT_TRUE(sd2.ok && sd2.duplicate_ignored && !sd2.cleanup_started);
        EXPECT_EQ(local_cleanup, 1);

        // Only explicit cleanup confirmation completes clean shutdown
        EXPECT_TRUE(slm.confirm_cleanup(sj.job_id, true).ok);
        EXPECT_EQ(slm.state(), BrokerState::ShuttingDown);
        EXPECT_TRUE(slm.is_clean_shutdown_complete());
    }

    // 5. Shutdown during execution + late execution completion cannot resurrect cancelled job
    {
        int local_cleanup = 0;
        LifecycleCallbacks ecb;
        ecb.on_start_cleanup = [&](const std::string&, bool) { ++local_cleanup; };
        LifecycleMachine elm(ecb);
        const auto ej = elm.begin_job("python", false);
        EXPECT_TRUE(ej.ok);
        EXPECT_TRUE(elm.begin_execute(ej.job_id, 0).ok);

        const auto sd = elm.begin_shutdown();
        EXPECT_TRUE(sd.ok && sd.cleanup_started);
        EXPECT_EQ(elm.state(), BrokerState::Cancelling);
        EXPECT_TRUE(!elm.is_clean_shutdown_complete());

        const auto late_exec = elm.complete_execute(ej.job_id, 0);
        EXPECT_TRUE(!late_exec.ok);
        EXPECT_EQ(late_exec.error_code, "ERR_JOB_CANCELLED");
        EXPECT_EQ(elm.state(), BrokerState::Cancelling);

        EXPECT_TRUE(elm.confirm_cleanup(ej.job_id, true).ok);
        EXPECT_TRUE(elm.is_clean_shutdown_complete());
    }

    // 6. Shutdown during existing FINISHING does not duplicate cleanup
    {
        int local_cleanup = 0;
        LifecycleCallbacks fcb;
        fcb.on_start_cleanup = [&](const std::string&, bool) { ++local_cleanup; };
        LifecycleMachine flm(fcb);
        const auto fj = flm.begin_job("javascript", false);
        EXPECT_TRUE(flm.begin_finish(fj.job_id).ok);
        EXPECT_EQ(local_cleanup, 1);
        const auto sd = flm.begin_shutdown();
        EXPECT_TRUE(sd.ok && sd.duplicate_ignored && !sd.cleanup_started);
        EXPECT_EQ(local_cleanup, 1);
        EXPECT_EQ(flm.state(), BrokerState::Finishing);
        EXPECT_TRUE(!flm.is_clean_shutdown_complete());
        EXPECT_TRUE(flm.confirm_cleanup(fj.job_id, true).ok);
        EXPECT_TRUE(flm.is_clean_shutdown_complete());
    }

    // 7. Cleanup failure remains latched across shutdown and never reports clean shutdown success
    {
        LifecycleMachine clm;
        const auto cj = clm.begin_job("javascript", false);
        EXPECT_TRUE(clm.begin_finish(cj.job_id).ok);
        EXPECT_TRUE(clm.confirm_cleanup(cj.job_id, false, "rmdir EBUSY").ok);
        EXPECT_EQ(clm.state(), BrokerState::CleanupFailed);
        EXPECT_TRUE(clm.is_cleanup_failed());
        EXPECT_TRUE(!clm.confirm_cleanup(cj.job_id, true).ok);

        const auto sd = clm.begin_shutdown();
        EXPECT_TRUE(!sd.ok);
        EXPECT_EQ(sd.error_code, "ERR_CLEANUP_FAILED");
        EXPECT_EQ(clm.state(), BrokerState::CleanupFailed);
        EXPECT_TRUE(clm.is_cleanup_failed());
        EXPECT_TRUE(!clm.is_clean_shutdown_complete());
    }

    return true;
}

bool test_session_ownership_eviction_and_cross_channel_ordering() {
    auto seq_opt = RequestSequencer::create_trusted();
    EXPECT_TRUE(seq_opt.has_value());
    RequestSequencer seq = std::move(*seq_opt);
    const std::string sid = seq.session_id();
    const std::string src_b64 = base64_encode("print(1)");

    auto make_begin = [&](uint64_t s, const std::string& rid, const std::string& sess = "") {
        IpcRequest r;
        r.op = IpcOp::BeginJob;
        r.request_id = rid;
        r.session_id = sess.empty() ? sid : sess;
        r.seq = s;
        r.language = "python";
        r.source_base64 = src_b64;
        return r;
    };
    auto make_finish = [&](uint64_t s, const std::string& rid, const std::string& jid) {
        IpcRequest r;
        r.op = IpcOp::FinishJob;
        r.request_id = rid;
        r.session_id = sid;
        r.seq = s;
        r.job_id = jid;
        return r;
    };

    // 1. > 64 mutating ops to evict early request_id entries, then attempt replay
    uint64_t exec_seq = 1;
    for (int i = 0; i < 50; ++i) {
        const auto gen_jid = generate_broker_job_id();
        EXPECT_TRUE(gen_jid.has_value());
        EXPECT_TRUE(seq.validate_and_record(make_begin(exec_seq++, "req-b-" + std::to_string(i)), 10, ChannelRole::Execution).ok);
        seq.bind_admitted_job(*gen_jid, 10);
        EXPECT_TRUE(seq.validate_and_record(make_finish(exec_seq++, "req-f-" + std::to_string(i), *gen_jid), 10, ChannelRole::Execution).ok);
        seq.clear_active_job();
    }
    EXPECT_EQ(seq.last_execution_seq(), 100ULL);
    EXPECT_EQ(seq.recent_execution_history_size(), kRequestIdHistoryCapacity);

    // Evicted replay attempt with seq=1 fails
    auto rep_old = seq.validate_and_record(make_begin(1, "req-b-0"), 10, ChannelRole::Execution);
    EXPECT_TRUE(!rep_old.ok);
    EXPECT_EQ(rep_old.error.code, ProtocolErrorCode::StaleSequence);

    // Replay with seq=100 & fresh request_id fails
    auto rep_wm = seq.validate_and_record(make_begin(100, "req-fresh"), 10, ChannelRole::Execution);
    EXPECT_TRUE(!rep_wm.ok);
    EXPECT_EQ(rep_wm.error.code, ProtocolErrorCode::StaleSequence);

    // 2. Trusted session identity rejects arbitrary client session_id
    auto wrong_sess = seq.validate_and_record(make_begin(101, "req-bad-sess", "client-invented-session"), 10, ChannelRole::Execution);
    EXPECT_TRUE(!wrong_sess.ok);
    EXPECT_EQ(wrong_sess.error.code, ProtocolErrorCode::SessionMismatch);

    // 3. Control connection CANNOT acquire execution ownership or target another session's job
    auto ctrl_begin = seq.validate_and_record(make_begin(1, "req-ctrl-begin"), 20, ChannelRole::Control);
    EXPECT_TRUE(!ctrl_begin.ok);
    EXPECT_EQ(ctrl_begin.error.code, ProtocolErrorCode::UnauthorizedChannel);

    // Admit active job on execution connection 10
    EXPECT_TRUE(seq.validate_and_record(make_begin(101, "req-cc-1"), 10, ChannelRole::Execution).ok);
    seq.bind_admitted_job(kSampleJobId, 10);

    // Foreign job_id cannot be cancelled from control channel
    IpcRequest foreign_cancel;
    foreign_cancel.op = IpcOp::CancelJob;
    foreign_cancel.request_id = "req-foreign-cancel";
    foreign_cancel.session_id = sid;
    foreign_cancel.seq = 1;
    foreign_cancel.job_id = kForeignJobId;
    auto fc_res = seq.validate_and_record(foreign_cancel, 20, ChannelRole::Control);
    EXPECT_TRUE(!fc_res.ok);
    EXPECT_EQ(fc_res.error.code, ProtocolErrorCode::StaleJob);

    // foreign_cancel at seq=1 consumed control watermark seq=1; reusing seq=1 must fail as StaleSequence
    // 4. Cross-channel interleaving:
    // Control cancel_job arrives with ctrl_seq=2 (still independent of exec_seq=101!) BEFORE
    // an earlier outstanding execution run_phase(exec_seq=102) has been processed.
    IpcRequest ctrl_cancel;
    ctrl_cancel.op = IpcOp::CancelJob;
    ctrl_cancel.request_id = "req-ctrl-cancel-1";
    ctrl_cancel.session_id = sid;
    ctrl_cancel.seq = 1;
    ctrl_cancel.job_id = kSampleJobId;
    EXPECT_EQ(seq.validate_and_record(ctrl_cancel, 20, ChannelRole::Control).error.code, ProtocolErrorCode::StaleSequence);

    ctrl_cancel.request_id = "req-ctrl-cancel-2";
    ctrl_cancel.seq = 2;
    EXPECT_TRUE(seq.validate_and_record(ctrl_cancel, 20, ChannelRole::Control).ok);
    EXPECT_TRUE(seq.is_job_cancelled());

    // Now the delayed execution request arrives with exec_seq=102: must NOT execute or clear cancel,
    // and must advance execution watermark so 102 cannot be replayed.
    IpcRequest delayed_exec;
    delayed_exec.op = IpcOp::RunPhase;
    delayed_exec.request_id = "req-exec-delayed";
    delayed_exec.session_id = sid;
    delayed_exec.seq = 102;
    delayed_exec.job_id = kSampleJobId;
    delayed_exec.phase = RunPhaseKind::Execute;
    delayed_exec.phase_index = 0;
    auto delayed_res = seq.validate_and_record(delayed_exec, 10, ChannelRole::Execution);
    EXPECT_TRUE(!delayed_res.ok);
    EXPECT_EQ(delayed_res.error.code, ProtocolErrorCode::JobTerminating);
    EXPECT_EQ(seq.last_execution_seq(), 102ULL);
    EXPECT_TRUE(seq.is_job_cancelled());

    // 5. Execution owner disconnect requires cleanup and blocks new connection from resuming or admitting
    EXPECT_EQ(seq.on_connection_closed(10, ChannelRole::Execution), DisconnectOutcome::ExecutionOwnerDisconnected);
    EXPECT_TRUE(!seq.execution_owner_connected());
    EXPECT_TRUE(seq.disconnect_requires_cleanup());

    IpcRequest resume_req = delayed_exec;
    resume_req.request_id = "req-resume-hijack";
    resume_req.seq = 103;
    auto hijack_res = seq.validate_and_record(resume_req, 30, ChannelRole::Execution);
    EXPECT_TRUE(!hijack_res.ok);
    EXPECT_EQ(hijack_res.error.code, ProtocolErrorCode::OwnershipLost);

    auto blocked_new = seq.validate_and_record(make_begin(104, "req-new-before-clean"), 30, ChannelRole::Execution);
    EXPECT_TRUE(!blocked_new.ok);
    EXPECT_EQ(blocked_new.error.code, ProtocolErrorCode::JobAlreadyActive);

    seq.clear_active_job();
    EXPECT_TRUE(!seq.disconnect_requires_cleanup());
    EXPECT_TRUE(seq.validate_and_record(make_begin(105, "req-after-clean"), 30, ChannelRole::Execution).ok);
    seq.bind_admitted_job(kSampleJobId, 30);

    // 6. Phase 11.1.7C.1: state-rejected forward request consumes sequence number so it cannot replay later
    // a) begin_job rejected while another job is active consumes seq=106
    const auto active_rej = seq.validate_and_record(make_begin(106, "req-active-rej"), 30, ChannelRole::Execution);
    EXPECT_TRUE(!active_rej.ok);
    EXPECT_EQ(active_rej.error.code, ProtocolErrorCode::JobAlreadyActive);
    EXPECT_EQ(seq.last_execution_seq(), 106ULL);

    // b) stale-job run_phase consumes seq=107
    IpcRequest stale_rp = delayed_exec;
    stale_rp.request_id = "req-stale-rp";
    stale_rp.seq = 107;
    stale_rp.job_id = kForeignJobId;
    const auto stale_rp_res = seq.validate_and_record(stale_rp, 30, ChannelRole::Execution);
    EXPECT_TRUE(!stale_rp_res.ok);
    EXPECT_EQ(stale_rp_res.error.code, ProtocolErrorCode::StaleJob);
    EXPECT_EQ(seq.last_execution_seq(), 107ULL);

    // Finish active job at seq=108
    EXPECT_TRUE(seq.validate_and_record(make_finish(108, "req-fin-108", kSampleJobId), 30, ChannelRole::Execution).ok);
    seq.clear_active_job();

    // Replay of rejected begin_job (seq=106) and stale run_phase (seq=107) must be refused
    const auto replay_106 = seq.validate_and_record(make_begin(106, "req-active-rej"), 30, ChannelRole::Execution);
    EXPECT_TRUE(!replay_106.ok);
    EXPECT_EQ(replay_106.error.code, ProtocolErrorCode::StaleSequence);
    const auto replay_107 = seq.validate_and_record(stale_rp, 30, ChannelRole::Execution);
    EXPECT_TRUE(!replay_107.ok);
    EXPECT_EQ(replay_107.error.code, ProtocolErrorCode::StaleSequence);

    // Evict request_id history past 64 more entries and verify seq=106 still cannot replay
    uint64_t next_s = 109;
    for (int i = 0; i < 40; ++i) {
        const auto gid = generate_broker_job_id();
        EXPECT_TRUE(gid.has_value());
        EXPECT_TRUE(seq.validate_and_record(make_begin(next_s++, "req-evb-" + std::to_string(i)), 30, ChannelRole::Execution).ok);
        seq.bind_admitted_job(*gid, 30);
        EXPECT_TRUE(seq.validate_and_record(make_finish(next_s++, "req-evf-" + std::to_string(i), *gid), 30, ChannelRole::Execution).ok);
        seq.clear_active_job();
    }
    const auto evicted_replay_106 = seq.validate_and_record(make_begin(106, "req-active-rej"), 30, ChannelRole::Execution);
    EXPECT_TRUE(!evicted_replay_106.ok);
    EXPECT_EQ(evicted_replay_106.error.code, ProtocolErrorCode::StaleSequence);

    return true;
}

bool test_connection_registry_and_socket_deadlines() {
    ConnectionRegistry reg;
    EXPECT_EQ(reg.open_connection(ChannelRole::Execution, 1), IpcErrorCode::None);
    EXPECT_EQ(reg.open_connection(ChannelRole::Execution, 2), IpcErrorCode::ChannelAlreadyOccupied);
    EXPECT_EQ(reg.open_connection(ChannelRole::Control, 2), IpcErrorCode::None);
    EXPECT_EQ(reg.open_connection(ChannelRole::Control, 3), IpcErrorCode::ChannelAlreadyOccupied);
    EXPECT_EQ(reg.active_count(), 2u);
    EXPECT_TRUE(reg.has_execution_owner());
    EXPECT_EQ(reg.close_connection(2), std::optional<ChannelRole>(ChannelRole::Control));
    EXPECT_TRUE(reg.has_execution_owner());
    EXPECT_EQ(reg.close_connection(1), std::optional<ChannelRole>(ChannelRole::Execution));
    EXPECT_TRUE(!reg.has_execution_owner());

    {
        auto [a, b] = create_unix_socketpair();
        EXPECT_TRUE(a.valid() && b.valid());
        IpcFrameReader reader;
        std::string frame;
        EXPECT_EQ(reader.read_frame(a.get(), frame, 40, 40), IpcErrorCode::TimeoutInitialFrame);
    }
    {
        auto [a, b] = create_unix_socketpair();
        const uint8_t partial[2] = {0x00, 0x00};
        EXPECT_EQ(::send(b.get(), partial, 2, 0), 2);
        IpcFrameReader reader;
        std::string frame;
        EXPECT_EQ(reader.read_frame(a.get(), frame, 1000, 40), IpcErrorCode::TimeoutIncompleteFrame);
    }
    {
        auto [a, b] = create_unix_socketpair();
        const uint8_t partial[6] = {0x00, 0x00, 0x00, 0x20, '{', '"'};
        EXPECT_EQ(::send(b.get(), partial, 6, 0), 6);
        b.reset();
        IpcFrameReader reader;
        std::string frame;
        EXPECT_EQ(reader.read_frame(a.get(), frame, 1000, 1000), IpcErrorCode::TruncatedFrame);
    }
    {
        auto [a, b] = create_unix_socketpair();
        const int small_buf = 4096;
        (void)::setsockopt(b.get(), SOL_SOCKET, SO_SNDBUF, &small_buf, sizeof(small_buf));
        (void)::setsockopt(a.get(), SOL_SOCKET, SO_RCVBUF, &small_buf, sizeof(small_buf));
        std::vector<uint8_t> big_frame;
        EXPECT_TRUE(encode_frame(std::string(2097152u, 'Z'), big_frame));
        EXPECT_EQ(write_frame_with_deadline(b.get(), big_frame, 40), IpcErrorCode::TimeoutWrite);
    }

    return true;
}

int run_interop_server(const std::string& socket_path, const std::string& session_id) {
    ::unlink(socket_path.c_str());
    IpcErrorCode err = IpcErrorCode::None;
    UniqueFd listener = bind_unix_listener(socket_path, 4, &err);
    if (!listener) {
        std::cerr << "interop bind failed: " << to_string(err) << "\n";
        return 2;
    }

    std::cout << "READY " << socket_path << std::endl;

    RequestSequencer sequencer(session_id);
    LifecycleMachine lifecycle;
    uint64_t next_conn_id = 1;

    while (true) {
        UniqueFd client = accept_unix_client(listener.get(), 15000, &err);
        if (!client) {
            break;
        }

        const uint64_t conn_id = next_conn_id++;
        IpcFrameReader reader;
        bool handled_any = false;

        while (true) {
            std::string raw_json;
            IpcErrorCode read_err = reader.read_frame(client.get(), raw_json, 5000, 5000);
            if (read_err == IpcErrorCode::CleanEof || read_err != IpcErrorCode::None) {
                break;
            }
            handled_any = true;

            IpcRequest req;
            ProtocolError perr;
            IpcResponse resp;
            resp.protocol_version = kProtocolVersion;
            resp.session_id = session_id;

            if (!parse_and_validate_request(raw_json, req, perr)) {
                resp.op = IpcOp::GetStatus;
                resp.request_id = "invalid";
                resp.seq = 0;
                resp.ok = false;
                resp.error = IpcErrorPayload{to_string(perr.code), perr.message, false};
            } else {
                resp.op = req.op;
                resp.request_id = req.request_id;
                resp.seq = req.seq;

                const auto seq_res = sequencer.validate_and_record(req, conn_id, ChannelRole::Execution);
                if (!seq_res.ok) {
                    resp.ok = false;
                    resp.error = IpcErrorPayload{to_string(seq_res.error.code), seq_res.error.message, false};
                } else if (req.op == IpcOp::GetStatus) {
                    resp.ok = true;
                    resp.state = lifecycle.state();
                    resp.ready = false;
                    resp.cleanup_failed = lifecycle.is_cleanup_failed();
                    resp.active_job_id = sequencer.active_job_id();
                    resp.execution_owner_connected = sequencer.execution_owner_connected();
                    resp.control_connections = 0;
                    resp.last_mutating_seq = sequencer.last_mutating_seq();
                    if (req.query_request_id.has_value()) {
                        resp.query_request_status = "unknown";
                    }
                } else if (req.op == IpcOp::BeginJob) {
                    const bool req_compile =
                        (req.language == "c" || req.language == "cpp" || req.language == "java");
                    ExecutionLimitOverrides lim;
                    if (req.limits.has_value()) {
                        lim.deadline_ms = req.limits->deadline_ms;
                        lim.memory_bytes = req.limits->memory_bytes;
                    }
                    const auto tr = lifecycle.begin_job(req.language, req_compile, lim);
                    if (!tr.ok) {
                        resp.ok = false;
                        resp.error = IpcErrorPayload{tr.error_code, tr.error_message, false};
                    } else {
                        sequencer.bind_admitted_job(tr.job_id, conn_id);
                        resp.ok = true;
                        resp.job_id = tr.job_id;
                        resp.state = tr.state;
                        resp.requires_compile = req_compile;
                    }
                } else if (req.op == IpcOp::RunPhase) {
                    if (req.phase == RunPhaseKind::Compile) {
                        auto tr1 = lifecycle.begin_compile(req.job_id);
                        if (!tr1.ok) {
                            resp.ok = false;
                            resp.error = IpcErrorPayload{tr1.error_code, tr1.error_message, false};
                        } else {
                            auto tr2 = lifecycle.complete_compile(req.job_id, true, true);
                            resp.ok = true;
                            resp.job_id = req.job_id;
                            resp.phase = RunPhaseKind::Compile;
                            resp.state = tr2.state;
                            resp.status = "Success";
                            resp.exit_code = 0;
                            resp.stdout_base64 = "";
                            resp.stderr_base64 = "";
                            resp.output_bytes = 0;
                            resp.output_truncated = false;
                            resp.timed_out = false;
                            resp.oom_killed = false;
                            resp.duration_ms = 5;
                            resp.memory_peak_bytes = 1024;
                            resp.artifact_verified = true;
                        }
                    } else {
                        auto tr1 = lifecycle.begin_execute(req.job_id, *req.phase_index);
                        if (!tr1.ok) {
                            resp.ok = false;
                            resp.error = IpcErrorPayload{tr1.error_code, tr1.error_message, false};
                        } else {
                            auto tr2 = lifecycle.complete_execute(req.job_id, *req.phase_index);
                            resp.ok = true;
                            resp.job_id = req.job_id;
                            resp.phase = RunPhaseKind::Execute;
                            resp.phase_index = *req.phase_index;
                            resp.state = tr2.state;
                            resp.status = "Success";
                            resp.exit_code = 0;
                            resp.stdout_base64 = base64_encode(req.decoded_stdin);
                            resp.stderr_base64 = base64_encode("ok");
                            resp.output_bytes = static_cast<uint32_t>(req.decoded_stdin.size() + 2u);
                            resp.output_truncated = false;
                            resp.timed_out = false;
                            resp.oom_killed = false;
                            resp.duration_ms = 3;
                            resp.memory_peak_bytes = 2048;
                        }
                    }
                } else if (req.op == IpcOp::CancelJob) {
                    auto tr1 = lifecycle.request_cancel(req.job_id);
                    if (!tr1.ok) {
                        resp.ok = false;
                        resp.error = IpcErrorPayload{tr1.error_code, tr1.error_message, false};
                    } else {
                        auto tr2 = lifecycle.confirm_cleanup(req.job_id, true);
                        sequencer.clear_active_job();
                        resp.ok = true;
                        resp.job_id = req.job_id;
                        resp.state = tr2.state;
                        resp.cancelled = true;
                    }
                } else if (req.op == IpcOp::FinishJob) {
                    auto tr1 = lifecycle.begin_finish(req.job_id);
                    if (!tr1.ok) {
                        resp.ok = false;
                        resp.error = IpcErrorPayload{tr1.error_code, tr1.error_message, false};
                    } else {
                        auto tr2 = lifecycle.confirm_cleanup(req.job_id, true);
                        sequencer.clear_active_job();
                        resp.ok = true;
                        resp.job_id = req.job_id;
                        resp.state = tr2.state;
                        resp.cleaned_up = true;
                    }
                }
            }

            std::string resp_json;
            ProtocolError ser_err;
            if (!serialize_response(resp, resp_json, ser_err)) {
                break;
            }
            std::vector<uint8_t> frame;
            if (!encode_frame(resp_json, frame)) {
                break;
            }
            if (write_frame_with_deadline(client.get(), frame, 5000) != IpcErrorCode::None) {
                break;
            }
        }

        sequencer.on_connection_closed(conn_id, ChannelRole::Execution);
        if (handled_any) {
            break;
        }
    }

    ::unlink(socket_path.c_str());
    return 0;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc == 4 && std::string(argv[1]) == "--interop-server") {
        return run_interop_server(argv[2], argv[3]);
    }

    auto run_one = [](const char* name, bool (*fn)()) {
        ++g_tests_run;
        if (fn()) {
            std::cout << "PASS " << name << "\n";
        } else {
            ++g_tests_failed;
            std::cerr << "FAIL " << name << "\n";
        }
    };

    run_one("test_unique_fd_raii", test_unique_fd_raii);
    run_one("test_frame_zero_and_oversized_before_alloc", test_frame_zero_and_oversized_before_alloc);
    run_one("test_frame_fragmented_coalesced_and_truncated", test_frame_fragmented_coalesced_and_truncated);
    run_one("test_valid_fixtures_all_operations", test_valid_fixtures_all_operations);
    run_one("test_schema_rejections_and_phase_b1_contracts", test_schema_rejections_and_phase_b1_contracts);
    run_one("test_base64_and_binary_roundtrip", test_base64_and_binary_roundtrip);
    run_one("test_max_sized_fixtures_within_4mib", test_max_sized_fixtures_within_4mib);
    run_one("test_broker_job_id_generation_and_rng_failure", test_broker_job_id_generation_and_rng_failure);
    run_one("test_lifecycle_state_machine_and_shutdown_infra_fixes", test_lifecycle_state_machine_and_shutdown_infra_fixes);
    run_one("test_session_ownership_eviction_and_cross_channel_ordering", test_session_ownership_eviction_and_cross_channel_ordering);
    run_one("test_connection_registry_and_socket_deadlines", test_connection_registry_and_socket_deadlines);

    std::cout << "SUMMARY: " << (g_tests_run - g_tests_failed) << "/" << g_tests_run << " passed\n";
    return g_tests_failed == 0 ? 0 : 1;
}
