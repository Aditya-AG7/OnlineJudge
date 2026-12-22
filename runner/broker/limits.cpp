#include "limits.hpp"

#include <algorithm>

namespace oj::broker {

namespace {

uint32_t compute_nsjail_time_limit(uint32_t deadline_ms) noexcept {
    if (deadline_ms == 0) {
        return 1u;
    }
    const uint32_t ceil_sec = (deadline_ms + 999u) / 1000u;
    return ceil_sec < 1u ? 1u : ceil_sec;
}

}  // namespace

const char* to_string(ResourceProfileKind profile) noexcept {
    switch (profile) {
        case ResourceProfileKind::AzureSmall: return "azure-small";
        case ResourceProfileKind::Standard: return "standard";
    }
    return "unknown";
}

std::optional<ResourceProfileKind> parse_resource_profile(std::string_view name) noexcept {
    if (name == "azure-small") return ResourceProfileKind::AzureSmall;
    if (name == "standard") return ResourceProfileKind::Standard;
    return std::nullopt;
}

bool is_production_supported_profile(ResourceProfileKind profile) noexcept {
    return profile == ResourceProfileKind::AzureSmall;
}

const AzureSmallProfile& azure_small_profile() noexcept {
    static const AzureSmallProfile kProfile{
        AggregateCgroupLimits{
            335544320ULL,  // 320 MiB
            0ULL,
            64u,
        },
        SliceCgroupLimits{
            402653184ULL,  // 384 MiB
            469762048ULL,  // 448 MiB
            0ULL,
            128u,
            125000ULL,
            100000ULL,
        },
        PhaseResourceLimits{
            301989888ULL,  // 288 MiB
            32u,
            1000u,
            4096u,
            64u,
            64u,
            15000u,
            15u,
        },
    };
    return kProfile;
}

std::optional<PhaseResourceLimits> execution_ceiling_for_language(
    ResourceProfileKind profile,
    std::string_view language) {
    if (profile != ResourceProfileKind::AzureSmall) {
        return std::nullopt;
    }
    if (language == "c" || language == "cpp") {
        return PhaseResourceLimits{134217728ULL, 1u, 1000u, 256u, 16u, 64u, 5000u, 5u};
    }
    if (language == "python") {
        return PhaseResourceLimits{268435456ULL, 5u, 1000u, 512u, 16u, 64u, 5000u, 5u};
    }
    if (language == "javascript") {
        return PhaseResourceLimits{268435456ULL, 30u, 1000u, 4096u, 16u, 64u, 5000u, 5u};
    }
    if (language == "java") {
        return PhaseResourceLimits{301989888ULL, 30u, 1000u, 4096u, 16u, 64u, 10000u, 10u};
    }
    return std::nullopt;
}

std::optional<NativeLanguageSpec> language_spec_for_profile(
    ResourceProfileKind profile,
    std::string_view language) {
    if (profile != ResourceProfileKind::AzureSmall) {
        return std::nullopt;
    }
    if (language == "c") {
        return NativeLanguageSpec{
            "c",
            "main.c",
            true,
            "gcc",
            {"/opt/toolchain/bin/gcc", "-O2", "-std=c11", "/sandbox/src/main.c", "-lm", "-o", "/sandbox/build/main"},
            {"main"},
            {"/sandbox/build/main"},
            "ro",
            "runner/config/seccomp/c.kafel",
            "runner/config/seccomp/compile.kafel",
        };
    }
    if (language == "cpp") {
        return NativeLanguageSpec{
            "cpp",
            "main.cpp",
            true,
            "g++",
            {"/opt/toolchain/bin/g++", "-O2", "-std=c++17", "/sandbox/src/main.cpp", "-o", "/sandbox/build/main"},
            {"main"},
            {"/sandbox/build/main"},
            "ro",
            "runner/config/seccomp/cpp.kafel",
            "runner/config/seccomp/compile.kafel",
        };
    }
    if (language == "python") {
        return NativeLanguageSpec{
            "python",
            "main.py",
            false,
            "python3",
            {},
            {},
            {"/opt/toolchain/bin/python3", "/sandbox/src/main.py"},
            "none",
            "runner/config/seccomp/python.kafel",
            "",
        };
    }
    if (language == "javascript") {
        return NativeLanguageSpec{
            "javascript",
            "main.js",
            false,
            "node",
            {},
            {},
            {"/opt/toolchain/bin/node", "/sandbox/src/main.js"},
            "none",
            "runner/config/seccomp/javascript.kafel",
            "",
        };
    }
    if (language == "java") {
        return NativeLanguageSpec{
            "java",
            "Main.java",
            true,
            "javac",
            {
                "/opt/toolchain/bin/javac",
                "-J-Xmx192m",
                "-J-Xms32m",
                "-J-XX:ActiveProcessorCount=1",
                "-d",
                "/sandbox/build",
                "/sandbox/src/Main.java",
            },
            {"Main.class"},
            {
                "/opt/toolchain/bin/java",
                "-Xmx192m",
                "-Xms32m",
                "-XX:ActiveProcessorCount=1",
                "-Djava.io.tmpdir=/sandbox/tmp",
                "-cp",
                "/sandbox/build",
                "Main",
            },
            "ro",
            "runner/config/seccomp/java.kafel",
            "runner/config/seccomp/compile.kafel",
        };
    }
    return std::nullopt;
}

bool resolve_effective_execution_limits(
    std::string_view profile_name,
    std::string_view language,
    const ExecutionLimitOverrides& overrides,
    PhaseResourceLimits& out_limits,
    std::string& err_code,
    std::string& err_msg) {
    out_limits = PhaseResourceLimits{};
    const auto profile = parse_resource_profile(profile_name);
    if (!profile.has_value() || !is_production_supported_profile(*profile)) {
        err_code = "ERR_UNSUPPORTED_PROFILE";
        err_msg = "Unsupported or non-production resource profile (only azure-small is supported)";
        return false;
    }

    const auto ceiling = execution_ceiling_for_language(*profile, language);
    if (!ceiling.has_value()) {
        err_code = "ERR_UNSUPPORTED_LANGUAGE";
        err_msg = "Unsupported language for azure-small execution profile";
        return false;
    }

    PhaseResourceLimits resolved = *ceiling;

    if (overrides.deadline_ms.has_value()) {
        if (*overrides.deadline_ms == 0 || *overrides.deadline_ms > kMaxDeadlineOverrideMs) {
            err_code = "ERR_OUT_OF_RANGE_INTEGER";
            err_msg = "Execution deadline_ms override out of valid wire bounds (1..10000)";
            return false;
        }
        resolved.deadline_ms = std::min(resolved.deadline_ms, *overrides.deadline_ms);
    }

    if (overrides.memory_bytes.has_value()) {
        if (*overrides.memory_bytes == 0 || *overrides.memory_bytes > kMaxMemoryOverrideBytes) {
            err_code = "ERR_OUT_OF_RANGE_INTEGER";
            err_msg = "Execution memory_bytes override out of valid wire bounds (1..301989888)";
            return false;
        }
        resolved.memory_bytes = std::min(resolved.memory_bytes, *overrides.memory_bytes);
    }

    resolved.nsjail_time_limit_sec = compute_nsjail_time_limit(resolved.deadline_ms);
    out_limits = resolved;
    return true;
}

bool resolve_compile_limits(
    std::string_view profile_name,
    std::string_view language,
    PhaseResourceLimits& out_limits,
    std::string& err_code,
    std::string& err_msg) {
    out_limits = PhaseResourceLimits{};
    const auto profile = parse_resource_profile(profile_name);
    if (!profile.has_value() || !is_production_supported_profile(*profile)) {
        err_code = "ERR_UNSUPPORTED_PROFILE";
        err_msg = "Unsupported or non-production resource profile (only azure-small is supported)";
        return false;
    }

    const auto spec = language_spec_for_profile(*profile, language);
    if (!spec.has_value()) {
        err_code = "ERR_UNSUPPORTED_LANGUAGE";
        err_msg = "Unsupported language for compilation profile";
        return false;
    }
    if (!spec->requires_compile) {
        err_code = "ERR_INTERPRETED_CANNOT_COMPILE";
        err_msg = "Interpreted languages do not have a compilation phase";
        return false;
    }

    out_limits = azure_small_profile().compile_limits;
    return true;
}

}  // namespace oj::broker
