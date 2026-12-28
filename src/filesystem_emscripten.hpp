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

#pragma once
#ifdef __EMSCRIPTEN__

#include <string>

namespace filesystem {
namespace emscripten {

/** Persist MEMFS -> IndexedDB in the background. The page reports saved games it cannot store. */
void syncfs();

/**
 * Wait for the IndexedDB transaction and report whether it committed.
 *
 * @param path The file or directory that has to be stored. Saved games, each add-on and
 *             everything else commit separately, so a problem elsewhere does not matter.
 *             Empty means everything.
 */
bool syncfs_and_wait(const std::string& path = "");

/**
 * Covers the changes to one add-on's directory. Nothing stores the directory half-written,
 * and unless keep() is called the previous version returns when this goes out of scope.
 */
class addon_install
{
public:
	explicit addon_install(const std::string& id);
	~addon_install();
	addon_install(const addon_install&) = delete;
	addon_install& operator=(const addon_install&) = delete;

	void keep() { kept_ = true; }

private:
	std::string id_;
	bool kept_ = false;
};

/** Trigger browser download of /userdata as a ZIP file. */
void export_saves();

/** Open browser file picker to import a ZIP into /userdata. */
void import_saves();

} // namespace emscripten
} // namespace filesystem

#endif
