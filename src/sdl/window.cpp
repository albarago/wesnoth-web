/*
	Copyright (C) 2014 - 2024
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

#include "sdl/window.hpp"

#include "sdl/exception.hpp"
#include "sdl/surface.hpp"

#include <SDL2/SDL_log.h>
#include <SDL2/SDL_render.h>

namespace sdl
{

window::window(const std::string& title,
				 const int x,
				 const int y,
				 const int w,
				 const int h,
				 const uint32_t window_flags,
				 const uint32_t render_flags)
	: window_(SDL_CreateWindow(
		title.c_str(), x, y, w, h, window_flags | SDL_WINDOW_HIDDEN))
	, pixel_format_(SDL_PIXELFORMAT_UNKNOWN)
{
	if(!window_) {
		throw exception("Failed to create a SDL_Window object.", true);
	}

#ifdef _WIN32
	// SDL uses Direct3D v9 by default on Windows systems. However, returning
	// from the Windows lock screen causes issues with rendering. Resolution
	// is either to rebuild render textures on the SDL_RENDER_TARGETS_RESET
	// event or use an alternative renderer that does not have this issue.
	// Suitable options are Direct3D v11+ or OpenGL.
	// See https://github.com/wesnoth/wesnoth/issues/8038 for details.
	// Note that SDL_HINT_RENDER_DRIVER implies SDL_HINT_RENDER_BATCHING is
	// disabled, according to https://discourse.libsdl.org/t/a-couple-of-questions-regarding-batching-in-sdl-2-0-10/26453/2.
	SDL_SetHint(SDL_HINT_RENDER_DRIVER, "direct3d11");
#endif

	if(!SDL_CreateRenderer(window_, -1, render_flags)) {
		throw exception("Failed to create a SDL_Renderer object.", true);
	}

	SDL_RendererInfo info;
	if(SDL_GetRendererInfo(*this, &info) != 0) {
		throw exception("Failed to retrieve the information of the renderer.",
						 true);
	}

	if(info.num_texture_formats == 0) {
		throw exception("The renderer has no texture information available.\n",
						 false);
	}

#ifdef __EMSCRIPTEN__
	if((info.flags & SDL_RENDERER_TARGETTEXTURE) == 0) {
		// WebGL may not always report TARGETTEXTURE; the direct render
		// fallback in video.cpp handles this gracefully.
		SDL_LogWarn(SDL_LOG_CATEGORY_RENDER,
			"Render-to-texture not supported; using direct render fallback");
	}
#else
	if((info.flags & SDL_RENDERER_TARGETTEXTURE) == 0) {
		throw exception("Render-to-texture not supported or enabled!", false);
	}
#endif

	// Set default blend mode to blend.
	SDL_SetRenderDrawBlendMode(*this, SDL_BLENDMODE_BLEND);

	// In fullscreen mode, do not minimize on focus loss.
	// Minimizing was reported as bug #1606 with blocker priority.
	SDL_SetHint(SDL_HINT_VIDEO_MINIMIZE_ON_FOCUS_LOSS, "0");

	pixel_format_ = info.texture_formats[0];

	fill(0,0,0);

	render();

	// If we didn't explicitly ask for the window to be hidden, show it
	if(!(window_flags & SDL_WINDOW_HIDDEN)) {
		SDL_ShowWindow(window_);
	}
}

#ifdef __EMSCRIPTEN__
void window::replace_lost_renderer()
{
	SDL_Renderer* old = *this;
	SDL_RendererInfo info{};
	SDL_GetRendererInfo(old, &info);

	// Leave nothing pending which could later run against the new GL state.
	SDL_SetRenderTarget(old, nullptr);
	SDL_RenderFlush(old);

	// SDL_DestroyRenderer would also free textures which are still referenced.
	// Detach the old renderer from the window instead, and let it go unused
	// while its textures are released one by one.
	SDL_SetWindowData(window_, "_SDL_WindowRenderData", nullptr);
	if(!SDL_CreateRenderer(window_, -1,
			info.flags & (SDL_RENDERER_ACCELERATED | SDL_RENDERER_TARGETTEXTURE | SDL_RENDERER_PRESENTVSYNC))) {
		SDL_SetWindowData(window_, "_SDL_WindowRenderData", old);
		throw exception("Failed to create a SDL_Renderer object.", true);
	}
	SDL_SetRenderDrawBlendMode(*this, SDL_BLENDMODE_BLEND);
}
#endif

window::~window()
{
	if(window_) {
		SDL_DestroyWindow(window_);
	}
}

void window::set_size(const int w, const int h)
{
	SDL_SetWindowSize(window_, w, h);
}

SDL_Point window::get_size()
{
	SDL_Point res;
	SDL_GetWindowSize(*this, &res.x, &res.y);

	return res;
}

SDL_Point window::get_output_size()
{
	SDL_Point res;
	SDL_GetRendererOutputSize(*this, &res.x, &res.y);

	return res;
}

void window::center()
{
	SDL_SetWindowPosition(window_, SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED);
}

void window::maximize()
{
	SDL_MaximizeWindow(window_);
}

void window::to_window()
{
	SDL_SetWindowFullscreen(window_, 0);
}

void window::restore()
{
	SDL_RestoreWindow(window_);
}

void window::full_screen()
{
	SDL_SetWindowFullscreen(window_, SDL_WINDOW_FULLSCREEN_DESKTOP);
}

void window::fill(uint8_t r, uint8_t g, uint8_t b, uint8_t a)
{
	SDL_SetRenderDrawColor(*this, r, g, b, a);
	if(SDL_RenderClear(*this) != 0) {
		throw exception("Failed to clear the SDL_Renderer object.",
						 true);
	}
}

void window::render()
{
	SDL_RenderPresent(*this);
}

void window::set_title(const std::string& title)
{
	SDL_SetWindowTitle(window_, title.c_str());
}

void window::set_icon(const surface& icon)
{
	SDL_SetWindowIcon(window_, icon);
}

uint32_t window::get_flags()
{
	return SDL_GetWindowFlags(window_);
}

void window::set_minimum_size(int min_w, int min_h)
{
	SDL_SetWindowMinimumSize(window_, min_w, min_h);
}

int window::get_display_index()
{
	return SDL_GetWindowDisplayIndex(window_);
}

void window::set_logical_size(int w, int h)
{
	SDL_Renderer* r = SDL_GetRenderer(window_);
#ifdef __EMSCRIPTEN__
	// The browser handles letterboxing. Scale each target to its own pixels
	// and leave SDL's logical-size event filtering disabled: its web driver
	// has already mapped input into logical window coordinates.
	int pixels_w = 0;
	int pixels_h = 0;
	SDL_GetRendererOutputSize(r, &pixels_w, &pixels_h);
	SDL_RenderSetViewport(r, nullptr);
	SDL_RenderSetScale(r,
		w > 0 && pixels_w > 0 ? static_cast<float>(pixels_w) / w : 1.0f,
		h > 0 && pixels_h > 0 ? static_cast<float>(pixels_h) / h : 1.0f);
#else
	SDL_RenderSetLogicalSize(r, w, h);
#endif
}

void window::set_logical_size(const point& p)
{
	set_logical_size(p.x, p.y);
}

point window::get_logical_size() const
{
	int w, h;
	get_logical_size(w, h);
	return {w, h};
}

void window::get_logical_size(int& w, int& h) const
{
#ifdef __EMSCRIPTEN__
	SDL_GetWindowSize(window_, &w, &h);
#else
	SDL_RenderGetLogicalSize(SDL_GetRenderer(window_), &w, &h);
#endif
}

uint32_t window::pixel_format()
{
	return pixel_format_;
}

window::operator SDL_Window*()
{
	return window_;
}

window::operator SDL_Renderer*()
{
	return SDL_GetRenderer(window_);
}

} // namespace sdl
