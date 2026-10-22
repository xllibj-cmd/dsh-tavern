#include <AbilityKit/native_child_process.h>

#include <cerrno>
#include <cstdint>
#include <cstring>
#include <string>
#include <unistd.h>

namespace {

bool WriteAll(int fd, const char* data, std::size_t length) {
    std::size_t offset = 0;
    while (offset < length) {
        const ssize_t count = write(fd, data + offset, length - offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        offset += static_cast<std::size_t>(count);
    }
    return true;
}

bool ReadExact(int fd, char* data, std::size_t length) {
    std::size_t offset = 0;
    while (offset < length) {
        const ssize_t count = read(fd, data + offset, length - offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return false;
        offset += static_cast<std::size_t>(count);
    }
    return true;
}

bool WriteFrame(int fd, const std::string& value) {
    const std::uint32_t length = static_cast<std::uint32_t>(value.size());
    const char header[4]{
        static_cast<char>((length >> 24) & 255), static_cast<char>((length >> 16) & 255),
        static_cast<char>((length >> 8) & 255), static_cast<char>(length & 255)
    };
    return WriteAll(fd, header, sizeof(header)) && WriteAll(fd, value.data(), value.size());
}

bool ReadFrame(int fd, std::string& value) {
    char header[4];
    if (!ReadExact(fd, header, sizeof(header))) return false;
    const std::uint32_t length = (static_cast<unsigned char>(header[0]) << 24) |
        (static_cast<unsigned char>(header[1]) << 16) |
        (static_cast<unsigned char>(header[2]) << 8) | static_cast<unsigned char>(header[3]);
    if (length > 1024 * 1024) return false;
    value.resize(length);
    return length == 0 || ReadExact(fd, value.data(), value.size());
}

int NamedFd(const NativeChildProcess_FdList& list, const char* wanted) {
    for (auto* item = list.head; item != nullptr; item = item->next) {
        if (item->fdName != nullptr && std::strcmp(item->fdName, wanted) == 0) return item->fd;
    }
    return -1;
}

} // namespace

extern "C" __attribute__((visibility("default")))
void GateChildMain(NativeChildProcess_Args args) {
    const int fd = NamedFd(args.fdList, "gatePipe");
    std::string response;
    if (fd < 0) {
        response = R"json({"status":"failed","error":"GATE_PIPE_MISSING"})json";
    } else {
        std::string request;
        if (ReadFrame(fd, request)) {
            response = R"json({"status":"passed","childPid":)json" +
                std::to_string(getpid()) + R"json(,"request":)json" + request + "}";
        } else {
            response = R"json({"status":"failed","error":"FRAME_READ_FAILED"})json";
        }
    }
    if (fd >= 0) WriteFrame(fd, response);
}
