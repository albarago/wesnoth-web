/*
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

#include <SDL3/SDL_events.h>
#include <SDL3/SDL_keyboard.h>

namespace wesnoth_web
{

/**
 * Queues a key press, as if typed on a keyboard. The touch editor calls the engine from a
 * page event, where the game may not wait for the network or open a dialog. The queued key
 * reaches the focused text field from the main loop instead.
 */
inline void queue_key_press(SDL_Keycode key)
{
	SDL_Event event{};
	event.key.key = key;
	event.key.scancode = SDL_GetScancodeFromKey(key, nullptr);
	event.type = SDL_EVENT_KEY_DOWN;
	event.key.down = true;
	SDL_PushEvent(&event);
	event.type = SDL_EVENT_KEY_UP;
	event.key.down = false;
	SDL_PushEvent(&event);
}

} // namespace wesnoth_web
