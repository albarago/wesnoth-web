/*
	Copyright (C) 2016 - 2024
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

#include "gui/dialogs/modal_dialog.hpp"
#include "hotkey/hotkey_item.hpp"

#include <SDL2/SDL_keycode.h>

#include <cstdint>

#include <string>

namespace gui2::dialogs
{

class hotkey_bind : public modal_dialog
{
public:
	explicit hotkey_bind(const std::string& hotkey_id);

	hotkey::hotkey_ptr get_new_binding() const
	{
		return new_binding_;
	}

private:
	const std::string& hotkey_id_;

	hotkey::hotkey_ptr new_binding_;

#ifdef __EMSCRIPTEN__
	/** A touch began while this dialog was open (finger or touch-origin mouse down). */
	bool touch_down_;

	/** That touch reported SDL finger events, so its FINGERUP ends it. */
	bool touch_has_finger_;

	/** SDL ticks of the last finger event seen, for browser compatibility mouse events. */
	uint32_t last_finger_ticks_;

	bool is_touch_mouse_event(const SDL_Event& event) const;

	/** Handles touch input; returns true if the event was consumed. */
	bool handle_touch_event(const SDL_Event& event);
#endif

	void sdl_event_callback(const SDL_Event& event);

	virtual const std::string& window_id() const override;

	virtual void pre_show(window& window) override;
};

} // namespace dialogs
