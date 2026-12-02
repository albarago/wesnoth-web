// Native test shim for the same C++ used by Emscripten. stdin/stdout carry the
// WebSocket byte stream; fd 3 and fd 4 carry the test application's cleartext.
#include "websocket_transport.hpp"

#include <sys/ioctl.h>
#include <unistd.h>
#include <cstdio>
#include <cstring>

namespace {
int pending(int fd)
{
	int count = 0;
	if(ioctl(fd, FIONREAD, &count) == -1) throw std::runtime_error("Cannot inspect fixture pipe");
	return count;
}
void write_all(int fd, const uint8_t* bytes, std::size_t size)
{
	while(size) {
		const auto written = write(fd, bytes, size);
		if(written <= 0) throw std::runtime_error("Cannot write to fixture pipe");
		bytes += written;
		size -= written;
	}
}
void tick() { usleep(1000); }
}

extern "C" {
int wa_ws_connect(const char*, const char*) { return 1; }
int wa_ws_state(int) { return 1; }
int wa_ws_send(int, const uint8_t* data, int len) { write_all(1, data, len); return 0; }
int wa_ws_recv_available(int) { return pending(0); }
int wa_ws_recv(int, uint8_t* data, int len)
{
	const auto available = std::min(pending(0), len);
	if(!available) return 0;
	const auto size = read(0, data, available);
	if(size < 0) throw std::runtime_error("Cannot read fixture pipe");
	return size;
}
void wa_ws_close(int) {}
}

int main(int argc, char** argv)
{
	if(argc != 3) return 2;
	try {
		wesnoth_web::websocket_transport<std::runtime_error> stream(argv[1], "15000", argv[2]);
		while(!stream.handshake()) tick();
		const uint8_t secure = stream.using_tls() ? 1 : 0;
		write_all(3, &secure, 1);
		while(true) {
			std::vector<uint8_t> incoming;
			stream.receive(incoming);
			write_all(3, incoming.data(), incoming.size());
			if(const auto available = pending(4)) {
				std::vector<uint8_t> outgoing(available);
				const auto size = read(4, outgoing.data(), available);
				if(size < 0) throw std::runtime_error("Cannot read test application data");
				outgoing.resize(size);
				stream.send(outgoing, tick);
			}
			tick();
		}
	} catch(const std::exception& error) {
		std::fprintf(stderr, "%s\n", error.what());
		return 1;
	}
}
