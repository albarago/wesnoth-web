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

#define GETTEXT_DOMAIN "wesnoth-lib"

#include "gui/dialogs/hotkey_bind.hpp"

#include "gettext.hpp"
#include "gui/auxiliary/find_widget.hpp"
#include "gui/widgets/label.hpp"
#include "gui/widgets/retval.hpp"
#include "gui/widgets/settings.hpp"
#include "gui/widgets/window.hpp"

#include <SDL2/SDL.h>

namespace gui2::dialogs
{

REGISTER_DIALOG(hotkey_bind)

hotkey_bind::hotkey_bind(const std::string& hotkey_id)
	: modal_dialog(window_id())
	, hotkey_id_(hotkey_id)
	, new_binding_()
#ifdef __EMSCRIPTEN__
	, touch_down_(false)
	, touch_has_finger_(false)
	, last_finger_ticks_(0)
#endif
{
}

void hotkey_bind::pre_show(window& window)
{
#ifdef __EMSCRIPTEN__
	// Touch players have no Esc key; tell them a tap backs out.
	find_widget<label>(&window, "prompt", false).set_label(_("Press desired hotkey (Esc or tap to cancel)"));
#endif

	window.connect_signal<event::SDL_RAW_EVENT>(
			std::bind(&hotkey_bind::sdl_event_callback, this, std::placeholders::_5),
			event::dispatcher::front_child);
}

#ifdef __EMSCRIPTEN__
namespace
{
// Browsers can follow a touch with compatibility mouse events that carry a
// normal mouse id; treat mouse buttons this close to a finger event as touch.
const uint32_t touch_mouse_window_ms = 1000;
}

bool hotkey_bind::is_touch_mouse_event(const SDL_Event& event) const
{
	if(event.button.which == SDL_TOUCH_MOUSEID) {
		return true;
	}

	return last_finger_ticks_ != 0 && SDL_GetTicks() - last_finger_ticks_ < touch_mouse_window_ms;
}

bool hotkey_bind::handle_touch_event(const SDL_Event& event)
{
	switch(event.type) {
	case SDL_FINGERDOWN:
		last_finger_ticks_ = SDL_GetTicks();
		touch_down_ = true;
		touch_has_finger_ = true;
		return true;

	case SDL_FINGERMOTION:
		last_finger_ticks_ = SDL_GetTicks();
		return true;

	case SDL_FINGERUP:
		last_finger_ticks_ = SDL_GetTicks();
		// Only a touch that began here cancels; the tail of the tap that
		// opened this dialog must not close it again.
		if(touch_down_ && touch_has_finger_) {
			set_retval(retval::CANCEL);
		}
		touch_down_ = false;
		touch_has_finger_ = false;
		return true;

	case SDL_MOUSEBUTTONDOWN:
		if(!is_touch_mouse_event(event)) {
			return false;
		}
		touch_down_ = true;
		return true;

	case SDL_MOUSEBUTTONUP:
		if(!is_touch_mouse_event(event)) {
			return false;
		}
		// SDL sends the synthetic mouse up before FINGERUP; wait for the
		// latter when this touch has finger events so it stays in this dialog.
		if(touch_down_ && !touch_has_finger_) {
			set_retval(retval::CANCEL);
			touch_down_ = false;
		}
		return true;

	case SDL_MOUSEMOTION:
		return event.motion.which == SDL_TOUCH_MOUSEID;

	default:
		return false;
	}
}
#endif

void hotkey_bind::sdl_event_callback(const SDL_Event &event)
{
	// Already finished (bound or cancelled); ignore trailing events.
	if(window::get_retval() != retval::NONE) {
		return;
	}

#ifdef __EMSCRIPTEN__
	// Touch never creates a binding in the browser: a tap cancels instead,
	// while physical keyboard and mouse buttons still bind as usual.
	if(handle_touch_event(event)) {
		return;
	}
#endif

	if (hotkey::is_hotkeyable_event(event)) {
		hotkey::hotkey_ptr binding = hotkey::create_hotkey(hotkey_id_, event);

		// create_hotkey() returns a hotkey_void for events it cannot bind (for
		// example a plain letter's KEYUP; the letter binds via SDL_TEXTINPUT).
		// Keep waiting instead of closing with an empty binding.
		if(binding && !std::dynamic_pointer_cast<hotkey::hotkey_void>(binding)) {
			new_binding_ = binding;
		}
	}
	if(new_binding_) {
		set_retval(retval::OK);
	}
}


} // namespace dialogs
