// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include "wesnothd_connection_error.hpp"

namespace wesnoth_web {

struct socket_disconnected : wesnothd_error
{
	using wesnothd_error::wesnothd_error;
};

// Passed out of the expired game and connection. Never retain credentials or game commands.
struct rejoin_match
{
	std::string player;
	std::string room;
	std::string scenario;
	std::string seed;
	std::string sides;
	int game_id = 0; // The creating client does not receive its room ID.
};

struct close_disconnected_match {};

} // namespace wesnoth_web
