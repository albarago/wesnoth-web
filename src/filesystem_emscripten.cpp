/*
	Copyright (C) 2003 - 2025
	by David White <dave@whitevine.net>
	Part of the Battle for Wesnoth Project https://www.wesnoth.org/

	This program is free software; you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation; either version 2 of the License, or
	(at your option) any later version.
	This program is distributed in the hope that it will be useful,
	but WITHOUT ANY WARRANTY.

	See the COPYING file for more details.
*/

#ifdef __EMSCRIPTEN__

#include "filesystem_emscripten.hpp"
#include <emscripten.h>

EM_JS_DEPS(wesnoth_filesystem, "$UTF8ToString");

// The page writes changes to IndexedDB, reopens lost connections, settles every request
// within a time limit, and tells the player when saved games are not being stored.
EM_JS(void, wa_idbfs_sync, (), {
	Module['persistUserData']().catch(err => console.error('[IDBFS] sync error:', err));
});

EM_ASYNC_JS(int, wa_idbfs_commit, (const char* path), {
	try {
		await Module['persistUserData'](UTF8ToString(path));
		return 1;
	} catch (err) {
		console.error('[IDBFS] could not commit user data:', err);
		return 0;
	}
});

EM_JS(void, wa_begin_addon_install, (const char* id), {
	try {
		Module['wesnothBeginAddonInstall']?.(UTF8ToString(id));
	} catch (err) {
		console.error('[IDBFS] could not remember the installed add-on:', err);
	}
});

EM_JS(void, wa_end_addon_install, (const char* id, int keep), {
	try {
		Module['wesnothEndAddonInstall']?.(UTF8ToString(id), Boolean(keep));
	} catch (err) {
		console.error('[IDBFS] could not restore the installed add-on:', err);
	}
});

EM_JS(void, wa_export_saves, (), {
	if (typeof wesnothExportSaves === 'function') {
		wesnothExportSaves();
	}
});

EM_JS(void, wa_import_saves, (), {
	if (typeof wesnothImportSaves === 'function') {
		wesnothImportSaves();
	}
});

namespace filesystem {
namespace emscripten {

void syncfs()
{
	wa_idbfs_sync();
}

bool syncfs_and_wait(const std::string& path)
{
	return wa_idbfs_commit(path.c_str()) != 0;
}

addon_install::addon_install(const std::string& id)
	: id_(id)
{
	wa_begin_addon_install(id_.c_str());
}

addon_install::~addon_install()
{
	wa_end_addon_install(id_.c_str(), kept_);
}

void export_saves()
{
	wa_export_saves();
}

void import_saves()
{
	wa_import_saves();
}

} // namespace emscripten
} // namespace filesystem

#endif
