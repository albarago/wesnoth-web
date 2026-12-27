/*
	Copyright (C) 2011 - 2025
	Part of the Battle for Wesnoth Project https://www.wesnoth.org/

	This program is free software; you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation; either version 2 of the License, or
	(at your option) any later version.
	This program is distributed in the hope that it will be useful,
	but WITHOUT ANY WARRANTY.

	See the COPYING file for more details.
*/

/**
 * @file
 * Emscripten WebSocket-based implementation of wesnothd_connection.
 *
 * Replaces the Boost.Asio TCP/TLS + worker-thread implementation
 * for the web port. Uses websocket_bridge.hpp declarations (EM_JS
 * definitions live in network_asio_emscripten.cpp) and
 * emscripten_sleep() for cooperative yielding (JSPI).
 *
 * Carries vanilla's handshake, upstream TLS and gzipped WML over a binary byte stream.
 */

#ifdef __EMSCRIPTEN__

#include "wesnothd_connection.hpp"

#include "browser_match_rejoin.hpp"
#include "websocket_transport.hpp"

#include "config.hpp"
#include "gettext.hpp"
#include "gui/dialogs/loading_screen.hpp"
#include "log.hpp"
#include "serialization/parser.hpp"

#include <emscripten.h>

#include <arpa/inet.h>
#include <cstring>
#include <ios>
#include <limits>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <vector>

static lg::log_domain log_network("network");
#define DBG_NW LOG_STREAM(debug, log_network)
#define LOG_NW LOG_STREAM(info, log_network)
#define WRN_NW LOG_STREAM(warn, log_network)
#define ERR_NW LOG_STREAM(err, log_network)

// ── Implementation struct ───────────────────────────────────────────────

namespace
{
// Used only inside this file. The exceptions the game sees store themselves for Lua when
// constructed, so they must not be created until they are thrown out of this class.
struct transport_error : std::runtime_error { using std::runtime_error::runtime_error; };
struct transport_lost : transport_error { using transport_error::transport_error; };
struct transport_closed : transport_error { using transport_error::transport_error; };

struct connection_failure
{
	std::string message;
	bool lost;
};
}

struct ws_wesnothd_impl
{
	ws_wesnothd_impl(const std::string& host, const std::string& service) : stream(host, service) {}
	wesnoth_web::websocket_transport<transport_error, transport_lost, transport_closed> stream;

	/** Why the connection ended. Reported once every received message has been delivered. */
	std::optional<connection_failure> failure;

	/** Nothing more can be read. A failed write alone leaves received data to deliver first. */
	bool read_finished = false;

	/** The reason from the last message, if that was an [error] such as a kick or a ban. */
	std::string server_reason;

	// Receive buffer — accumulated from JS WebSocket callbacks
	std::vector<uint8_t> recv_buf;

	// Deserialized messages ready for the caller
	std::queue<config, std::list<config>> recv_queue;

	// Progress tracking
	std::size_t bytes_to_write = 0;
	std::size_t bytes_written = 0;
	std::size_t bytes_to_read = 0;
	std::size_t bytes_read = 0;
};

// ── Helpers ─────────────────────────────────────────────────────────────

/** Runs a transport operation. Records a failure instead of throwing it, and returns false. */
template<typename Operation>
static bool run_transport(ws_wesnothd_impl& s, Operation operation)
{
	try {
		operation();
		return true;
	} catch(const transport_lost& e) {
		LOG_NW << "wesnothd WS: " << e.what();
		s.failure = connection_failure{_("Disconnected from server."), true};
	} catch(const transport_closed& e) {
		LOG_NW << "wesnothd WS: " << e.what();
		s.failure = connection_failure{_("Disconnected from server."), false};
	} catch(const transport_error& e) {
		ERR_NW << "wesnothd WS: " << e.what();
		s.failure = connection_failure{e.what(), false};
	}
	return false;
}

[[noreturn]] static void throw_failure(const ws_wesnothd_impl& s)
{
	if(!s.server_reason.empty()) {
		throw wesnoth_web::connection_ended(s.server_reason);
	}
	if(s.failure->lost) {
		throw wesnoth_web::socket_disconnected(s.failure->message);
	}
	throw wesnoth_web::connection_ended(s.failure->message);
}

/** Try to decode complete messages from recv_buf into recv_queue. */
static void try_decode_messages(ws_wesnothd_impl& s)
{
	while(s.recv_buf.size() >= 4) {
		uint32_t net_size;
		std::memcpy(&net_size, s.recv_buf.data(), 4);
		const auto payload_size = ntohl(net_size);
		if(payload_size > std::numeric_limits<std::size_t>::max() - 4) {
			throw transport_error("Invalid game packet length");
		}

		if(s.recv_buf.size() < 4 + payload_size) {
			// Incomplete message — wait for more data
			s.bytes_to_read = 4 + payload_size;
			s.bytes_read = s.recv_buf.size();
			break;
		}

		// Full message available — deserialize
		std::string payload(
			reinterpret_cast<const char*>(s.recv_buf.data() + 4),
			payload_size);
		s.recv_buf.erase(
			s.recv_buf.begin(),
			s.recv_buf.begin() + 4 + payload_size);

		std::istringstream is(payload);
		config data;
		try {
			data = io::read_gz(is);
		} catch(const config::error& e) {
			throw transport_error("Invalid data received from the server: " + e.message);
		} catch(const std::ios_base::failure& e) {
			throw transport_error(std::string("Invalid data received from the server: ") + e.what());
		}

		// Kicks and bans carry no error code. Login prompts do, and are not a reason for closing.
		const config& error = data.child_or_empty("error");
		s.server_reason = error["error_code"].empty() ? error["message"].str() : "";

		s.recv_queue.emplace(std::move(data));
		s.bytes_to_read = 0;
		s.bytes_read = 0;
	}
}

wesnothd_connection::wesnothd_connection(const std::string& host, const std::string& service)
{
	try {
		impl_ = std::make_unique<ws_wesnothd_impl>(host, service);
	} catch(const transport_error& e) {
		throw wesnoth_web::connection_ended(_("Connection failed: ") + e.what());
	}
}

wesnothd_connection::~wesnothd_connection() = default;

void wesnothd_connection::wait_for_handshake()
{
	auto& s = *impl_;
	bool ready = false;
	while(true) {
		if(!run_transport(s, [&] { ready = s.stream.handshake(); })) {
			throw wesnoth_web::connection_ended(_("Connection failed: ") + s.failure->message);
		}
		if(ready) {
			return;
		}
		gui2::dialogs::loading_screen::spin();
		emscripten_sleep(1);
	}
}

bool wesnothd_connection::using_tls() const
{
	return impl_->stream.using_tls();
}

void wesnothd_connection::send_data(const configr_of& request)
{
	auto& s = *impl_;

	// Serialize to gzipped WML
	std::ostringstream os;
	io::write_gz(os, request);
	std::string data = os.str();

	// Build wire message: [4-byte BE length][gzipped WML]
	uint32_t payload_size = htonl(static_cast<uint32_t>(data.size()));
	std::vector<uint8_t> send_buf(4 + data.size());
	std::memcpy(send_buf.data(), &payload_size, 4);
	std::memcpy(send_buf.data() + 4, data.data(), data.size());

	s.bytes_to_write = send_buf.size();
	s.bytes_written = 0;

	// Like the stock client, report a failed write from receive_data, after the messages
	// that arrived before it. The server may have said why it closed the connection.
	if(s.failure || !run_transport(s, [&] { s.stream.send(send_buf, [] { emscripten_sleep(1); }); })) {
		return;
	}

	s.bytes_written = s.bytes_to_write;
	DBG_NW << "wesnothd WS: sent " << send_buf.size() << " bytes";
}

bool wesnothd_connection::receive_data(config& result)
{
	auto& s = *impl_;

	if(s.recv_queue.empty() && !s.read_finished) {
		s.read_finished = !run_transport(s, [&] { s.stream.receive(s.recv_buf); });
		try {
			try_decode_messages(s);
		} catch(const transport_error& e) {
			// The stream cannot be read past a bad packet.
			ERR_NW << "wesnothd WS: " << e.what();
			s.recv_buf.clear();
			s.read_finished = true;
			s.failure = connection_failure{e.what(), false};
		}
	}

	if(!s.recv_queue.empty()) {
		result.swap(s.recv_queue.front());
		s.recv_queue.pop();
		return true;
	}

	if(s.failure) {
		throw_failure(s);
	}

	return false;
}

bool wesnothd_connection::wait_and_receive_data(config& data)
{
	while(!receive_data(data)) {
		gui2::dialogs::loading_screen::spin();
		emscripten_sleep(1);
	}
	return true;
}

void wesnothd_connection::cancel()
{
	impl_->stream.close();
}

void wesnothd_connection::stop()
{
	cancel();
}

std::size_t wesnothd_connection::bytes_to_write() const
{
	return impl_->bytes_to_write;
}

std::size_t wesnothd_connection::bytes_written() const
{
	return impl_->bytes_written;
}

std::size_t wesnothd_connection::bytes_to_read() const
{
	return impl_->bytes_to_read;
}

std::size_t wesnothd_connection::bytes_read() const
{
	return impl_->bytes_read;
}

bool wesnothd_connection::has_data_received() const
{
	return !impl_->recv_queue.empty();
}

bool wesnothd_connection::is_sending_data() const
{
	return false; // WebSocket send is non-blocking
}

#endif // __EMSCRIPTEN__
