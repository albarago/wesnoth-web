// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include "wesnothd_connection_error.hpp"

#include <string>

namespace wesnoth_web {

// Both types must cross Lua calls, like the stock wesnothd_connection_error: a network
// failure during [delay] or a synced choice would otherwise become a Lua error and the
// rest of the event would run. Construct them only when they are about to be thrown to
// the game. A stored exception that is handled inside a Lua call would be rethrown later.

/** The link to the server was lost. The match may still be running, so offer to rejoin. */
struct socket_disconnected final : public wesnothd_error, public lua_jailbreak_exception
{
	socket_disconnected(const std::string& msg)
		: wesnothd_error(msg)
	{
		this->store();
	}

	IMPLEMENT_LUA_JAILBREAK_EXCEPTION(socket_disconnected)
};

/** The server ended the connection, or the connection cannot be used. Do not offer to rejoin. */
struct connection_ended final : public wesnothd_error, public lua_jailbreak_exception
{
	connection_ended(const std::string& msg)
		: wesnothd_error(msg)
	{
		this->store();
	}

	IMPLEMENT_LUA_JAILBREAK_EXCEPTION(connection_ended)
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
