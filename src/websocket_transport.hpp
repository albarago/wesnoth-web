// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include "websocket_bridge.hpp"
#include "wesnoth_web_tls.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdlib>
#include <memory>
#include <string>
#include <vector>

namespace wesnoth_web {

// The server's four-byte negotiation and all TLS records travel unchanged over the relay.
// Error: the connection cannot be used. Disconnected: the socket was lost.
// Closed: the server ended the TLS session cleanly.
template <class Error, class Disconnected = Error, class Closed = Error>
class websocket_transport {
public:
	websocket_transport(std::string host, const std::string& port, const char* ca_file = "/data/certificates/cacert.pem")
		: host_(std::move(host)), ca_file_(ca_file), deadline_(clock::now() + std::chrono::seconds(30))
	{
		id_ = wa_ws_connect(host_.c_str(), port.c_str());
		if(id_ <= 0) throw Error("Cannot create WebSocket connection");
	}
	websocket_transport(const websocket_transport&) = delete;
	websocket_transport& operator=(const websocket_transport&) = delete;
	~websocket_transport() { close(); }

	bool handshake()
	{
		if(ready_) return true;
		if(clock::now() > deadline_) throw Error("Server handshake timed out");
		if(!is_open()) return false;
		// Match vanilla's local guest mode. Require verified TLS for every remote host.
		const bool local = host_ == "127.0.0.1" || host_ == "localhost" || host_ == "::1";
		if(!sent_request_) {
			const uint32_t request = htonl(local ? 0 : 1);
			send_wire(reinterpret_cast<const uint8_t*>(&request), sizeof(request));
			sent_request_ = true;
		}
		if(!tls_) {
			if(wa_ws_recv_available(id_) < 4) return false;
			uint32_t response;
			if(wa_ws_recv(id_, reinterpret_cast<uint8_t*>(&response), 4) != 4) throw Error("Incomplete server handshake");
			if(local) return ready_ = true;
			if(response != 0) throw Error("Server declined upstream TLS");
			tls_ = std::make_unique<tls_client<Error, Closed>>(host_, ca_file_.c_str());
		}
		feed_tls();
		ready_ = tls_->handshake();
		flush_tls();
		return ready_;
	}

	bool using_tls() const { return ready_ && tls_ != nullptr; }

	/**
	 * Appends everything received so far to target. When this throws, target still holds
	 * the bytes that arrived before the end of the connection. Decode them first: the
	 * server's reason for closing is often the last message.
	 */
	void receive(std::vector<uint8_t>& target)
	{
		if(!ready_) throw Error("Server handshake is incomplete");
		const int available = wa_ws_recv_available(id_);
		if(available == 0) is_open();
		if(!tls_) {
			if(available > 0) {
				const auto offset = target.size();
				target.resize(offset + available);
				const auto count = wa_ws_recv(id_, target.data() + offset, available);
				target.resize(offset + count);
			}
			return;
		}
		feed_tls();
		std::array<uint8_t, 16384> message;
		while(auto size = tls_->read(message.data(), message.size())) {
			target.insert(target.end(), message.begin(), message.begin() + size);
		}
		flush_tls();
	}

	template <typename Yield>
	void send(const std::vector<uint8_t>& bytes, Yield yield)
	{
		if(!ready_ || !is_open()) throw Error("Server connection is unavailable");
		std::size_t offset = 0;
		while(offset < bytes.size()) {
			const auto sent = send_some(bytes.data() + offset, bytes.size() - offset);
			offset += sent;
			if(!sent) {
				yield();
				is_open();
				feed_tls();
			}
		}
	}

	/**
	 * Sends one chunk and returns its size. Zero means that TLS needs incoming data first:
	 * call receive(), then repeat the call with the same arguments.
	 */
	std::size_t send_some(const uint8_t* data, std::size_t length)
	{
		if(!ready_ || !is_open()) throw Error("Server connection is unavailable");
		const auto size = std::min<std::size_t>(length, 16384);
		if(!tls_) {
			send_wire(data, size);
			return size;
		}
		const auto sent = tls_->write(data, size);
		flush_tls();
		return sent;
	}

	/** Bytes sent but still waiting in the page. */
	std::size_t buffered() const { return static_cast<std::size_t>(wa_ws_buffered(id_)); }

	void close()
	{
		if(id_ > 0) wa_ws_close(id_);
		id_ = 0;
		ready_ = false;
	}

private:
	using clock = std::chrono::steady_clock;
	bool is_open() const
	{
		const auto state = wa_ws_state(id_);
		if(state != 0 && state != 1) throw Disconnected("WebSocket connection closed or failed");
		return state == 1;
	}
	void send_wire(const uint8_t* data, std::size_t size)
	{
		if(wa_ws_send(id_, data, static_cast<int>(size)) != 0) throw Disconnected("WebSocket send failed");
	}
	void feed_tls()
	{
		std::array<uint8_t, 16384> records;
		while(const auto read = wa_ws_recv(id_, records.data(), records.size())) tls_->feed(records.data(), read);
	}
	void flush_tls()
	{
		tls_->flush([this](const uint8_t* data, std::size_t size) { send_wire(data, size); });
	}
	std::string host_;
	std::string ca_file_;
	clock::time_point deadline_;
	int id_ = 0;
	bool sent_request_ = false;
	bool ready_ = false;
	std::unique_ptr<tls_client<Error, Closed>> tls_;
};
} // namespace wesnoth_web
