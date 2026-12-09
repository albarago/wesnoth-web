/*
	Copyright (C) 2008 - 2025
	by Mark de Wever <koraq@xs4all.nl>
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

#include "gui/dialogs/multiplayer/mp_method_selection.hpp"

#include "desktop/open.hpp"
#include "game_initialization/multiplayer.hpp"
#include "gui/widgets/button.hpp"
#include "gui/widgets/listbox.hpp"
#include "gui/widgets/text_box.hpp"
#include "preferences/preferences.hpp"

#ifdef __EMSCRIPTEN__
#include "gui/core/event/handler.hpp"
#include "video.hpp"
#include <emscripten.h>
#endif

namespace gui2::dialogs
{

REGISTER_DIALOG(mp_method_selection)

/** Link to the wesnoth forum account registration page */
static const std::string forum_registration_url = "https://forums.wesnoth.org/ucp.php?mode=register";

#ifdef __EMSCRIPTEN__
// A real link lets the browser handle the original click, tap or keypress.
// SDL dispatches its button signal later, outside that browser event.
void mp_method_selection::layout()
{
	const bool relayout = get_need_layout();
	window::layout();
	if(web_top_window() != this) {
		hide_registration_link();
		return;
	}
	if(registration_link_visible_ && !relayout) {
		return;
	}
	const auto& reg = find_widget<button>("register");
	const auto r = reg.get_rectangle();
	const auto size = video::game_canvas_size();
	if(size.x <= 0 || size.y <= 0 || r.w <= 0 || r.h <= 0
			|| !reg.get_active() || reg.get_visible() != widget::visibility::visible) {
		hide_registration_link();
		return;
	}
	EM_ASM({
		const a = document.getElementById("mp-registration");
		a.href = UTF8ToString($0);
		a.setAttribute("aria-label", UTF8ToString($1));
		a.style.left = (100 * $2 / $6) + "%";
		a.style.top = (100 * $3 / $7) + "%";
		a.style.width = (100 * $4 / $6) + "%";
		a.style.height = (100 * $5 / $7) + "%";
		a.hidden = false;
	}, forum_registration_url.c_str(), reg.get_label().c_str(), r.x, r.y, r.w, r.h, size.x, size.y);
	registration_link_visible_ = true;
}

void mp_method_selection::hide_registration_link()
{
	if(registration_link_visible_) {
		EM_ASM({ document.getElementById("mp-registration").hidden = true; });
		registration_link_visible_ = false;
	}
}

mp_method_selection::~mp_method_selection()
{
	hide_registration_link();
}
#endif

void mp_method_selection::pre_show()
{
	text_box* user_widget = find_widget<text_box>("user_name", false, true);
	user_widget->set_value(prefs::get().login());
	user_widget->set_maximum_length(mp::max_login_size);

	listbox* list = find_widget<listbox>("method_list", false, true);
	list->select_row(prefs::get().mp_connect_type());
#if defined(__IPHONEOS__)
	if(prefs::get().mp_connect_type() == static_cast<int>(choice::HOST)) {
		list->select_row(static_cast<unsigned>(choice::LOCAL));
	}
	list->set_row_active(static_cast<unsigned>(choice::HOST), false);
#endif

	add_to_tab_order(list);
	add_to_tab_order(user_widget);

#ifndef __EMSCRIPTEN__
	connect_signal_mouse_left_click(find_widget<button>("register"),
		std::bind(&desktop::open_object, forum_registration_url));
#endif
}

void mp_method_selection::post_show()
{
#ifdef __EMSCRIPTEN__
	hide_registration_link();
#endif
	prefs::get().set_mp_connect_type(find_widget<listbox>("method_list").get_selected_row());

	if(get_retval() == retval::OK) {
		text_box& user_widget = find_widget<text_box>("user_name");
		user_widget.save_to_history();
		prefs::get().set_login(user_widget.get_value());
	}
}

mp_method_selection::choice mp_method_selection::get_choice() const
{
	return static_cast<choice>(prefs::get().mp_connect_type());
}

} // namespace dialogs
