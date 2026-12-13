// Keep Node headers in this compilation unit, separate from Harmony NAPI.
#include "node.h"
#include "node_version.h"
#include "uv.h"
#include "runtime_bridge.h"
#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <fstream>
#include <memory>
#include <mutex>
#include <pthread.h>
#include <string>
#include <stdexcept>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace dsh_probe {
namespace {
struct State {
    std::mutex mutex;
    std::mutex environmentMutex;
    bool everStarted = false;
    std::atomic<bool> stopRequested{false};
    node::Environment* environment = nullptr;
    std::string state = "not-started", stage = "pending", message = "尚未验证";
    std::string root, script, logPath, statusPath, nativeReport;
};
State state;

// Declared after setup in RunNodeBody, so revocation also runs before setup's
// destructor on a C++ exception. StopNode holds this same lock while using env.
class PublishedEnvironment {
public:
    explicit PublishedEnvironment(node::Environment* environment) {
        std::lock_guard<std::mutex> lock(state.environmentMutex);
        state.environment = environment;
    }
    ~PublishedEnvironment() {
        std::lock_guard<std::mutex> lock(state.environmentMutex);
        state.environment = nullptr;
    }
    PublishedEnvironment(const PublishedEnvironment&) = delete;
    PublishedEnvironment& operator=(const PublishedEnvironment&) = delete;
};

std::string Quote(const std::string& value) {
    const char* hex = "0123456789abcdef";
    std::string output = "\"";
    for (unsigned char c : value) {
        if (c == '"' || c == '\\') { output += '\\'; output += c; }
        else if (c < 32) { output += "\\u00"; output += hex[c >> 4]; output += hex[c & 15]; }
        else output += c;
    }
    return output + '"';
}

std::string ReadBounded(const std::string& path) {
    if (path.empty()) return "";
    std::ifstream input(path, std::ios::binary);
    std::string result(65536, '\0');
    input.read(result.data(), result.size());
    result.resize(static_cast<size_t>(input.gcount()));
    return result;
}

void Record(const std::string& phase, const std::string& message, const std::string& mode = "") {
    std::string logPath;
    {
        std::lock_guard<std::mutex> lock(state.mutex);
        state.stage = phase;
        state.message = message;
        if (!mode.empty()) {
            // A racing stop must not be overwritten by the JS-loaded transition.
            state.state = mode == "running" && state.stopRequested.load() ? "stopping" : mode;
        }
        logPath = state.logPath;
    }
    if (!logPath.empty()) {
        const int fd = open(logPath.c_str(), O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
        if (fd >= 0) {
            const std::string line = "[" + phase + "] " + message + "\n";
            size_t offset = 0;
            while (offset < line.size()) {
                const ssize_t size = write(fd, line.data() + offset, line.size() - offset);
                if (size < 0 && errno == EINTR) continue;
                if (size <= 0) break;
                offset += static_cast<size_t>(size);
            }
            close(fd);
        }
    }
}

std::string UvResult(int code) {
    return "code=" + std::to_string(code) + " " + (code == 0 ? "OK" : uv_strerror(code));
}

using Handshake = std::shared_ptr<std::atomic<bool>>;
void ThreadHandshake(void* data) {
    // The callback owns its copy even if the launching thread cannot join it.
    std::unique_ptr<Handshake> argument(static_cast<Handshake*>(data));
    (*argument)->store(true);
}

void RunNodeBody() {
    std::string root, script, logPath;
    {
        std::lock_guard<std::mutex> lock(state.mutex);
        root = state.root; script = state.script; logPath = state.logPath;
    }
    setenv("UV_USE_IO_URING", "0", 1);
    setenv("DSH_HOST_ROOT", root.c_str(), 1);
    // A fresh run directory prevents an old status from appearing as success.
    setenv("DSH_HOST_STATUS_PATH", (root + "/node-status.json").c_str(), 1);
    const auto parentSlash = root.find_last_of('/');
    if (parentSlash != std::string::npos && parentSlash > 0) {
        const std::string homeRoot = root.substr(0, parentSlash) + "/dsh-home-harmony-v3";
        const std::string tmpRoot = homeRoot + "/tmp";
        const std::string wsRoot = homeRoot + "/workspace";
        const std::string agentsRoot = homeRoot + "/.agents";
        mkdir(homeRoot.c_str(), 0700);
        mkdir(tmpRoot.c_str(), 0700);
        mkdir(wsRoot.c_str(), 0700);
        mkdir(agentsRoot.c_str(), 0700);
        setenv("HOME", homeRoot.c_str(), 1);
        setenv("AGENTS_HOME", agentsRoot.c_str(), 1);
        setenv("TMPDIR", tmpRoot.c_str(), 1);
        setenv("TEMP", tmpRoot.c_str(), 1);
        setenv("TMP", tmpRoot.c_str(), 1);
        setenv("USER", "harmony", 0);
        chdir(wsRoot.c_str());
    }
    // Capture stderr diagnostics, not SIGABRT. Node/V8 fatal assertions may
    // still terminate this independent probe application; C++ catch and the
    // process.exit handler below do not isolate native aborts.
    if (!freopen(logPath.c_str(), "a", stderr)) {
        Record("stderr", "stderr capture failed: " + std::to_string(errno), "failed");
        return;
    }
    setvbuf(stderr, nullptr, _IONBF, 0);

    auto handshake = std::make_shared<std::atomic<bool>>(false);
    auto* argument = new Handshake(handshake);
    uv_thread_t probeThread;
    int code = uv_thread_create(&probeThread, ThreadHandshake, argument);
    if (code != 0) delete argument; // No callback owns it when creation fails.
    Record("uv_thread_create", UvResult(code), code == 0 ? "" : "failed");
    if (code != 0) return;
    code = uv_thread_join(&probeThread);
    Record("uv_thread_join", UvResult(code), code == 0 ? "" : "failed");
    if (code != 0) {
        // OHOS uv_thread_t is pthread_t. Best effort only; retain the join error.
        const int detachCode = pthread_detach(probeThread);
        if (detachCode != 0) Record("uv_thread_detach", "code=" + std::to_string(detachCode));
        return;
    }
    if (!handshake->load()) {
        Record("uv_thread_handshake", UvResult(UV_EIO), "failed");
        return;
    }
    uv_loop_t loop;
    code = uv_loop_init(&loop);
    Record("uv_loop_init", UvResult(code));
    if (code != 0) { Record("uv_loop_init", "事件循环初始化失败", "failed"); return; }
    code = uv_loop_close(&loop);
    if (code != 0) { Record("uv_loop_close", UvResult(code), "failed"); return; }
    if (state.stopRequested.load()) return;

    Record("node-init", "初始化真实 OHOS Node，线程预检已通过；服务尚未验证");
    // This pinned OHOS libnode only boots in jitless mode: with JIT enabled it dies at V8 init
    // with "Check failed: 12 == (*__errno_location())" (TLS errno self-check) on the target
    // device. Jitless removes WebAssembly, so undici/fetch is unavailable; remote HTTP must go
    // through the classic node:https stack instead.
    // Explicitly approved for this isolated validation bundle only. Cordis uses
    // the pinned JS loader; no OHOS system permission or sandbox is changed.
    auto initialization = node::InitializeOncePerProcess({"node", "--jitless", "--expose-internals", script}, {
        node::ProcessInitializationFlags::kNoInitializeV8,
        node::ProcessInitializationFlags::kNoInitializeNodeV8Platform,
        node::ProcessInitializationFlags::kNoDefaultSignalHandling,
        node::ProcessInitializationFlags::kNoStdioInitialization,
        node::ProcessInitializationFlags::kDisableNodeOptionsEnv,
        node::ProcessInitializationFlags::kNoParseGlobalDebugVariables,
        node::ProcessInitializationFlags::kNoAdjustResourceLimits
    });
    for (const auto& error : initialization->errors()) Record("node-init", error);
    if (initialization->early_return() || initialization->exit_code() != 0) {
        Record("node-init", "exit=" + std::to_string(initialization->exit_code()), "failed");
        return;
    }
    const long cpus = sysconf(_SC_NPROCESSORS_ONLN);
    const int poolSize = cpus > 2 ? (cpus > 4 ? 4 : static_cast<int>(cpus)) : 2;
    auto platform = node::MultiIsolatePlatform::Create(poolSize);
    v8::V8::InitializePlatform(platform.get());
    if (!v8::V8::Initialize()) { Record("v8-init", "V8 initialization failed", "failed"); return; }
    std::vector<std::string> errors;
    {
        auto setup = node::CommonEnvironmentSetup::Create(platform.get(), &errors,
            initialization->args(), initialization->exec_args(), node::EnvironmentFlags::kNoFlags);
        if (!setup) {
            for (const auto& error : errors) Record("node-environment", error, "failed");
            Record("node-environment", "环境创建失败", "failed");
        } else {
            auto* isolate = setup->isolate();
            v8::Locker locker(isolate);
            v8::Isolate::Scope isolateScope(isolate);
            v8::HandleScope handleScope(isolate);
            v8::Context::Scope contextScope(setup->context());
            auto* environment = setup->env();
            node::SetProcessExitHandler(environment, [](node::Environment* env, int exitCode) {
                Record("node-exit", "exit=" + std::to_string(exitCode), exitCode == 0 ? "" : "failed");
                node::Stop(env); // Do not let process.exit() terminate the host application.
            });
            PublishedEnvironment publication(environment);
            if (state.stopRequested.load()) node::Stop(environment);
            else {
                const std::string startup =
                    "const { createRequire } = require('node:module');"
                    "const entry = " + Quote(script) + ";"
                    "const mod = createRequire(entry)(entry);"
                    "mod.startHost({root:process.env.DSH_HOST_ROOT,"
                    "statusPath:process.env.DSH_HOST_STATUS_PATH})"
                    ".then(p=>{globalThis.__dshProbe=p;})"
                    ".catch(e=>{console.error(JSON.stringify({stage:e.stage||'startup',error:e.message}));process.exitCode=1;});";
                Record("node-script", "开始执行宿主启动脚本；等待兼容自检与 DSH 就绪");
                if (node::LoadEnvironment(environment, startup.c_str()).IsEmpty()) {
                    if (!state.stopRequested.load() || !isolate->IsExecutionTerminating())
                        Record("node-script", "JS 加载失败，详见 stderr", "failed");
                } else {
                    // Running means JS loaded; readiness is decided by node-status.json.
                    Record("node-script", "JS 已加载；宿主就绪以实写报告为准", "running");
                    const int exitCode = node::SpinEventLoop(environment).FromMaybe(1);
                    bool failed;
                    { std::lock_guard<std::mutex> lock(state.mutex); failed = state.state == "failed"; }
                    if (!failed) Record("node-loop-exit", "exit=" + std::to_string(exitCode),
                        state.stopRequested.load() || exitCode == 0 ? "" : "failed");
                }
            }
        }
    }
    v8::V8::Dispose();
    v8::V8::DisposePlatform();
    node::TearDownOncePerProcess();
}

void* RunNode(void*) {
    try {
        RunNodeBody();
    } catch (const std::exception& error) {
        Record("native-exception", error.what(), "failed");
    } catch (...) {
        Record("native-exception", "未知 C++ 异常（不含原生 abort）", "failed");
    }
    // All normal/early-return paths, including stop during initialization, reach
    // this point only after the body's setup and publication guards are gone.
    bool failed;
    { std::lock_guard<std::mutex> lock(state.mutex); failed = state.state == "failed"; }
    if (!failed) Record("node-stopped", state.stopRequested.load() ? "停止清理已完成" : "Node 运行已结束", "stopped");
    return nullptr;
}
} // namespace

void RememberNativeReport(const std::string& report) {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.nativeReport = report;
}

std::string GetStatus() {
    std::lock_guard<std::mutex> lock(state.mutex);
    const std::string nodeStatus = ReadBounded(state.statusPath);
    const bool includeLog = state.state == "failed" || state.state == "stopped";
    return "{\"state\":" + Quote(state.state) + ",\"stage\":" + Quote(state.stage) + ",\"message\":" + Quote(state.message) +
        ",\"versions\":{\"node\":" + Quote(NODE_VERSION) + ",\"v8\":" + Quote(v8::V8::GetVersion()) +
        ",\"uv\":" + Quote(uv_version_string()) + "},\"nativeReport\":" + Quote(state.nativeReport) + ",\"nodeStatus\":" + Quote(nodeStatus) +
        ",\"log\":" + Quote(includeLog ? ReadBounded(state.logPath) : "") + "}";
}

std::string StartNode(const std::string& root, const std::string& script) {
    if (root.empty() || root.find('\0') != std::string::npos || script.find('\0') != std::string::npos)
        throw std::runtime_error("INVALID_PROBE_PATH");
    std::unique_ptr<char, decltype(&free)> canonicalRoot(realpath(root.c_str(), nullptr), free);
    std::unique_ptr<char, decltype(&free)> canonicalScript(realpath(script.c_str(), nullptr), free);
    struct stat info {};
    if (!canonicalRoot || !canonicalScript || stat(canonicalRoot.get(), &info) != 0 || !S_ISDIR(info.st_mode) ||
        std::string(canonicalScript.get()) != std::string(canonicalRoot.get()) + "/boot-server.cjs" ||
        lstat(script.c_str(), &info) != 0 || !S_ISREG(info.st_mode)) throw std::runtime_error("INVALID_PROBE_PATH");
    std::string rootPath = canonicalRoot.get(), scriptPath = canonicalScript.get();
    std::string logPath = rootPath + "/native.log", statusPath = rootPath + "/node-status.json";
    {
        std::lock_guard<std::mutex> lock(state.mutex);
        if (state.everStarted) throw std::runtime_error("NODE_ALREADY_ATTEMPTED: 请关闭并重新打开验证应用");
        // Validation must finish before any candidate path becomes observable.
        if (lstat(statusPath.c_str(), &info) == 0 || errno != ENOENT) throw std::runtime_error("FRESH_STATUS_REQUIRED");
        const int fd = open(logPath.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
        if (fd < 0) throw std::runtime_error("FRESH_LOG_REQUIRED: " + std::to_string(errno));
        close(fd);
        // No-throw swaps avoid partially publishing paths on allocation failure.
        state.root.swap(rootPath); state.script.swap(scriptPath);
        state.logPath.swap(logPath); state.statusPath.swap(statusPath);
        state.stopRequested.store(false);
        state.everStarted = true;
        state.state = "starting";
    }
    Record("native-launch", "启动独立探针；仅监听 127.0.0.1，未验证鸿蒙兼容性");
    pthread_t thread;
    const int code = pthread_create(&thread, nullptr, RunNode, nullptr);
    if (code != 0) Record("embed-pthread-create", "code=" + std::to_string(code) + " " + strerror(code), "failed");
    else {
        const int detachCode = pthread_detach(thread);
        if (detachCode != 0) Record("embed-pthread-detach", "code=" + std::to_string(detachCode));
    }
    return GetStatus();
}

std::string StopNode() {
    {
        std::lock_guard<std::mutex> lock(state.mutex);
        // Stopping an idle bridge is a no-op, not cancellation of a future run.
        if (state.everStarted) {
            state.stopRequested.store(true);
            if (state.state == "starting" || state.state == "running") {
                state.state = "stopping";
                state.stage = "stop-requested";
                state.message = "已请求停止，等待清理完成";
            }
        }
    }
    {
        std::lock_guard<std::mutex> lock(state.environmentMutex);
        if (state.environment) node::Stop(state.environment);
    }
    return GetStatus();
}
} // namespace dsh_probe
