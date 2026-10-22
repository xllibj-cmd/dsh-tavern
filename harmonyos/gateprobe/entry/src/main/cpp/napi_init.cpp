#include "napi/native_api.h"
#include "native_probe.h"
#include "runtime_bridge.h"
#include "gate_probe.h"
#include <stdexcept>
#include <string>
#include <vector>

namespace {
std::vector<std::string> Arguments(napi_env env, napi_callback_info info, size_t expected) {
    napi_value args[2];
    size_t count = expected;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != expected)
        throw std::runtime_error("INVALID_ARGUMENT_COUNT");
    std::vector<std::string> output;
    for (size_t i = 0; i < count; i++) {
        size_t length = 0;
        if (napi_get_value_string_utf8(env, args[i], nullptr, 0, &length) != napi_ok || length > 16384)
            throw std::runtime_error("INVALID_PATH_ARGUMENT");
        std::string value(length + 1, '\0');
        if (napi_get_value_string_utf8(env, args[i], value.data(), value.size(), &length) != napi_ok)
            throw std::runtime_error("INVALID_PATH_ARGUMENT");
        value.resize(length);
        output.push_back(value);
    }
    return output;
}

template<typename Function>
napi_value Call(napi_env env, Function operation) {
    try {
        const std::string result = operation();
        napi_value value;
        if (napi_create_string_utf8(env, result.data(), result.size(), &value) != napi_ok)
            throw std::runtime_error("RESULT_CONVERSION_FAILED");
        return value;
    } catch (const std::exception& error) { napi_throw_error(env, nullptr, error.what()); return nullptr; }
}

napi_value NativeProbe(napi_env env, napi_callback_info info) {
    return Call(env, [&] {
        const auto args = Arguments(env, info, 1);
        const auto result = dsh_probe::RunNativeProbe(args[0]);
        dsh_probe::RememberNativeReport(result);
        return result;
    });
}
napi_value Start(napi_env env, napi_callback_info info) {
    return Call(env, [&] { const auto args = Arguments(env, info, 2); return dsh_probe::StartNode(args[0], args[1]); });
}
napi_value Status(napi_env env, napi_callback_info) { return Call(env, dsh_probe::GetStatus); }
napi_value Stop(napi_env env, napi_callback_info) { return Call(env, dsh_probe::StopNode); }

napi_value ChildProbe(napi_env env, napi_callback_info info) {
    return Call(env, [&] {
        const auto args = Arguments(env, info, 1);
        return dsh_probe::RunChildProcessProbe(args[0]);
    });
}

napi_value Initialize(napi_env env, napi_value exports) {
    napi_property_descriptor properties[] = {
        {"nativeProbe", nullptr, NativeProbe, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"startNode", nullptr, Start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getStatus", nullptr, Status, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stopNode", nullptr, Stop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"childProbe", nullptr, ChildProbe, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok)
        napi_throw_error(env, nullptr, "BRIDGE_INITIALIZATION_FAILED");
    return exports;
}
}

static napi_module module = {1, 0, nullptr, Initialize, "dsh_probe", nullptr, {0}};
extern "C" __attribute__((constructor)) void RegisterDshProbe() { napi_module_register(&module); }
