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

#include "gui/dialogs/loading_screen.hpp"
#include "log.hpp"
#include "serialization/parser.hpp"

#include <emscripten.h>

#include <arpa/inet.h>
#include <cstring>
#include <limits>
#include <sstream>
#include <vector>

static lg::log_domain log_network("network");
#define DBG_NW LOG_STREAM(debug, log_network)
#define LOG_NW LOG_STREAM(info, log_network)
#define WRN_NW LOG_STREAM(warn, log_network)
#define ERR_NW LOG_STREAM(err, log_network)

// ── Implementation struct ───────────────────────────────────────────────

struct ws_wesnothd_impl
{
	ws_wesnothd_impl(const std::string& host, const std::string& service) : stream(host, service) {}
	wesnoth_web::websocket_transport<wesnothd_error, wesnoth_web::socket_disconnected> stream;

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

/** Try to decode complete messages from recv_buf into recv_queue. */
static void try_decode_messages(ws_wesnothd_impl& s)
{
	while(s.recv_buf.size() >= 4) {
		uint32_t net_size;
		std::memcpy(&net_size, s.recv_buf.data(), 4);
		const auto payload_size = ntohl(net_size);
		if(payload_size > std::numeric_limits<std::size_t>::max() - 4) throw wesnothd_error("Invalid game packet length");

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
		config data = io::read_gz(is);

		s.recv_queue.emplace(std::move(data));
		s.bytes_to_read = 0;
		s.bytes_read = 0;
	}
}

wesnothd_connection::wesnothd_connection(const std::string& host, const std::string& service)
	: impl_(std::make_unique<ws_wesnothd_impl>(host, service))
{}

wesnothd_connection::~wesnothd_connection() = default;

void wesnothd_connection::wait_for_handshake()
{
	while(!impl_->stream.handshake()) {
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

	s.stream.send(send_buf, [] { emscripten_sleep(1); });

	s.bytes_written = s.bytes_to_write;
	DBG_NW << "wesnothd WS: sent " << send_buf.size() << " bytes";
}

bool wesnothd_connection::receive_data(config& result)
{
	auto& s = *impl_;

	if(s.recv_queue.empty()) {
		s.stream.receive(s.recv_buf);
		try_decode_messages(s);
	}

	if(!s.recv_queue.empty()) {
		result.swap(s.recv_queue.front());
		s.recv_queue.pop();
		return true;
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
