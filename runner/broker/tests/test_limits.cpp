#include "../limits.hpp"

#include <iostream>
#include <string>

namespace {

using namespace oj::broker;

int g_tests_run = 0;
int g_tests_failed = 0;

#define EXPECT_TRUE(cond)                                                                      \
    do {                                                                                       \
        if (!(cond)) {                                                                         \
            std::cerr << "FAIL " << __func__ << ":" << __LINE__ << " (" << #cond << ")\n";    \
            return false;                                                                      \
        }                                                                                      \
    } while (0)

#define EXPECT_EQ(a, b)                                                                        \
    do {                                                                                       \
        const auto& _va = (a);                                                                 \
        const auto& _vb = (b);                                                                 \
        if (!(_va == _vb)) {                                                                   \
            std::cerr << "FAIL " << __func__ << ":" << __LINE__ << " (" << #a << " != " << #b \
                      << ")\n";                                                                \
            return false;                                                                      \
        }                                                                                      \
    } while (0)

bool test_azure_small_ceilings_and_compile_contract() {
    const auto& prof = azure_small_profile();
    EXPECT_EQ(prof.aggregate_cgroup.memory_max_bytes, 335544320ULL);
    EXPECT_EQ(prof.aggregate_cgroup.memory_swap_max_bytes, 0ULL);
    EXPECT_EQ(prof.aggregate_cgroup.pids_max, 64u);

    EXPECT_EQ(prof.slice_cgroup.memory_high_bytes, 402653184ULL);
    EXPECT_EQ(prof.slice_cgroup.memory_max_bytes, 469762048ULL);
    EXPECT_EQ(prof.slice_cgroup.memory_swap_max_bytes, 0ULL);
    EXPECT_EQ(prof.slice_cgroup.pids_max, 128u);
    EXPECT_EQ(prof.slice_cgroup.cpu_quota_us, 125000ULL);
    EXPECT_EQ(prof.slice_cgroup.cpu_period_us, 100000ULL);

    EXPECT_EQ(prof.compile_limits.memory_bytes, 301989888ULL);
    EXPECT_EQ(prof.compile_limits.pids_max, 32u);
    EXPECT_EQ(prof.compile_limits.deadline_ms, 15000u);
    EXPECT_EQ(prof.compile_limits.rlimit_as_mb, 4096u);
    EXPECT_EQ(prof.compile_limits.rlimit_fsize_mb, 64u);
    EXPECT_EQ(prof.compile_limits.rlimit_stack_mb, 64u);

    const auto c = execution_ceiling_for_language(ResourceProfileKind::AzureSmall, "c");
    const auto cpp = execution_ceiling_for_language(ResourceProfileKind::AzureSmall, "cpp");
    const auto py = execution_ceiling_for_language(ResourceProfileKind::AzureSmall, "python");
    const auto js = execution_ceiling_for_language(ResourceProfileKind::AzureSmall, "javascript");
    const auto java = execution_ceiling_for_language(ResourceProfileKind::AzureSmall, "java");
    EXPECT_TRUE(c.has_value() && cpp.has_value() && py.has_value() && js.has_value() && java.has_value());

    EXPECT_EQ(c->memory_bytes, 134217728ULL);
    EXPECT_EQ(c->pids_max, 1u);
    EXPECT_EQ(c->deadline_ms, 5000u);
    EXPECT_EQ(c->rlimit_as_mb, 256u);

    EXPECT_EQ(cpp->memory_bytes, 134217728ULL);
    EXPECT_EQ(cpp->pids_max, 1u);
    EXPECT_EQ(cpp->deadline_ms, 5000u);
    EXPECT_EQ(cpp->rlimit_as_mb, 256u);

    EXPECT_EQ(py->memory_bytes, 268435456ULL);
    EXPECT_EQ(py->pids_max, 5u);
    EXPECT_EQ(py->deadline_ms, 5000u);
    EXPECT_EQ(py->rlimit_as_mb, 512u);

    EXPECT_EQ(js->memory_bytes, 268435456ULL);
    EXPECT_EQ(js->pids_max, 30u);
    EXPECT_EQ(js->deadline_ms, 5000u);
    EXPECT_EQ(js->rlimit_as_mb, 4096u);

    EXPECT_EQ(java->memory_bytes, 301989888ULL);
    EXPECT_EQ(java->pids_max, 30u);
    EXPECT_EQ(java->deadline_ms, 10000u);
    EXPECT_EQ(java->rlimit_as_mb, 4096u);

    const auto java_spec = language_spec_for_profile(ResourceProfileKind::AzureSmall, "java");
    EXPECT_TRUE(java_spec.has_value());
    EXPECT_EQ(java_spec->source_filename, "Main.java");
    EXPECT_EQ(java_spec->compile_command[1], "-J-Xmx192m");
    EXPECT_EQ(java_spec->compile_command[2], "-J-Xms32m");
    EXPECT_EQ(java_spec->compile_command[3], "-J-XX:ActiveProcessorCount=1");
    EXPECT_EQ(java_spec->execute_command[1], "-Xmx192m");
    EXPECT_EQ(java_spec->execute_command[2], "-Xms32m");
    EXPECT_EQ(java_spec->execute_command[3], "-XX:ActiveProcessorCount=1");

    return true;
}

bool test_override_clamping_and_fail_closed_profiles() {
    PhaseResourceLimits out;
    std::string ec, em;

    // Clamping: wire override allows up to 288 MiB / 10000 ms, clamped down to C++ 128 MiB / 5000 ms
    ExecutionLimitOverrides high_ov;
    high_ov.memory_bytes = 301989888ULL;
    high_ov.deadline_ms = 10000u;
    EXPECT_TRUE(resolve_effective_execution_limits("azure-small", "cpp", high_ov, out, ec, em));
    EXPECT_EQ(out.memory_bytes, 134217728ULL);
    EXPECT_EQ(out.deadline_ms, 5000u);
    EXPECT_EQ(out.nsjail_time_limit_sec, 5u);
    EXPECT_EQ(out.pids_max, 1u);

    // Lower override honored within ceiling; sub-second deadline rounds ceil to >= 1s for nsjail
    ExecutionLimitOverrides low_ov;
    low_ov.memory_bytes = 67108864ULL;
    low_ov.deadline_ms = 1500u;
    EXPECT_TRUE(resolve_effective_execution_limits("azure-small", "java", low_ov, out, ec, em));
    EXPECT_EQ(out.memory_bytes, 67108864ULL);
    EXPECT_EQ(out.deadline_ms, 1500u);
    EXPECT_EQ(out.nsjail_time_limit_sec, 2u);

    // standard & unknown profiles must fail closed for broker admission
    EXPECT_TRUE(!resolve_effective_execution_limits("standard", "cpp", {}, out, ec, em));
    EXPECT_EQ(ec, "ERR_UNSUPPORTED_PROFILE");
    EXPECT_TRUE(!resolve_effective_execution_limits("custom-large", "cpp", {}, out, ec, em));
    EXPECT_EQ(ec, "ERR_UNSUPPORTED_PROFILE");

    // Compile resolution rejects interpreted languages & non-azure-small profiles
    EXPECT_TRUE(!resolve_compile_limits("azure-small", "python", out, ec, em));
    EXPECT_EQ(ec, "ERR_INTERPRETED_CANNOT_COMPILE");
    EXPECT_TRUE(resolve_compile_limits("azure-small", "java", out, ec, em));
    EXPECT_EQ(out.memory_bytes, 301989888ULL);
    EXPECT_EQ(out.pids_max, 32u);
    EXPECT_EQ(out.deadline_ms, 15000u);

    return true;
}

int dump_parity_json() {
    const auto& p = azure_small_profile();
    std::cout << "{";
    std::cout << "\"aggregate\":{\"memoryMaxBytes\":" << p.aggregate_cgroup.memory_max_bytes
              << ",\"memorySwapMaxBytes\":" << p.aggregate_cgroup.memory_swap_max_bytes
              << ",\"pidsMax\":" << p.aggregate_cgroup.pids_max << "},";
    std::cout << "\"slice\":{\"memoryHighBytes\":" << p.slice_cgroup.memory_high_bytes
              << ",\"memoryMaxBytes\":" << p.slice_cgroup.memory_max_bytes
              << ",\"memorySwapMaxBytes\":" << p.slice_cgroup.memory_swap_max_bytes
              << ",\"pidsMax\":" << p.slice_cgroup.pids_max
              << ",\"cpuMax\":\"" << p.slice_cgroup.cpu_quota_us << " " << p.slice_cgroup.cpu_period_us << "\"},";
    std::cout << "\"compile\":{\"memoryBytes\":" << p.compile_limits.memory_bytes
              << ",\"pidsMax\":" << p.compile_limits.pids_max
              << ",\"cpuMsPerSec\":" << p.compile_limits.cpu_ms_per_sec
              << ",\"rlimitAsMb\":" << p.compile_limits.rlimit_as_mb
              << ",\"rlimitFsizeMb\":" << p.compile_limits.rlimit_fsize_mb
              << ",\"rlimitStackMb\":" << p.compile_limits.rlimit_stack_mb
              << ",\"deadlineMs\":" << p.compile_limits.deadline_ms << "},";
    std::cout << "\"languages\":{";
    const char* langs[] = {"c", "cpp", "python", "javascript", "java"};
    for (int i = 0; i < 5; ++i) {
        if (i > 0) std::cout << ",";
        const auto lim = *execution_ceiling_for_language(ResourceProfileKind::AzureSmall, langs[i]);
        const auto spec = *language_spec_for_profile(ResourceProfileKind::AzureSmall, langs[i]);
        std::cout << "\"" << langs[i] << "\":{";
        std::cout << "\"sourceFilename\":\"" << spec.source_filename << "\","
                  << "\"requiresCompile\":" << (spec.requires_compile ? "true" : "false") << ","
                  << "\"executeBuildMode\":\"" << spec.execute_build_mode << "\","
                  << "\"limits\":{\"memoryBytes\":" << lim.memory_bytes
                  << ",\"pidsMax\":" << lim.pids_max
                  << ",\"cpuMsPerSec\":" << lim.cpu_ms_per_sec
                  << ",\"rlimitAsMb\":" << lim.rlimit_as_mb
                  << ",\"rlimitFsizeMb\":" << lim.rlimit_fsize_mb
                  << ",\"rlimitStackMb\":" << lim.rlimit_stack_mb
                  << ",\"deadlineMs\":" << lim.deadline_ms << "},"
                  << "\"compileCommand\":[";
        for (size_t j = 0; j < spec.compile_command.size(); ++j) {
            if (j > 0) std::cout << ",";
            std::cout << "\"" << spec.compile_command[j] << "\"";
        }
        std::cout << "],\"executeCommand\":[";
        for (size_t j = 0; j < spec.execute_command.size(); ++j) {
            if (j > 0) std::cout << ",";
            std::cout << "\"" << spec.execute_command[j] << "\"";
        }
        std::cout << "]}";
    }
    std::cout << "}}\n";
    return 0;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc == 2 && std::string(argv[1]) == "--dump-parity-json") {
        return dump_parity_json();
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

    run_one("test_azure_small_ceilings_and_compile_contract", test_azure_small_ceilings_and_compile_contract);
    run_one("test_override_clamping_and_fail_closed_profiles", test_override_clamping_and_fail_closed_profiles);

    std::cout << "SUMMARY: " << (g_tests_run - g_tests_failed) << "/" << g_tests_run << " passed\n";
    return g_tests_failed == 0 ? 0 : 1;
}
