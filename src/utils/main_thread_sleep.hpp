/*
	Copyright (C) 2025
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

#include <chrono>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#else
#include <thread>
#endif

namespace utils
{
/**
 * Sleeps the calling (main) thread.
 *
 * Natively this is std::this_thread::sleep_for. In the browser build the
 * std version busy-waits on the main thread, which starves the browser event
 * loop, so emscripten_sleep is used to yield to it instead (as SDL_Delay did).
 */
template<typename Rep, typename Period>
inline void main_thread_sleep_for(const std::chrono::duration<Rep, Period>& duration)
{
#ifdef __EMSCRIPTEN__
	const auto ms = std::chrono::ceil<std::chrono::milliseconds>(duration).count();
	emscripten_sleep(ms > 0 ? static_cast<unsigned int>(ms) : 0u);
#else
	std::this_thread::sleep_for(duration);
#endif
}

} // namespace utils
