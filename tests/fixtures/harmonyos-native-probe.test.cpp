#include "native_probe.h"

#include <cerrno>
#include <cstring>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <iostream>
#include <pthread.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

#ifdef DSH_TEST_THREAD_SHIMS
namespace {
std::string mode;
std::string probeRoot;
std::string createdPath;
bool replaced = false;

void Require(bool ok) {
    if (!ok) {
        std::cerr << "replacement fixture: " << std::strerror(errno) << '\n';
        std::exit(3);
    }
}

void CallerFile(const std::string& path) {
    const int fd = open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL, 0600);
    Require(fd != -1);
    constexpr char value[] = "caller replacement: preserve me";
    Require(write(fd, value, sizeof(value) - 1) == static_cast<ssize_t>(sizeof(value) - 1));
    Require(close(fd) == 0);
}
}

extern "C" int ProbeTestMkstemp(char* pattern) {
    const int fd = mkstemp(pattern);
    if (fd != -1) createdPath = pattern;
    return fd;
}

extern "C" ssize_t ProbeTestRead(int fd, void* buffer, size_t length) {
    const ssize_t count = read(fd, buffer, length);
    if (count <= 0 || replaced || mode.find("replace-") != 0) return count;
    replaced = true;
    if (mode == "replace-file" || mode == "replace-file-symlink") {
        Require(rename(createdPath.c_str(), (createdPath + ".original").c_str()) == 0);
        if (mode == "replace-file") CallerFile(createdPath);
        else {
            CallerFile(createdPath + ".caller");
            Require(symlink((createdPath + ".caller").c_str(), createdPath.c_str()) == 0);
        }
    } else if (mode == "replace-root" || mode == "replace-root-symlink") {
        const std::string basename = createdPath.substr(createdPath.find_last_of('/') + 1);
        Require(rename(probeRoot.c_str(), (probeRoot + ".original").c_str()) == 0);
        if (mode == "replace-root") {
            Require(mkdir(probeRoot.c_str(), 0700) == 0);
            CallerFile(probeRoot + "/" + basename);
        } else {
            Require(mkdir((probeRoot + ".outside").c_str(), 0700) == 0);
            CallerFile(probeRoot + ".outside/" + basename);
            Require(symlink((probeRoot + ".outside").c_str(), probeRoot.c_str()) == 0);
        }
    }
    return count;
}

extern "C" int ProbeTestPthreadCreate(pthread_t* thread, const pthread_attr_t* attr,
                                    void* (*start)(void*), void* arg) {
    if (mode == "create-error") {
        errno = EDOM; // pthread errors are return values, not errno.
        return EAGAIN;
    }
    return pthread_create(thread, attr, start, arg);
}

extern "C" int ProbeTestPthreadJoin(pthread_t thread, void** result) {
    if (mode == "join-error") {
        errno = EDOM;
        return EDEADLK;
    }
    return pthread_join(thread, result);
}
#endif

int main(int argc, char** argv) {
    if (argc < 2) return 2;
    if (argc > 2 && std::string(argv[2]) == "error-codes") {
        std::cout << "{\"create\":" << EAGAIN << ",\"join\":" << EDEADLK
                  << ",\"createMessage\":\"" << std::strerror(EAGAIN)
                  << "\",\"joinMessage\":\"" << std::strerror(EDEADLK) << "\"}\n";
        return 0;
    }
#ifdef DSH_TEST_THREAD_SHIMS
    if (argc > 2) mode = argv[2];
    probeRoot = argv[1];
#endif
    std::string root = argv[1];
    if (argc > 2 && std::string(argv[2]) == "nul-root") root += std::string("\0tail", 5);
    std::cout << dsh_probe::RunNativeProbe(root) << '\n';
}
