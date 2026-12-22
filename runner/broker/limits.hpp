#ifndef ONLINEJUDGE_BROKER_LIMITS_HPP
#define ONLINEJUDGE_BROKER_LIMITS_HPP

#include "protocol.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace oj::broker {

enum class ResourceProfileKind {
    AzureSmall = 0,
    Standard,
};

struct PhaseResourceLimits {
    uint64_t memory_bytes = 0;
    uint32_t pids_max = 0;
    uint32_t cpu_ms_per_sec = 0;
    uint32_t rlimit_as_mb = 0;
    uint32_t rlimit_fsize_mb = 0;
    uint32_t rlimit_stack_mb = 0;
    uint32_t deadline_ms = 0;
    uint32_t nsjail_time_limit_sec = 0;
};

struct AggregateCgroupLimits {
    uint64_t memory_max_bytes = 0;
    uint64_t memory_swap_max_bytes = 0;
    uint32_t pids_max = 0;
};

struct SliceCgroupLimits {
    uint64_t memory_high_bytes = 0;
    uint64_t memory_max_bytes = 0;
    uint64_t memory_swap_max_bytes = 0;
    uint32_t pids_max = 0;
    uint64_t cpu_quota_us = 0;
    uint64_t cpu_period_us = 0;
};

struct NativeLanguageSpec {
    std::string language;
    std::string source_filename;
    bool requires_compile = false;
    std::string toolchain_primary_bin;
    std::vector<std::string> compile_command;
    std::vector<std::string> expected_build_artifacts;
    std::vector<std::string> execute_command;
    std::string execute_build_mode;  // "ro" or "none"
    std::string seccomp_exec_policy;
    std::string seccomp_compile_policy;
};

struct AzureSmallProfile {
    AggregateCgroupLimits aggregate_cgroup;
    SliceCgroupLimits slice_cgroup;
    PhaseResourceLimits compile_limits;
};

const char* to_string(ResourceProfileKind profile) noexcept;

/**
 * Resolves profile name strictly. For production broker admission,
 * only "azure-small" is supported; "standard" is rejected as non-production.
 */
std::optional<ResourceProfileKind> parse_resource_profile(std::string_view name) noexcept;

bool is_production_supported_profile(ResourceProfileKind profile) noexcept;

const AzureSmallProfile& azure_small_profile() noexcept;

std::optional<PhaseResourceLimits> execution_ceiling_for_language(
    ResourceProfileKind profile,
    std::string_view language);

std::optional<NativeLanguageSpec> language_spec_for_profile(
    ResourceProfileKind profile,
    std::string_view language);

/**
 * Resolves effective execution limits under azure-small by clamping any caller-provided
 * deadline_ms / memory_bytes overrides against the language's verified ceiling.
 * Returns false on unsupported profile, unsupported language, or invalid zero/overflow overrides.
 */
bool resolve_effective_execution_limits(
    std::string_view profile_name,
    std::string_view language,
    const ExecutionLimitOverrides& overrides,
    PhaseResourceLimits& out_limits,
    std::string& err_code,
    std::string& err_msg);

/**
 * Resolves broker-owned compilation limits (caller overrides cannot apply to compile).
 */
bool resolve_compile_limits(
    std::string_view profile_name,
    std::string_view language,
    PhaseResourceLimits& out_limits,
    std::string& err_code,
    std::string& err_msg);

}  // namespace oj::broker

#endif  // ONLINEJUDGE_BROKER_LIMITS_HPP
