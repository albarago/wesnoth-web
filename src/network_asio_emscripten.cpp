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
 * Emscripten WebSocket-based implementation of network_asio::connection.
 *
 * Replaces the Boost.Asio TCP/TLS implementation for the web port.
 * Tunnels the stock server wire protocol through the configured WebSocket relay.
 */

#ifdef __EMSCRIPTEN__

#include "network_asio.hpp"
#include "websocket_transport.hpp"

#include "log.hpp"
#include "serialization/parser.hpp"

#include <emscripten.h>

#include <algorithm>
#include <arpa/inet.h>
#include <cstring>
#include <optional>
#include <sstream>
#include <vector>

static lg::log_domain log_network("network");
#define DBG_NW LOG_STREAM(debug, log_network)
#define LOG_NW LOG_STREAM(info, log_network)
#define WRN_NW LOG_STREAM(warn, log_network)
#define ERR_NW LOG_STREAM(err, log_network)

// ── JavaScript WebSocket helpers (via EM_JS) ────────────────────────────
//
// State lives on Module._wsConns keyed by integer ID.
// Callbacks buffer received data in JS arrays; C++ drains via wa_ws_recv.
//
EM_JS_DEPS(wesnoth_ws_strings, "$UTF8ToString");

EM_JS(int, wa_ws_connect, (const char* host, const char* port), {
	var base = Module["wsProxyUrl"] || (location.protocol === "https:" ? "wss://" + location.host + "/relay" : "ws://127.0.0.1:8041");
	var url = base + "/" + UTF8ToString(host) + "/" + UTF8ToString(port);
	if (!Module._wsConns) {
		Module._wsConns = {};
		Module._wsNextId = 0;
	}
	var id = ++Module._wsNextId;
	var conn = {
		ws: null,
		state: 0,       // 0=connecting, 1=open, 2=closed, 3=error
		recvChunks: [],
		recvLen: 0,
		error: ""
	};
	Module._wsConns[id] = conn;

	try {
		// The page's resumable wrapper survives mobile suspensions; plain WebSocket otherwise.
		var ws = Module["createRelaySocket"] ? Module["createRelaySocket"](url) : new WebSocket(url);
		ws.binaryType = "arraybuffer";
		conn.ws = ws;

		ws.onopen = function() {
			if (conn.state === 0) conn.state = 1;
		};
		ws.onmessage = function(e) {
			var data = new Uint8Array(e.data);
			conn.recvChunks.push(data);
			conn.recvLen += data.length;
		};
		ws.onerror = function(e) {
			conn.state = 3;
			conn.error = "WebSocket error";
		};
		ws.onclose = function(e) {
			if (conn.state < 2) conn.state = 2;
		};
	} catch (e) {
		conn.state = 3;
		conn.error = "WebSocket creation failed: " + e.message;
	}
	return id;
});

EM_JS(int, wa_ws_state, (int id), {
	var conn = Module._wsConns ? Module._wsConns[id] : null;
	return conn ? conn.state : -1;
});

EM_JS(int, wa_ws_send, (int id, const uint8_t* data, int len), {
	var conn = Module._wsConns ? Module._wsConns[id] : null;
	if (!conn || !conn.ws || conn.state !== 1) return -1;
	try {
		conn.ws.send(HEAPU8.slice(data, data + len));
		return 0;
	} catch (e) {
		conn.state = 3;
		conn.error = "Send failed: " + e.message;
		return -1;
	}
});

EM_JS(double, wa_ws_buffered, (int id), {
	var conn = Module._wsConns ? Module._wsConns[id] : null;
	return conn && conn.ws ? Number(conn.ws.bufferedAmount) || 0 : 0;
});

EM_JS(int, wa_ws_recv_available, (int id), {
	var conn = Module._wsConns ? Module._wsConns[id] : null;
	return conn ? conn.recvLen : 0;
});

EM_JS(int, wa_ws_recv, (int id, uint8_t* buf, int maxLen), {
	var conn = Module._wsConns ? Module._wsConns[id] : null;
	if (!conn) return 0;

	var copied = 0;
	while (copied < maxLen && conn.recvChunks.length > 0) {
		var chunk = conn.recvChunks[0];
		var needed = maxLen - copied;
		if (chunk.length <= needed) {
			HEAPU8.set(chunk, buf + copied);
			copied += chunk.length;
			conn.recvChunks.shift();
		} else {
			HEAPU8.set(chunk.subarray(0, needed), buf + copied);
			conn.recvChunks[0] = chunk.subarray(needed);
			copied += needed;
		}
	}
	conn.recvLen -= copied;
	return copied;
});

EM_JS(void, wa_ws_close, (int id), {
	var conn = Module._wsConns ? Module._wsConns[id] : null;
	if (!conn) return;
	try {
		if (conn.ws) conn.ws.close(1000);
	} catch (e) {}
	delete Module._wsConns[id];
});

// ── Implementation struct ───────────────────────────────────────────────

namespace network_asio
{

namespace
{
// The relay socket drops the connection when too much unsent data piles up. Keep the backlog
// well below that, and limit each poll so that a large upload still updates its dialog.
constexpr std::size_t max_send_backlog = 4 * 1024 * 1024;
constexpr std::size_t max_send_per_poll = 1024 * 1024;
}

enum class ws_state
{
	CONNECTING,
	IDLE,
	TRANSFERRING
};

struct ws_connection_impl
{
	ws_connection_impl(const std::string& host, const std::string& service) : stream(host, service) {}
	wesnoth_web::websocket_transport<error> stream;
	ws_state state = ws_state::CONNECTING;
	bool done = false;

	config* response_ptr = nullptr;

	// Request being sent. poll() hands it to the socket as the backlog drains.
	std::vector<uint8_t> send_buf;
	std::size_t send_offset = 0;

	/** Why the connection ended. Thrown once the data received before it has been examined. */
	std::optional<error> failure;

	// Receive buffer — accumulated from JS WebSocket callbacks
	std::vector<uint8_t> recv_buf;

	// Transfer state
	uint32_t expected_payload_size = 0;
	bool payload_size_known = false;

	// Progress tracking
	std::size_t bytes_to_write = 0;
	std::size_t bytes_written = 0;
	std::size_t bytes_to_read = 0;
	std::size_t bytes_read = 0;
};

connection::connection(const std::string& host, const std::string& service)
	: impl_(std::make_unique<ws_connection_impl>(host, service))
{}

connection::~connection() = default;

std::size_t connection::poll()
{
	auto& s = *impl_;

	switch(s.state) {
	case ws_state::CONNECTING:
		if(s.stream.handshake()) {
			s.done = true;
			s.state = ws_state::IDLE;
			return 1;
		}
		break;

	case ws_state::TRANSFERRING: {
		if(!s.failure) {
			try {
				s.stream.receive(s.recv_buf);
				std::size_t budget = max_send_per_poll;
				while(budget > 0 && s.send_offset < s.send_buf.size()
						&& s.stream.buffered() < max_send_backlog) {
					const auto sent = s.stream.send_some(s.send_buf.data() + s.send_offset,
						s.send_buf.size() - s.send_offset);
					if(sent == 0) {
						break;
					}
					s.send_offset += sent;
					budget -= std::min(budget, sent);
				}
				const std::size_t unsent = s.send_buf.size() - s.send_offset + s.stream.buffered();
				s.bytes_written = s.bytes_to_write - std::min(s.bytes_to_write, unsent);
				if(s.send_offset == s.send_buf.size()) {
					s.send_buf = {};
					s.send_offset = 0;
				}
			} catch(const error& e) {
				s.failure = e;
			}
		}

		// Step 1: Read the 4-byte payload size header
		if(!s.payload_size_known && s.recv_buf.size() >= 4) {
			uint32_t net_size;
			std::memcpy(&net_size, s.recv_buf.data(), 4);
			s.expected_payload_size = ntohl(net_size);
			s.bytes_to_read = s.expected_payload_size + 4;
			s.recv_buf.erase(s.recv_buf.begin(), s.recv_buf.begin() + 4);
			s.payload_size_known = true;
			DBG_NW << "Transfer: expecting " << s.expected_payload_size << " bytes payload";
		}

		// Update progress
		if(s.payload_size_known) {
			s.bytes_read = 4 + s.recv_buf.size();
		}

		// Step 2: Check if full payload has arrived
		// A reply to an unfinished upload counts only if the server has hung up; otherwise
		// the rest of the request still has to be sent.
		if(s.payload_size_known && s.recv_buf.size() >= s.expected_payload_size
				&& (s.send_buf.empty() || s.failure)) {
			// Deserialize the gzipped WML response
			std::string payload(
				reinterpret_cast<const char*>(s.recv_buf.data()),
				s.expected_payload_size);
			s.recv_buf.erase(
				s.recv_buf.begin(),
				s.recv_buf.begin() + s.expected_payload_size);

			std::istringstream is(payload);
			*s.response_ptr = io::read_gz(is);

			// Reset transfer state
			s.done = true;
			s.state = ws_state::IDLE;
			s.payload_size_known = false;
			s.expected_payload_size = 0;
			s.bytes_to_read = 0;
			s.bytes_to_write = 0;
			s.send_buf = {};
			s.send_offset = 0;
			LOG_NW << "WebSocket transfer complete";
			return 1;
		}

		if(s.failure) {
			throw *s.failure;
		}
		break;
	}

	case ws_state::IDLE:
		break;
	}

	return 0;
}

void connection::run()
{
	while(!impl_->done) {
		poll();
		emscripten_sleep(1);
	}
}

void connection::transfer(const config& request, config& response)
{
	auto& s = *impl_;

	s.done = false;
	s.state = ws_state::TRANSFERRING;
	s.response_ptr = &response;
	s.recv_buf.clear();
	s.payload_size_known = false;
	s.expected_payload_size = 0;

	// Serialize request to gzipped WML
	std::ostringstream os;
	io::write_gz(os, request);
	std::string data = os.str();

	// Build wire message: [4-byte BE length][gzipped WML]
	uint32_t payload_size = htonl(static_cast<uint32_t>(data.size()));
	s.send_buf.resize(4 + data.size());
	std::memcpy(s.send_buf.data(), &payload_size, 4);
	std::memcpy(s.send_buf.data() + 4, data.data(), data.size());
	s.send_offset = 0;

	s.bytes_to_write = s.send_buf.size();
	s.bytes_written = 0;
	s.bytes_to_read = 0;
	s.bytes_read = 0;
	DBG_NW << "Transfer: sending " << s.send_buf.size() << " bytes";
}

void connection::cancel()
{
	impl_->stream.close();
	impl_->done = true;
	impl_->state = ws_state::IDLE;
	impl_->send_buf = {};
	impl_->send_offset = 0;
	impl_->bytes_to_write = 0;
	impl_->bytes_written = 0;
	impl_->bytes_to_read = 0;
	impl_->bytes_read = 0;
}

bool connection::done() const
{
	return impl_->done;
}

bool connection::using_tls() const
{
	return impl_->stream.using_tls();
}

std::size_t connection::bytes_to_write() const
{
	return impl_->bytes_to_write;
}

std::size_t connection::bytes_written() const
{
	return impl_->bytes_written;
}

std::size_t connection::bytes_to_read() const
{
	return impl_->bytes_to_read;
}

std::size_t connection::bytes_read() const
{
	return impl_->bytes_read;
}

} // namespace network_asio

#endif // __EMSCRIPTEN__
