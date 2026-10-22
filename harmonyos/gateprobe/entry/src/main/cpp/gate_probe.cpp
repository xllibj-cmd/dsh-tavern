#include "gate_probe.h"

#include <AbilityKit/native_child_process.h>
#include <cerrno>
#include <chrono>
#include <cstring>
#include <iomanip>
#include <poll.h>
#include <sstream>
#include <string>
#include <sys/socket.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>

namespace dsh_probe {
namespace {

std::string Escape(const std::string& value) {
    std::ostringstream out;
    for (unsigned char c : value) {
        if (c == '"' || c == '\\') out << "\\" << static_cast<char>(c);
        else if (c >= 0x20 && c < 0x7f) out << static_cast<char>(c);
        else out << "\\u" << std::hex << std::setw(4) << std::setfill('0')
                << static_cast<int>(c) << std::dec;
    }
    return out.str();
}

bool WriteAll(int fd, const char* data, size_t length) {
    size_t offset = 0;
    while (offset < length) {
        const ssize_t count = write(fd, data + offset, length - offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        offset += static_cast<size_t>(count);
    }
    return true;
}

bool ReadExact(int fd, char* data, size_t length, int timeoutMs) {
    size_t offset = 0;
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (offset < length) {
        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now()).count();
        if (remaining <= 0) return false;
        pollfd descriptor{fd, POLLIN, 0};
        const int ready = poll(&descriptor, 1, static_cast<int>(remaining));
        if (ready < 0 && errno == EINTR) continue;
        if (ready <= 0) return false;
        const ssize_t count = read(fd, data + offset, length - offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        offset += static_cast<size_t>(count);
    }
    return true;
}

bool WriteFrame(int fd, const std::string& value) {
    if (value.size() > 1024 * 1024) return false;
    uint32_t length = static_cast<uint32_t>(value.size());
    char header[4]{
        static_cast<char>((length >> 24) & 255), static_cast<char>((length >> 16) & 255),
        static_cast<char>((length >> 8) & 255), static_cast<char>(length & 255)
    };
    return WriteAll(fd, header, sizeof(header)) && WriteAll(fd, value.data(), value.size());
}

bool ReadFrame(int fd, std::string& value, int timeoutMs) {
    char header[4];
    if (!ReadExact(fd, header, sizeof(header), timeoutMs)) return false;
    const uint32_t length = (static_cast<unsigned char>(header[0]) << 24) |
        (static_cast<unsigned char>(header[1]) << 16) |
        (static_cast<unsigned char>(header[2]) << 8) | static_cast<unsigned char>(header[3]);
    if (length > 1024 * 1024) return false;
    value.resize(length);
    return length == 0 || ReadExact(fd, value.data(), value.size(), timeoutMs);
}

std::string WaitStatus(pid_t pid) {
    if (pid <= 0) return "invalid-pid";
    for (int attempt = 0; attempt < 100; ++attempt) {
        int status = 0;
        const pid_t result = waitpid(pid, &status, WNOHANG);
        if (result == pid) return WIFEXITED(status) ?
            "exit=" + std::to_string(WEXITSTATUS(status)) :
            "signal=" + std::to_string(WTERMSIG(status));
        if (result < 0 && errno == ECHILD) return "runtime-managed-or-reaped";
        if (result < 0) return "waitpid-error=" + std::to_string(errno);
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    return "timeout";
}

std::string Quote(const std::string& value) {
    return "\"" + Escape(value) + "\"";
}

std::string Failed(const std::string& stage, const std::string& error = "") {
    return R"json({"status":"failed","stage":)json" + Quote(stage) +
        (error.empty() ? "" : "," + Quote("error") + ":" + Quote(error)) + "}";
}

} // namespace

std::string RunChildProcessProbe(const std::string& root) {
    if (root.empty()) return Failed("validate-root", "EMPTY_ROOT");
    // API 26 gate: this is the authoritative caller-level capability check. Commercial
    // HarmonyOS devices may disable native child processes for third-party callers.
    if (!OH_Ability_IsNativeChildProcessSupported()) {
        return R"json({"status":"failed","stage":"supported-check","supported":false,"errorCodeHint":16010004})json";
    }
    int sockets[2]{-1, -1};
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) != 0)
        return Failed("socketpair", std::strerror(errno));

    Ability_ChildProcessConfigs* configs = OH_Ability_CreateChildProcessConfigs();
    if (configs == nullptr) {
        close(sockets[0]); close(sockets[1]);
        return Failed("configs", "ALLOC_FAILED");
    }
    OH_Ability_ChildProcessConfigs_SetIsolationMode(configs, NCP_ISOLATION_MODE_NORMAL);
    OH_Ability_ChildProcessConfigs_SetProcessName(configs, "dsh_gate_child");

    NativeChildProcess_Fd descriptor;
    descriptor.fdName = const_cast<char*>("gatePipe");
    descriptor.fd = sockets[1];
    descriptor.next = nullptr;
    NativeChildProcess_Args arguments{};
    arguments.entryParams = const_cast<char*>("dsh-harmony-gate-v1");
    arguments.fdList.head = &descriptor;

    pid_t pid = -1;
    const int started = OH_Ability_StartNativeChildProcessWithConfigs(
        "libdsh_gate_child.so:GateChildMain", arguments, configs, &pid);
    close(sockets[1]);
    OH_Ability_DestroyChildProcessConfigs(configs);
    if (started != NCP_NO_ERROR) {
        close(sockets[0]);
        return R"json({"status":"failed","stage":"start","supported":true,"errorCode":)json" +
            std::to_string(started) + "}";
    }

    const std::string request = R"json({"kind":"dsh-harmony-gate","root":)json" +
        Quote(root) + R"json(,"parentPid":)json" + std::to_string(getpid()) + "}";
    std::string response;
    std::string failure;
    if (!WriteFrame(sockets[0], request)) failure = "request-write";
    else if (!ReadFrame(sockets[0], response, 10000)) failure = "response-read";
    const std::string wait = WaitStatus(pid);
    close(sockets[0]);

    const bool passed = failure.empty() &&
        response.find(R"json("status":"passed")json") != std::string::npos;
    return R"json({"status":)json" + Quote(passed ? "passed" : "failed") +
        R"json(,"supported":true)json" +
        R"json(,"stage":)json" + Quote(failure.empty() ? "complete" : failure) +
        R"json(,"parentPid":)json" + std::to_string(getpid()) +
        R"json(,"childPid":)json" + std::to_string(pid) +
        R"json(,"wait":)json" + Quote(wait) + R"json(,"response":)json" +
        (response.empty() ? "null" : response) + "}";
}

} // namespace dsh_probe
