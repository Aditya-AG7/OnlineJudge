CXX ?= g++
CXX_FUZZ ?= clang++
AR ?= ar

WARN_FLAGS := -std=c++17 -Wall -Wextra -Werror
REL_CXXFLAGS := $(WARN_FLAGS) -O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2 -fPIE -I.
REL_LDFLAGS := -pie -Wl,-z,relro,-z,now

ASAN_CXXFLAGS := $(WARN_FLAGS) -O1 -g -fno-omit-frame-pointer -fsanitize=address,undefined -fno-sanitize-recover=all -I.
ASAN_LDFLAGS := -fsanitize=address,undefined -fno-sanitize-recover=all

FUZZ_CXXFLAGS := $(WARN_FLAGS) -O2 -g -fno-omit-frame-pointer -fsanitize=fuzzer,address,undefined -fno-sanitize-recover=all -I.
FUZZ_LDFLAGS := -fsanitize=fuzzer,address,undefined -fno-sanitize-recover=all

FUZZ_SECONDS ?= 10

CORE_SRCS := ipc.cpp protocol.cpp lifecycle.cpp state.cpp filesystem.cpp release.cpp workspace.cpp limits.cpp cgroups.cpp process.cpp sandbox.cpp server.cpp
CORE_HDRS := unique_fd.hpp ipc.hpp protocol.hpp lifecycle.hpp state.hpp filesystem.hpp release.hpp workspace.hpp limits.hpp cgroups.hpp process.hpp sandbox.hpp server.hpp third_party/nlohmann/json.hpp

REL_DIR := build/release
ASAN_DIR := build/asan
FUZZ_DIR := build/fuzz

REL_OBJS := $(patsubst %.cpp,$(REL_DIR)/%.o,$(CORE_SRCS))
REL_LIB := $(REL_DIR)/liboj_broker.a
REL_BIN := $(REL_DIR)/oj-broker
REL_TEST_BIN := $(REL_DIR)/broker_test
REL_STATE_TEST_BIN := $(REL_DIR)/test_state
REL_FS_TEST_BIN := $(REL_DIR)/test_filesystem
REL_REL_TEST_BIN := $(REL_DIR)/test_release
REL_WS_TEST_BIN := $(REL_DIR)/test_workspace
REL_LIM_TEST_BIN := $(REL_DIR)/test_limits
REL_CG_TEST_BIN := $(REL_DIR)/test_cgroups
REL_PROC_TEST_BIN := $(REL_DIR)/test_process
REL_SBX_TEST_BIN := $(REL_DIR)/test_sandbox
REL_SRV_TEST_BIN := $(REL_DIR)/test_server

ASAN_TEST_BIN := $(ASAN_DIR)/broker_test
ASAN_STATE_TEST_BIN := $(ASAN_DIR)/test_state
ASAN_FS_TEST_BIN := $(ASAN_DIR)/test_filesystem
ASAN_REL_TEST_BIN := $(ASAN_DIR)/test_release
ASAN_WS_TEST_BIN := $(ASAN_DIR)/test_workspace
ASAN_LIM_TEST_BIN := $(ASAN_DIR)/test_limits
ASAN_CG_TEST_BIN := $(ASAN_DIR)/test_cgroups
ASAN_PROC_TEST_BIN := $(ASAN_DIR)/test_process
ASAN_SBX_TEST_BIN := $(ASAN_DIR)/test_sandbox
ASAN_SRV_TEST_BIN := $(ASAN_DIR)/test_server

FUZZ_BIN := $(FUZZ_DIR)/fuzz_protocol
FUZZ_CORPUS_DIR := $(FUZZ_DIR)/corpus

.PHONY: all release test asan fuzz verify-deps clean

all: release

release: $(REL_LIB) $(REL_BIN) $(REL_TEST_BIN) $(REL_STATE_TEST_BIN) $(REL_FS_TEST_BIN) $(REL_REL_TEST_BIN) $(REL_WS_TEST_BIN) $(REL_LIM_TEST_BIN) $(REL_CG_TEST_BIN) $(REL_PROC_TEST_BIN) $(REL_SBX_TEST_BIN) $(REL_SRV_TEST_BIN)

$(REL_DIR)/%.o: %.cpp $(CORE_HDRS)
	@mkdir -p $(dir $@)
	$(CXX) $(REL_CXXFLAGS) -c $< -o $@

$(REL_DIR)/tests/%.o: tests/%.cpp $(CORE_HDRS)
	@mkdir -p $(dir $@)
	$(CXX) $(REL_CXXFLAGS) -c $< -o $@

$(REL_LIB): $(REL_OBJS)
	$(AR) rcs $@ $^

$(REL_BIN): $(REL_DIR)/main.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_TEST_BIN): $(REL_DIR)/tests/test_broker_unit.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_STATE_TEST_BIN): $(REL_DIR)/tests/test_state.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_FS_TEST_BIN): $(REL_DIR)/tests/test_filesystem.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_REL_TEST_BIN): $(REL_DIR)/tests/test_release.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_WS_TEST_BIN): $(REL_DIR)/tests/test_workspace.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_LIM_TEST_BIN): $(REL_DIR)/tests/test_limits.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_CG_TEST_BIN): $(REL_DIR)/tests/test_cgroups.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_PROC_TEST_BIN): $(REL_DIR)/tests/test_process.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_SBX_TEST_BIN): $(REL_DIR)/tests/test_sandbox.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

$(REL_SRV_TEST_BIN): $(REL_DIR)/tests/test_server.o $(REL_LIB)
	$(CXX) $(REL_CXXFLAGS) $^ -o $@ $(REL_LDFLAGS)

test: release
	./$(REL_TEST_BIN)
	./$(REL_STATE_TEST_BIN)
	./$(REL_FS_TEST_BIN)
	./$(REL_REL_TEST_BIN)
	./$(REL_WS_TEST_BIN)
	./$(REL_LIM_TEST_BIN)
	./$(REL_CG_TEST_BIN)
	./$(REL_PROC_TEST_BIN)
	./$(REL_SBX_TEST_BIN)
	./$(REL_SRV_TEST_BIN)

asan: $(ASAN_TEST_BIN) $(ASAN_STATE_TEST_BIN) $(ASAN_FS_TEST_BIN) $(ASAN_REL_TEST_BIN) $(ASAN_WS_TEST_BIN) $(ASAN_LIM_TEST_BIN) $(ASAN_CG_TEST_BIN) $(ASAN_PROC_TEST_BIN) $(ASAN_SBX_TEST_BIN) $(ASAN_SRV_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_STATE_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_FS_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_REL_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_WS_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_LIM_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_CG_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_PROC_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_SBX_TEST_BIN)
	ASAN_OPTIONS=detect_leaks=1:strict_string_checks=1 UBSAN_OPTIONS=print_stacktrace=1 ./$(ASAN_SRV_TEST_BIN)

$(ASAN_TEST_BIN): $(CORE_SRCS) tests/test_broker_unit.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_broker_unit.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_STATE_TEST_BIN): $(CORE_SRCS) tests/test_state.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_state.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_FS_TEST_BIN): $(CORE_SRCS) tests/test_filesystem.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_filesystem.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_REL_TEST_BIN): $(CORE_SRCS) tests/test_release.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_release.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_WS_TEST_BIN): $(CORE_SRCS) tests/test_workspace.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_workspace.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_LIM_TEST_BIN): $(CORE_SRCS) tests/test_limits.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_limits.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_CG_TEST_BIN): $(CORE_SRCS) tests/test_cgroups.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_cgroups.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_PROC_TEST_BIN): $(CORE_SRCS) tests/test_process.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_process.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_SBX_TEST_BIN): $(CORE_SRCS) tests/test_sandbox.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_sandbox.cpp -o $@ $(ASAN_LDFLAGS)

$(ASAN_SRV_TEST_BIN): $(CORE_SRCS) tests/test_server.cpp $(CORE_HDRS)
	@mkdir -p $(ASAN_DIR)
	$(CXX) $(ASAN_CXXFLAGS) $(CORE_SRCS) tests/test_server.cpp -o $@ $(ASAN_LDFLAGS)

$(FUZZ_BIN): $(CORE_SRCS) tests/fuzz_protocol.cpp $(CORE_HDRS)
	@mkdir -p $(FUZZ_DIR)
	$(CXX_FUZZ) $(FUZZ_CXXFLAGS) $(CORE_SRCS) tests/fuzz_protocol.cpp -o $@ $(ASAN_LDFLAGS)

fuzz: $(FUZZ_BIN)
	@mkdir -p $(FUZZ_CORPUS_DIR)
	./$(FUZZ_BIN) $(FUZZ_CORPUS_DIR) -max_total_time=$(FUZZ_SECONDS) -max_len=65536 -print_final_stats=1

verify-deps:
	cd third_party/nlohmann && sha256sum -c SHA256SUMS

clean:
	rm -rf build
