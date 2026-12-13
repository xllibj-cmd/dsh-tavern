#ifndef DSH_PROBE_NATIVE_PROBE_H
#define DSH_PROBE_NATIVE_PROBE_H

#include <string>

namespace dsh_probe {
// Reports only native execution on the current platform, not Node or device readiness.
// root must already exist. Only a newly created mkstemp file is read or removed.
// Cleanup is directory-fd-relative and checks dev/inode without following links.
// POSIX has no atomic compare-and-unlink: callers must serialize namespace edits
// during that final check/unlink window; detected replacements are preserved.
std::string RunNativeProbe(const std::string& root);
}

#endif
