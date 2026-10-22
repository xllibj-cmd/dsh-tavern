#pragma once
#include <string>

namespace dsh_probe {
void RememberNativeReport(const std::string& report);
std::string StartNode(const std::string& root, const std::string& script);
std::string GetStatus();
std::string StopNode();
}
