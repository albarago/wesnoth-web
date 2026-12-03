// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <string>
class config;

namespace addons::web {
// Returns false when the host has no HTTPS package route or the transfer fails.
bool download(const std::string& port, const config& request, config& archive, const std::string& message);
}
