// SPDX-License-Identifier: GPL-2.0-or-later
#include "addon/download_emscripten.hpp"
#include "addon/client.hpp"
#include "gettext.hpp"
#include "serialization/parser.hpp"

#include <boost/iostreams/device/array.hpp>
#include <boost/iostreams/stream.hpp>
#include <emscripten.h>
#include <cstdlib>

namespace {
EM_JS_DEPS(addon_download, "$UTF8ToString,malloc");

// The stock dialog polls progress. Copy each network chunk straight into the final
// Wasm buffer, so a large package does not need a second complete JS-side copy.
EM_JS(int, start_package, (const char* port, const char* name, const char* version, const char* from, int count), {
	if (location.protocol !== 'https:' && !window.isSecureContext) return 0;
	const part = p => encodeURIComponent(UTF8ToString(p));
	const url = '/relay/addons/' + part(port) + '/' + part(name) + '/' + part(version)
		+ '?from=' + part(from) + '&count=' + count;
	const jobs = Module.wesnothAddonDownloads ||= new Map();
	const id = (Module.wesnothAddonSerial || 0) + 1;
	Module.wesnothAddonSerial = id;
	const abort = new AbortController();
	const job = { abort, ptr: 0, loaded: 0, total: 0, done: false, ok: false };
	jobs.set(id, job);
	let lastByte = performance.now();
	const timer = setInterval(() => { if (performance.now() - lastByte > 45000) abort.abort(); }, 5000);
	(async () => {
		try {
			const response = await fetch(url, {mode: 'same-origin', redirect: 'error', signal: abort.signal});
			const size = Number(response.headers.get('Content-Length'));
			if (response.status !== 200 || response.headers.get('Content-Type') !== 'application/x-wesnoth-addon'
				|| !Number.isSafeInteger(size) || size < 18 || size > 512 * 1024 * 1024 || abort.signal.aborted) return;
			job.ptr = _malloc(size);
			if (!job.ptr) return;
			job.total = size;
			const reader = response.body.getReader();
			while (true) {
				const chunk = await reader.read();
				if (abort.signal.aborted) return;
				if (chunk.done) break;
				if (chunk.value.length > size - job.loaded) return;
				HEAPU8.set(chunk.value, job.ptr + job.loaded);
				job.loaded += chunk.value.length;
				lastByte = performance.now();
			}
			job.ok = job.loaded === size && HEAPU8[job.ptr] === 31 && HEAPU8[job.ptr + 1] === 139;
		} catch (_) {
			// The caller can retry the original request through the stock connection.
		} finally {
			clearInterval(timer);
			abort.abort();
			job.done = true;
		}
	})();
	return id;
});

EM_JS(void, package_status, (int id, unsigned* status), {
	const job = Module.wesnothAddonDownloads.get(id);
	HEAPU32.set([job.loaded, job.total, job.done, job.ok ? job.ptr : 0], status >>> 2);
});

EM_JS(void*, close_package, (int id), {
	const jobs = Module.wesnothAddonDownloads;
	const job = jobs && jobs.get(id);
	if (job) {
		job.abort.abort();
		jobs.delete(id);
		return job.ptr;
	}
	return 0;
});

class package_transfer : public gui2::dialogs::network_transmission::connection_data {
public:
	explicit package_transfer(int id) : id_(id) {}
	~package_transfer() override { std::free(close_package(id_)); }
	void poll() override { package_status(id_, status_); }
	std::size_t current() override { return status_[0]; }
	std::size_t total() override { return status_[1]; }
	bool finished() override { return status_[2]; }
	void cancel() override { std::free(close_package(id_)); }
	const char* data() const { return reinterpret_cast<const char*>(status_[3]); }
private:
	int id_;
	unsigned status_[4]{};
};
}

bool addons::web::download(const std::string& port, const config& request, config& archive, const std::string& message)
{
	const int id = start_package(port.c_str(), request["name"].str().c_str(), request["version"].str().c_str(),
		request["from_version"].str().c_str(), request["increase_downloads"].to_bool());
	if (!id) return false;
	package_transfer transfer(id);
	gui2::dialogs::network_transmission dialog(transfer, _("Add-ons Manager"), message);
	if (!dialog.show()) throw addons_client::user_exit();
	if (!transfer.data()) return false;
	boost::iostreams::stream<boost::iostreams::array_source> stream(transfer.data(), transfer.total());
	try {
		config result;
		read_gz(result, stream);
		if (!result.has_child("dir") && !result.has_child("addlist") && !result.has_child("removelist") && !result.has_child("error")) return false;
		archive = std::move(result);
	} catch (const std::ios_base::failure&) {
		return false;
	} catch (const config::error&) {
		return false;
	}
	return true;
}
