#include "native_probe.h"

#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <memory>
#include <pthread.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace dsh_probe {
namespace {

struct Stage {
    int errorCode;
    std::string message;
};

Stage Failure(const std::string& operation, int code) {
    return {code, operation + ": " + std::strerror(code)};
}

// Keep valid UTF-8 intact, and escape invalid bytes as well as JSON control bytes.
std::string JsonString(const std::string& value) {
    static constexpr char hex[] = "0123456789abcdef";
    std::string out = "\"";
    for (std::size_t i = 0; i < value.size();) {
        const auto c = static_cast<unsigned char>(value[i]);
        if (c == '"' || c == '\\') {
            out += '\\';
            out += static_cast<char>(c);
            ++i;
        } else if (c >= 0x20 && c < 0x80) {
            out += static_cast<char>(c);
            ++i;
        } else {
            const std::size_t count = c >= 0xc2 && c <= 0xdf ? 2 :
                c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
            bool valid = count != 0 && i + count <= value.size();
            for (std::size_t j = 1; valid && j < count; ++j) {
                const auto next = static_cast<unsigned char>(value[i + j]);
                valid = next >= 0x80 && next <= 0xbf;
            }
            if (valid) {
                const auto next = static_cast<unsigned char>(value[i + 1]);
                valid = !(c == 0xe0 && next < 0xa0) && !(c == 0xed && next >= 0xa0) &&
                    !(c == 0xf0 && next < 0x90) && !(c == 0xf4 && next >= 0x90);
            }
            if (valid) {
                out.append(value, i, count);
                i += count;
            } else {
                out += "\\u00";
                out += hex[c >> 4];
                out += hex[c & 0x0f];
                ++i;
            }
        }
    }
    return out + '"';
}

std::string StageJson(const Stage& stage) {
#if defined(__OHOS__)
    constexpr char scope[] = "native-ohos";
#else
    constexpr char scope[] = "native-host";
#endif
    return "{\"status\":" + JsonString(stage.errorCode == 0 ? "passed" : "failed") +
        ",\"errorCode\":" + std::to_string(stage.errorCode) +
        ",\"message\":" + JsonString(stage.message) +
        ",\"platformScope\":" + JsonString(scope) + "}";
}

struct ThreadState {
    std::atomic<bool> handshake{false};
};

void* ThreadEntry(void* argument) {
    std::unique_ptr<std::shared_ptr<ThreadState>> state(
        static_cast<std::shared_ptr<ThreadState>*>(argument));
    (*state)->handshake.store(true, std::memory_order_release);
    return nullptr;
}

Stage ProbeThread() {
    auto state = std::make_shared<ThreadState>();
    // Heap ownership keeps the worker state valid even if pthread_join fails.
    auto* argument = new std::shared_ptr<ThreadState>(state);
    pthread_t thread;
    const int createCode = pthread_create(&thread, nullptr, ThreadEntry, argument);
    if (createCode != 0) {
        delete argument;
        return Failure("nativeThread pthread_create", createCode);
    }
    const int joinCode = pthread_join(thread, nullptr);
    if (joinCode != 0) {
        // Best-effort resource release; never overwrite the original join error.
        pthread_detach(thread);
        return Failure("nativeThread pthread_join", joinCode);
    }
    if (!state->handshake.load(std::memory_order_acquire)) {
        return Failure("nativeThread handshake", EIO);
    }
    return {0, "nativeThread pthread_create/join atomic handshake passed"};
}

Stage FileRoundtrip(int fd) {
    static constexpr char payload[] = "DSH native probe file roundtrip v1\n";
    constexpr std::size_t length = sizeof(payload) - 1;
    std::size_t written = 0;
    while (written < length) {
        const ssize_t count = write(fd, payload + written, length - written);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return Failure("nativeFile write", count < 0 ? errno : EIO);
        written += static_cast<std::size_t>(count);
    }
    off_t offset;
    do {
        offset = lseek(fd, 0, SEEK_SET);
    } while (offset == -1 && errno == EINTR);
    if (offset == -1) return Failure("nativeFile lseek", errno);
    char buffer[length] = {};
    std::size_t received = 0;
    while (received < length) {
        const ssize_t count = read(fd, buffer + received, length - received);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return Failure("nativeFile read", count < 0 ? errno : EIO);
        received += static_cast<std::size_t>(count);
    }
    if (std::memcmp(buffer, payload, length) != 0) return Failure("nativeFile compare", EIO);
    return {0, "nativeFile mkstemp/write/lseek/read/compare/close/unlink passed"};
}

bool SameIdentity(const struct stat& left, const struct stat& right) {
    return left.st_dev == right.st_dev && left.st_ino == right.st_ino;
}

void RecordFailure(Stage& result, const Stage& failure) {
    if (result.errorCode == 0) result = failure;
    else result.message += "; " + failure.message;
}

Stage ProbeFile(const std::string& root) {
    const std::string rootOperation = "nativeFile root " + root;
    if (root.empty() || root.find('\0') != std::string::npos) {
        return Failure(rootOperation, EINVAL);
    }
    struct stat info {};
    if (stat(root.c_str(), &info) != 0) return Failure(rootOperation + " stat", errno);
    if (!S_ISDIR(info.st_mode)) return Failure(rootOperation + " not a directory", ENOTDIR);

    // Keep a stable directory reference: root may be renamed or replaced later.
    const int directoryFd = open(root.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (directoryFd == -1) return Failure(rootOperation + " open directory", errno);
    struct stat directoryInfo {};
    if (fstat(directoryFd, &directoryInfo) != 0) {
        const int code = errno;
        close(directoryFd);
        return Failure(rootOperation + " fstat directory", code);
    }
    if (!SameIdentity(info, directoryInfo)) {
        close(directoryFd);
        return Failure(rootOperation + " identity changed before creation", ESTALE);
    }

    const std::string pattern = root + (root.back() == '/' ? "" : "/") +
        "dsh-native-probe-XXXXXX";
    std::vector<char> filename(pattern.begin(), pattern.end());
    filename.push_back('\0');
    const int fd = mkstemp(filename.data());
    if (fd == -1) {
        const int code = errno;
        close(directoryFd);
        return Failure("nativeFile mkstemp root " + root, code);
    }
    const std::string fullName(filename.data());
    const std::string basename = fullName.substr(fullName.find_last_of('/') + 1);
    struct stat createdInfo {};
    struct stat namedInfo {};
    Stage result{0, ""};
    const bool haveIdentity = fstat(fd, &createdInfo) == 0;
    if (!haveIdentity) result = Failure("nativeFile fstat created file", errno);
    else if (fstatat(directoryFd, basename.c_str(), &namedInfo, AT_SYMLINK_NOFOLLOW) != 0) {
        result = Failure("nativeFile creation identity lookup", errno);
    } else if (!S_ISREG(namedInfo.st_mode) || !SameIdentity(createdInfo, namedInfo)) {
        result = Failure("nativeFile creation identity changed", ESTALE);
    } else result = FileRoundtrip(fd);

    struct stat currentRoot {};
    if (stat(root.c_str(), &currentRoot) != 0) {
        RecordFailure(result, Failure("nativeFile root identity lookup", errno));
    } else if (!SameIdentity(directoryInfo, currentRoot)) {
        RecordFailure(result, Failure("nativeFile root identity changed", ESTALE));
    }

    // Keep fd open until cleanup, preventing its inode from being recycled.
    // No path-based unlink, no symlink following, and no deletion on mismatch.
    // This check/unlink pair still requires callers to serialize namespace edits.
    if (haveIdentity) {
        if (fstatat(directoryFd, basename.c_str(), &namedInfo, AT_SYMLINK_NOFOLLOW) != 0) {
            RecordFailure(result, Failure("nativeFile cleanup identity lookup", errno));
        } else if (!S_ISREG(namedInfo.st_mode) || !SameIdentity(createdInfo, namedInfo)) {
            RecordFailure(result, Failure("nativeFile cleanup identity changed; replacement preserved", ESTALE));
        } else if (unlinkat(directoryFd, basename.c_str(), 0) != 0) {
            RecordFailure(result, Failure("nativeFile unlinkat", errno));
        }
    }
    // Always close both descriptors. Do not retry close on EINTR: a descriptor
    // may already have been closed and reused by another thread.
    if (close(fd) != 0) {
        RecordFailure(result, Failure("nativeFile close", errno));
    }
    if (close(directoryFd) != 0) {
        RecordFailure(result, Failure("nativeFile close directory", errno));
    }
    return result;
}

} // namespace

std::string RunNativeProbe(const std::string& root) {
    const Stage thread = ProbeThread();
    const Stage file = ProbeFile(root);
    return "{\"nativeThread\":" + StageJson(thread) + ",\"nativeFile\":" + StageJson(file) + "}";
}

} // namespace dsh_probe
