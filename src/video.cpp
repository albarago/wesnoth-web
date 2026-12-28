/*
	Copyright (C) 2003 - 2024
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

#include "video.hpp"

#include "display.hpp"
#include "draw_manager.hpp"
#include "font/sdl_ttf_compat.hpp"
#include "font/text.hpp"
#include "log.hpp"
#include "picture.hpp"
#include "preferences/general.hpp"
#include "sdl/input.hpp"
#include "sdl/point.hpp"
#include "sdl/texture.hpp"
#include "sdl/userevent.hpp"
#include "sdl/utils.hpp"
#include "sdl/window.hpp"
#include "widgets/menu.hpp" // for bluebg_style.unload_images

#ifdef TARGET_OS_OSX
#include "desktop/apple_video.hpp"
#include "game_version.hpp"
#endif

#include <SDL2/SDL_render.h> // SDL_Texture

#include <cassert>
#include <vector>

#ifdef __EMSCRIPTEN__
#include <algorithm>
#include <cmath>
#include <emscripten.h>

// Browser viewport and fullscreen helpers. The engine owns the canvas
// backing-store size (through SDL_SetWindowSize); the shell page only owns
// how that canvas is presented (centering and CSS fit-down). These helpers
// only report browser state and request fullscreen; they never resize the
// canvas themselves.
EM_JS(void, wesnoth_web_viewport_init, (), {
	if (Module.wesnothViewport) return;
	var vp = Module.wesnothViewport = { dirty: true, pending: false, density: window.devicePixelRatio };
	var mark = function() { vp.dirty = true; };
	var settle = function() { vp.pending = false; vp.dirty = true; vp.fullscreenChanged = true; };
	window.addEventListener("resize", mark);
	window.addEventListener("orientationchange", mark);
	if (window.visualViewport) window.visualViewport.addEventListener("resize", mark);
	if (screen.orientation && screen.orientation.addEventListener) {
		screen.orientation.addEventListener("change", mark);
	}
	["fullscreenchange", "webkitfullscreenchange", "fullscreenerror", "webkitfullscreenerror"]
		.forEach(function(name) { document.addEventListener(name, settle); });
	// Browsers may drop the WebGL context, typically while the page is in the
	// background. It only comes back if the default action is prevented.
	Module.canvas.addEventListener("webglcontextlost", function(event) {
		event.preventDefault();
		vp.graphicsLost = true;
		if (Module.wesnothGraphicsLost) Module.wesnothGraphicsLost(true);
	});
	Module.canvas.addEventListener("webglcontextrestored", function() {
		vp.graphicsRestored = true;
	});
});

// The context can already be gone before the event announcing it arrives.
EM_JS(int, wesnoth_web_graphics_lost, (), {
	var vp = Module.wesnothViewport;
	return vp && (vp.graphicsLost || (typeof GLctx !== "undefined" && GLctx && GLctx.isContextLost())) ? 1 : 0;
});

EM_JS(int, wesnoth_web_graphics_restored, (), {
	return Module.wesnothViewport.graphicsRestored ? 1 : 0;
});

EM_JS(void, wesnoth_web_graphics_recovered, (), {
	var vp = Module.wesnothViewport;
	vp.graphicsLost = vp.graphicsRestored = false;
	if (Module.wesnothGraphicsLost) Module.wesnothGraphicsLost(false);
});

EM_JS(int, wesnoth_web_viewport_take_dirty, (), {
	var vp = Module.wesnothViewport;
	if (!vp || (!vp.dirty && vp.density === window.devicePixelRatio)) return 0;
	vp.dirty = false;
	vp.density = window.devicePixelRatio;
	return 1;
});

// The browser can reject fullscreen or exit via Esc without resizing the SDL surface.
EM_JS(int, wesnoth_web_take_fullscreen_change, (), {
	var vp = Module.wesnothViewport;
	if (!vp || !vp.fullscreenChanged) return 0;
	vp.fullscreenChanged = false;
	return 1;
});

EM_JS(int, wesnoth_web_viewport_width, (), {
	return Math.max(1, Math.floor(window.innerWidth || document.documentElement.clientWidth || 1));
});

EM_JS(int, wesnoth_web_viewport_height, (), {
	return Math.max(1, Math.floor(window.innerHeight || document.documentElement.clientHeight || 1));
});

EM_JS(int, wesnoth_web_is_phone, (), {
	var coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
	var touch = coarse || (navigator.maxTouchPoints || 0) > 0;
	var shortSide = Math.min(screen.width || 0, screen.height || 0);
	return touch && shortSide > 0 && shortSide < 600 ? 1 : 0;
});

EM_JS(int, wesnoth_web_wants_retina, (), {
	return window.devicePixelRatio >= 1.5 &&
		new URLSearchParams(window.location.search).get("retina") !== "0";
});

// SDL uses this value for the drawable, while its window size and input
// coordinates stay in logical pixels. Only Wasm callers use this wrapper.
static int web_output_scale = 1;
extern "C" double __wrap_emscripten_get_device_pixel_ratio()
{
	return web_output_scale;
}

EM_JS(int, wesnoth_web_is_fullscreen, (), {
	return (document.fullscreenElement || document.webkitFullscreenElement) ? 1 : 0;
});

EM_JS(int, wesnoth_web_fullscreen_pending, (), {
	var vp = Module.wesnothViewport;
	return vp && vp.pending ? 1 : 0;
});

EM_JS(void, wesnoth_web_request_fullscreen, (int on), {
	var vp = Module.wesnothViewport;
	if (!vp || typeof Module.wesnothSetPlayDisplay !== "function") return;
	vp.pending = true;
	Promise.resolve(Module.wesnothSetPlayDisplay(!!on)).finally(function() {
		vp.pending = false;
		vp.dirty = true;
		vp.fullscreenChanged = true;
	});
});

// Publish the CSS presentation size of the canvas. The shell's
// presentCanvas() applies it (centered, fit into the viewport); without
// the shell, set it directly. SDL maps pointer input from this CSS size to
// the logical window (window->w / css width), exactly once.
EM_JS(void, wesnoth_web_present, (int w, int h), {
	Module.wesnothPresentSize = [w, h];
	if (typeof Module.wesnothPresentCanvas === "function") {
		Module.wesnothPresentCanvas();
	} else if (Module.canvas) {
		Module.canvas.style.width = w + "px";
		Module.canvas.style.height = h + "px";
	}
});
#endif

static lg::log_domain log_display("display");
#define LOG_DP LOG_STREAM(info, log_display)
#define ERR_DP LOG_STREAM(err, log_display)
#define WRN_DP LOG_STREAM(warn, log_display)
#define DBG_DP LOG_STREAM(debug, log_display)

namespace
{
/** The SDL window object. Will be null only if headless_. */
std::unique_ptr<sdl::window> window;

/** The main offscreen render target. */
texture render_texture_ = {};

/** The current offscreen render target. */
texture current_render_target_ = {};

bool headless_ = false; /**< running with no window at all */
bool testing_ = false; /**< running unit tests */
point test_resolution_ = {1024, 768}; /**< resolution for unit tests */
int refresh_rate_ = 0;
point game_canvas_size_ = {0, 0};
int pixel_scale_ = 1;
rect input_area_ = {};

#ifdef __EMSCRIPTEN__
bool emscripten_direct_render_fallback_ = false;

/*
 * Browser sizing policy.
 *
 * Three sizes are kept apart:
 *  - presentation: the CSS size of the canvas on the page, i.e. the mode the
 *    user sees and picks in Preferences (Fit = the viewport; a phone's Fit is
 *    the largest 16:9 inside it; a manual mode such as 800x540 is shown at
 *    exactly that size, centered on black).
 *  - logical: the SDL window size the engine uses for layout.
 *    Stock GUI2 dialogs have fixed minima above the nominal
 *    800x540 engine minimum (the title screen wants 860x560, Preferences
 *    800x616), and a dialog that cannot be sized raises a WML exception that
 *    ends the game. So the logical surface is the presentation scaled up
 *    uniformly until it covers 1280x720 (the stock default size); larger
 *    presentations use their own dimensions.
 *  - drawable: the canvas backing store, at 1× or 2× the logical size.
 */

/** Browser-only preference keys; native xresolution/yresolution are untouched. */
const std::string web_pref_fit = "browser_resolution_fit";
const std::string web_pref_x = "browser_xresolution";
const std::string web_pref_y = "browser_yresolution";

/** Presentation size currently applied (what the user sees). */
point web_presentation_ = {0, 0};

point web_min_presentation()
{
	return {preferences::min_window_width, preferences::min_window_height};
}

point web_layout_floor()
{
	return {preferences::def_window_width, preferences::def_window_height};
}

point web_viewport()
{
	return {std::max(1, wesnoth_web_viewport_width()), std::max(1, wesnoth_web_viewport_height())};
}

/** Fit presentation: whole viewport on desktop, largest 16:9 on phones. */
point web_fit_presentation()
{
	const point v = web_viewport();
	if(wesnoth_web_is_phone()) {
		int w = std::min(v.x, (v.y * 16) / 9);
		w = std::max(16, w - w % 16);
		return {w, (w * 9) / 16};
	}
	return v;
}

bool web_fit_mode()
{
	return preferences::get(web_pref_fit, true);
}

/** Presentation the policy wants now. A saved manual mode is never rewritten. */
point web_target_presentation()
{
	const point fit = web_fit_presentation();
	if(wesnoth_web_is_fullscreen() || web_fit_mode()) {
		return fit;
	}
	const int mx = preferences::get_as_attribute(web_pref_x).to_int();
	const int my = preferences::get_as_attribute(web_pref_y).to_int();
	if(mx <= 0 || my <= 0) {
		return fit;
	}
	// If the viewport has shrunk below the manual mode, show it scaled down
	// uniformly (same aspect, so the logical surface does not change).
	const point v = web_viewport();
	const double s = std::min({1.0,
		static_cast<double>(v.x) / mx, static_cast<double>(v.y) / my});
	return {std::max(1, static_cast<int>(mx * s)), std::max(1, static_cast<int>(my * s))};
}

/**
 * Logical surface for a mode: the mode itself if it covers the layout
 * floor, otherwise the mode scaled up uniformly until it does.
 */
point web_logical_for(const point& mode)
{
	const point p{std::max(1, mode.x), std::max(1, mode.y)};
	const point floor = web_layout_floor();
	const double k = std::max({1.0,
		static_cast<double>(floor.x) / p.x, static_cast<double>(floor.y) / p.y});
	return {
		// The small epsilon keeps exact multiples (688 * 1280/688) from
		// rounding up a pixel.
		std::max(floor.x, static_cast<int>(std::ceil(p.x * k - 1e-6))),
		std::max(floor.y, static_cast<int>(std::ceil(p.y * k - 1e-6)))
	};
}

struct web_layout
{
	point presentation;
	point logical;
};

int web_scale_for(const point& logical)
{
	// Limit the main framebuffer to about 8 million pixels and keep each
	// dimension within 4096 at 2×. Use the normal 1× surface for larger modes.
	constexpr int max_dimension = 2048;
	constexpr int max_logical_pixels = 2 * 1024 * 1024;
	return logical.x <= max_dimension && logical.y <= max_dimension
		&& logical.x * logical.y <= max_logical_pixels && wesnoth_web_wants_retina() ? 2 : 1;
}

web_layout web_target_layout()
{
	const point presentation = web_target_presentation();
	// Lay out at the unscaled manual mode, so shrinking the page below it
	// only rescales the presentation and never relayouts or clears.
	point mode = presentation;
	if(!wesnoth_web_is_fullscreen() && !web_fit_mode()) {
		const int mx = preferences::get_as_attribute(web_pref_x).to_int();
		const int my = preferences::get_as_attribute(web_pref_y).to_int();
		if(mx > 0 && my > 0) {
			mode = {mx, my};
		}
	}
	return {presentation, web_logical_for(mode)};
}
#endif

} // anon namespace

namespace video
{

// Non-public interface
void render_screen(); // exposed and used only in draw_manager.cpp

// Internal functions
static void init_window(bool hidden=false);
static void init_test_window();
static void init_fake();
static void init_test();
static bool update_framebuffer();
static bool update_test_framebuffer();
static point draw_offset();


void init(fake type)
{
	LOG_DP << "initializing video";
	if(SDL_WasInit(SDL_INIT_VIDEO)) {
		throw error("video subsystem already initialized");
	}
	if(SDL_InitSubSystem(SDL_INIT_VIDEO) < 0) {
		ERR_DP << "Could not initialize SDL_video: " << SDL_GetError();
		throw error("Video initialization failed");
	}

	switch(type) {
	case fake::none:
		init_window();
		break;
	case fake::no_window:
		init_fake();
		break;
	case fake::no_draw:
		init_test();
		break;
	case fake::hide_window:
		init_window(true);
		break;
	default:
		throw error("unrecognized fake type passed to video::init");
	}
}

void deinit()
{
	LOG_DP << "deinitializing video";

	// SDL_INIT_TIMER is always initialized at program start.
	// If it is not initialized here, there is a problem.
	assert(SDL_WasInit(SDL_INIT_TIMER));

	// Clear any static texture caches,
	// lest they try to delete textures after SDL_Quit.
	image::flush_cache();
	font::flush_texture_cache();
	render_texture_.reset();
	current_render_target_.reset();
#ifdef __EMSCRIPTEN__
	emscripten_direct_render_fallback_ = false;
#endif
	gui::menu::bluebg_style.unload_images();

	// Destroy the window, and thus also the renderer.
	window.reset();

	// Close the video subsystem.
	if(SDL_WasInit(SDL_INIT_VIDEO)) {
		LOG_DP << "quitting SDL video subsystem";
		SDL_QuitSubSystem(SDL_INIT_VIDEO);
	}
	if(SDL_WasInit(SDL_INIT_VIDEO)) {
		// This should not have been initialized multiple times
		throw error("video subsystem still initialized after deinit");
	}
}

bool headless()
{
	return headless_;
}

bool testing()
{
	return testing_;
}

void init_fake()
{
	LOG_DP << "running headless";
	headless_ = true;
	refresh_rate_ = 1;
	game_canvas_size_ = {800,600};
}

void init_test()
{
	testing_ = true;
	refresh_rate_ = 1;
	init_test_window();
}

/** Returns true if the buffer was changed */
bool update_test_framebuffer()
{
	if (!window) {
		throw("trying to update test framebuffer with no window");
	}

	bool changed = false;

	// TODO: code unduplication
	// Build or update the current render texture.
	if (render_texture_) {
		int w, h;
		SDL_QueryTexture(render_texture_, nullptr, nullptr, &w, &h);
		if (w != test_resolution_.x || h != test_resolution_.y) {
			// Delete it and let it be recreated.
			LOG_DP << "destroying old render texture";
			render_texture_.reset();
		}
	}
	if (!render_texture_) {
		LOG_DP << "creating offscreen render texture";
		render_texture_.assign(SDL_CreateTexture(
			*window,
			window->pixel_format(),
			SDL_TEXTUREACCESS_TARGET,
			test_resolution_.x, test_resolution_.y
		));
		LOG_DP << "updated render target to " << test_resolution_.x
			<< "x" << test_resolution_.y;
		changed = true;
	}

	pixel_scale_ = 1;
	game_canvas_size_ = test_resolution_;
	input_area_ = {{}, test_resolution_};

	// The render texture is always the render target in this case.
	force_render_target(render_texture_);
	return changed;
}

bool update_framebuffer()
{
	if (!window) {
		throw error("trying to update framebuffer with no window");
	}

	if (testing_) {
		return update_test_framebuffer();
	}

	bool changed = false;

	// Make sure we're getting values from the native window.
	SDL_SetRenderTarget(*window, nullptr);

#ifndef __EMSCRIPTEN__
	// Use integer scales even when a manually resized window is not an
	// exact multiple of the logical size.
	SDL_RenderSetIntegerScale(*window, SDL_TRUE);
#endif

	point osize(window->get_output_size());
	point wsize(window->get_size());
#ifdef __EMSCRIPTEN__
	const int scale = web_output_scale;
	const point lsize = wsize;
#else
	// Find max valid pixel scale at current output size.
	int max_scale = std::min(
		osize.x / preferences::min_window_width,
		osize.y / preferences::min_window_height);
	max_scale = std::min(max_scale, preferences::max_pixel_scale);

	// Determine best pixel scale according to preference and window size
	int scale = 1;
	if (preferences::auto_pixel_scale()) {
		// Try to match the default size (1280x720) but do not reduce below
		int def_scale = std::min(
			osize.x / preferences::def_window_width,
			osize.y / preferences::def_window_height);
		scale = std::min(max_scale, def_scale);
		// Otherwise reduce to keep below the max window size (1920x1080).
		int min_scale = std::min(
			osize.x / (preferences::max_window_width+1) + 1,
			osize.y / (preferences::max_window_height+1) + 1);
		scale = std::max(scale, min_scale);
	} else {
		scale = std::min(max_scale, preferences::pixel_scale());
	}
#endif
	// Cache it for easy access.
	if (pixel_scale_ != scale) {
		pixel_scale_ = scale;
		changed = true;
	}

#ifndef __EMSCRIPTEN__
	// Update logical size if it doesn't match the current resolution and scale.
	point lsize(window->get_logical_size());
	if (lsize.x != osize.x / scale || lsize.y != osize.y / scale) {
		if (!preferences::auto_pixel_scale() && scale < preferences::pixel_scale()) {
			LOG_DP << "reducing pixel scale from desired "
				<< preferences::pixel_scale() << " to maximum allowable "
				<< scale;
		}
		LOG_DP << "pixel scale: " << scale;
		LOG_DP << "overriding logical size";
		LOG_DP << "  old lsize: " << lsize;
		LOG_DP << "  old wsize: " << wsize;
		LOG_DP << "  old osize: " << osize;
		window->set_logical_size(osize.x / scale, osize.y / scale);
		lsize = window->get_logical_size();
		wsize = window->get_size();
		osize = window->get_output_size();
		LOG_DP << "  new lsize: " << lsize;
		LOG_DP << "  new wsize: " << wsize;
		LOG_DP << "  new osize: " << osize;
		float sx, sy;
		SDL_RenderGetScale(*window, &sx, &sy);
		LOG_DP << "  render scale: " << sx << ", " << sy;
	}
#endif
	// Cache it for easy access
	game_canvas_size_ = lsize;

	// Build or update the current render texture.
	if (render_texture_) {
		int w, h;
		SDL_QueryTexture(render_texture_, nullptr, nullptr, &w, &h);
		if (w != osize.x || h != osize.y) {
			// Delete it and let it be recreated.
			LOG_DP << "destroying old render texture";
			render_texture_.reset();
		} else {
			// This isn't currently used, but ensure it's accurate anyway.
			render_texture_.set_draw_size(lsize);
		}
	}
	if (!render_texture_
#ifdef __EMSCRIPTEN__
		&& !emscripten_direct_render_fallback_
#endif
	) {
		LOG_DP << "creating offscreen render texture";
		render_texture_.assign(SDL_CreateTexture(
			*window,
			window->pixel_format(),
			SDL_TEXTUREACCESS_TARGET,
			osize.x, osize.y
		));
		// This isn't really necessary, but might be nice to have attached
		render_texture_.set_draw_size(lsize);
		changed = true;
#ifdef __EMSCRIPTEN__
		if (!render_texture_) {
			WRN_DP << "render texture creation failed on web, "
			       << "falling back to direct window rendering";
			emscripten_direct_render_fallback_ = true;
		}
#endif
	}

	// Assign the render texture now. It will be used for all drawing.
#ifdef __EMSCRIPTEN__
	if (emscripten_direct_render_fallback_) {
		force_render_target({});
	} else {
		force_render_target(render_texture_);
	}
#else
	force_render_target(render_texture_);
#endif

	// By default input area is the same as the window area.
	input_area_ = {{}, wsize};

	rect active_area = to_output(draw_area());
	if (active_area.size() != osize) {
		LOG_DP << "render target offset: LT " << active_area.pos() << " RB "
		       << osize - active_area.size() - active_area.pos();
		// Translate active_area into display coordinates as input_area_
		input_area_ = {
			(active_area.pos() * wsize) / osize,
			(active_area.size() * wsize) / osize
		};
		LOG_DP << "input area: " << input_area_;
	}

	return changed;
}

void init_test_window()
{
	LOG_DP << "creating test window " << test_resolution_.x
		<< "x" << test_resolution_.y;

	uint32_t window_flags = 0;
	window_flags |= SDL_WINDOW_HIDDEN;
	// The actual window won't be used, as we'll be rendering to texture.

	uint32_t renderer_flags = 0;
	renderer_flags |= SDL_RENDERER_TARGETTEXTURE;
	// All we need is to be able to render to texture.

	window.reset(new sdl::window(
		"", 0, 0, test_resolution_.x, test_resolution_.y,
		window_flags, renderer_flags
	));

	update_test_framebuffer();
}

void init_window(bool hidden)
{
	// Position
	const int x = preferences::fullscreen() ? SDL_WINDOWPOS_UNDEFINED : SDL_WINDOWPOS_CENTERED;
	const int y = preferences::fullscreen() ? SDL_WINDOWPOS_UNDEFINED : SDL_WINDOWPOS_CENTERED;

	uint32_t window_flags = 0;

#ifdef __EMSCRIPTEN__
	// The engine is the only owner of the canvas backing store. The window
	// is deliberately not SDL_WINDOW_RESIZABLE: SDL's Emscripten backend
	// would otherwise reset the backing store from CSS on every browser
	// resize (clearing the frame even when the size is unchanged) and
	// compete with this policy. Browser fullscreen is also handled here,
	// not through SDL's canvas fullscreen strategy (which rescales the canvas).
	wesnoth_web_viewport_init();
	const web_layout layout = web_target_layout();
	const int w = layout.logical.x;
	const int h = layout.logical.y;
	web_output_scale = web_scale_for(layout.logical);
	window_flags |= SDL_WINDOW_ALLOW_HIGHDPI;
	// A browser page cannot start in fullscreen without a user gesture.
	preferences::_set_fullscreen(false);
#else
	// Dimensions
	const point res = preferences::resolution();
	const int w = res.x;
	const int h = res.y;

	// Add any more default flags here
	window_flags |= SDL_WINDOW_RESIZABLE;
	window_flags |= SDL_WINDOW_ALLOW_HIGHDPI;

	if(preferences::fullscreen()) {
		window_flags |= SDL_WINDOW_FULLSCREEN_DESKTOP;
	} else if(preferences::maximized()) {
		window_flags |= SDL_WINDOW_MAXIMIZED;
	}
#endif

	if(hidden) {
		LOG_DP << "hiding main window";
		window_flags |= SDL_WINDOW_HIDDEN;
	}

	uint32_t renderer_flags = SDL_RENDERER_ACCELERATED | SDL_RENDERER_TARGETTEXTURE;
	// Note: Emscripten previously disabled SDL_RENDERER_TARGETTEXTURE and
	// forced emscripten_direct_render_fallback_ = true because render targets
	// were unstable under PROXY_TO_PTHREAD (WebGL state was unreliable across
	// threads). With ASYNCIFY (main thread rendering), WebGL framebuffer
	// objects work correctly. If texture creation still fails at runtime,
	// the fallback logic in update_framebuffer() and window::update_render_textures()
	// will activate automatically.

	if(preferences::vsync()) {
		LOG_DP << "VSYNC on";
		renderer_flags |= SDL_RENDERER_PRESENTVSYNC;
	}

	// Initialize window
	window.reset(new sdl::window("", x, y, w, h, window_flags, renderer_flags));

	// It is assumed that this function is only ever called once.
	// If that is no longer true, then you should clean things up.
	assert(!render_texture_);

	PLAIN_LOG << "Setting mode to " << w << "x" << h;

	window->set_minimum_size(preferences::min_window_width, preferences::min_window_height);

	SDL_DisplayMode currentDisplayMode;
	SDL_GetCurrentDisplayMode(window->get_display_index(), &currentDisplayMode);
	refresh_rate_ = currentDisplayMode.refresh_rate != 0 ? currentDisplayMode.refresh_rate : 60;

	update_framebuffer();

#ifdef __EMSCRIPTEN__
	// Present only after SDL has created the window, so its creation-time
	// CSS probe is unaffected by our presentation size.
	web_presentation_ = layout.presentation;
	wesnoth_web_present(web_presentation_.x, web_presentation_.y);
	LOG_DP << "browser presentation " << web_presentation_ << ", logical " << layout.logical;
#endif
}

bool has_window()
{
	return bool(window);
}

point output_size()
{
	if (testing_) {
		return test_resolution_;
	}
	// As we are rendering via an abstraction, we should never need this.
	return window->get_output_size();
}

point window_size()
{
	if (testing_) {
		return test_resolution_;
	}
	return window->get_size();
}

rect game_canvas()
{
	return {0, 0, game_canvas_size_.x, game_canvas_size_.y};
}

point game_canvas_size()
{
	return game_canvas_size_;
}

point draw_size()
{
#ifdef __EMSCRIPTEN__
	if (emscripten_direct_render_fallback_ && !current_render_target_) {
		return game_canvas_size_;
	}
#endif
	return current_render_target_.draw_size();
}

rect draw_area()
{
#ifdef __EMSCRIPTEN__
	if (emscripten_direct_render_fallback_ && !current_render_target_) {
		return {0, 0, game_canvas_size_.x, game_canvas_size_.y};
	}
#endif
	return {0, 0, current_render_target_.w(), current_render_target_.h()};
}

point draw_offset()
{
	// As we are using SDL_RenderSetIntegerScale, there may be a slight
	// offset of the drawable area on the render target if the target size
	// is not perfectly divisble by the scale.
	// SDL doesn't provide any way of retrieving this offset,
	// so we just have to base our calculation on the known behaviour.
	point osize = output_size();
	point dsize = draw_size();
	if (dsize.x <= 0 || dsize.y <= 0) {
		return {};
	}
	point scale = osize / dsize;
	return (osize - (scale * dsize)) / 2;
}

rect output_area()
{
	point p = output_size();
	return {0, 0, p.x, p.y};
}

rect to_output(const rect& r)
{
	// Multiply r by integer scale, adding draw_offset to the position.
	point dsize = draw_size();
	point osize = current_render_target_
		? current_render_target_.get_raw_size()
		: output_size();
	if (dsize.x <= 0 || dsize.y <= 0 || osize.x <= 0 || osize.y <= 0) {
		return r;
	}
	point pos = (r.pos() * (osize / dsize)) + draw_offset();
	point size = r.size() * (osize / dsize);
	return {pos, size};
}

rect input_area()
{
	return input_area_;
}

int get_pixel_scale()
{
	return pixel_scale_;
}

int current_refresh_rate()
{
	// TODO: this should be more clever, depending on usage
	return refresh_rate_;
}

void force_render_target(const texture& t)
{
	texture target = t;
#ifdef __EMSCRIPTEN__
	if (emscripten_direct_render_fallback_ && target) {
		target.reset();
	}
#endif
	if (SDL_SetRenderTarget(get_renderer(), target)) {
#ifdef __EMSCRIPTEN__
		if (target) {
			WRN_DP << "failed to set render target on web; "
			       << "falling back to direct window rendering";
			WRN_DP << "last SDL error: " << SDL_GetError();
			emscripten_direct_render_fallback_ = true;
			render_texture_.reset();
			if (SDL_SetRenderTarget(get_renderer(), nullptr) == 0) {
				current_render_target_ = {};
				window->set_logical_size(game_canvas_size_);
				return;
			}
		}
#endif
		ERR_DP << "failed to set render target to "
			<< static_cast<void*>(target.get()) << ' '
			<< target.draw_size() << " / " << target.get_raw_size();
		ERR_DP << "last SDL error: " << SDL_GetError();
		throw error("failed to set render target");
	}
	current_render_target_ = target;

	if (testing_) {
		return;
	}

	// The scale factor gets reset when the render target changes,
	// so make sure it gets set back appropriately.
	if (!target) {
		DBG_DP << "rendering to window / screen";
		window->set_logical_size(game_canvas_size_);
	} else if (target == render_texture_) {
		DBG_DP << "rendering to primary buffer";
		window->set_logical_size(game_canvas_size_);
	} else {
		DBG_DP << "rendering to custom target "
			<< static_cast<void*>(target.get()) << ' '
			<< target.draw_size() << " / " << target.get_raw_size();
		window->set_logical_size(target.w(), target.h());
	}
}

void clear_render_target()
{
	force_render_target({});
}

void reset_render_target()
{
	force_render_target(render_texture_);
}

texture get_render_target()
{
	// This should always be up-to-date, but assert for sanity.
#ifndef __EMSCRIPTEN__
	assert(current_render_target_ == SDL_GetRenderTarget(get_renderer()));
#endif
	return current_render_target_;
}

// Note: this is not thread-safe.
// Drawing functions should not be called while this is active.
// SDL renderer usage is not thread-safe anyway, so this is fine.
void render_screen()
{
	if(headless_ || testing_) {
		// No need to present anything in this case
		return;
	}

	if(!window) {
		WRN_DP << "trying to render with no window";
		return;
	}

#ifdef __EMSCRIPTEN__
	if (emscripten_direct_render_fallback_) {
		SDL_RenderPresent(*window);
		return;
	}
#endif

	// This should only ever be called when the main render texture is the
	// current render target. It could be adapted otherwise... but let's not.
	if(SDL_GetRenderTarget(*window) != render_texture_) {
		ERR_DP << "trying to render screen, but current render texture is "
			<< static_cast<void*>(SDL_GetRenderTarget(*window))
			<< " | " << static_cast<void*>(current_render_target_.get())
			<< ". It should be " << static_cast<void*>(render_texture_.get());
		throw error("tried to render screen from wrong render target");
	}

	// Clear the render target so we're drawing to the window.
	clear_render_target();

	// Copy the render texture to the window.
	SDL_RenderCopy(*window, render_texture_, nullptr, nullptr);

	// Finalize and display the frame.
	SDL_RenderPresent(*window);

	// Reset the render target to the render texture.
	reset_render_target();
}

surface read_pixels(SDL_Rect* r)
{
	if (!window) {
		WRN_DP << "trying to read pixels with no window";
		return surface();
	}

	// This should be what we want to read from.
	texture& target = current_render_target_;

	// Make doubly sure.
	if (target != SDL_GetRenderTarget(*window)) {
		SDL_Texture* t = SDL_GetRenderTarget(*window);
		ERR_DP << "render target " << static_cast<void*>(target.get())
			<< ' ' << target.draw_size() << " / " << target.get_raw_size()
			<< " doesn't match window render target "
			<< static_cast<void*>(t);
		throw error("unexpected render target while reading pixels");
	}

	// Intersect the draw area with the given rect.
	rect r_clipped = draw_area();
	if (r) {
		r_clipped.clip(*r);
		if (r_clipped != *r) {
			DBG_DP << "modifying pixel read area from " << *r
			       << " to " << r_clipped;
			*r = r_clipped;
		}
	}

	// Convert the rect to output coordinates, if necessary.
	rect o = to_output(r_clipped);

	// Create surface and read pixels
	surface s(o.w, o.h);
	SDL_RenderReadPixels(*window, &o, s->format->format, s->pixels, s->pitch);
	return s;
}

surface read_pixels_low_res(SDL_Rect* r)
{
	if(!window) {
		WRN_DP << "trying to read pixels with no window";
		return surface();
	}
	surface s = read_pixels(r);
	if(r) {
		return scale_surface(s, r->w, r->h);
	} else {
		return scale_surface(s, draw_size().x, draw_size().y);
	}
}

void set_window_title(const std::string& title)
{
	assert(window);
	window->set_title(title);
}

void set_window_icon(surface& icon)
{
	assert(window);
	window->set_icon(icon);
}

SDL_Renderer* get_renderer()
{
	if(window) {
		return *window;
	} else {
		return nullptr;
	}
}

SDL_Window* get_window()
{
	return *window;
}

std::string current_driver()
{
	const char* const drvname = SDL_GetCurrentVideoDriver();
	return drvname ? drvname : "<not initialized>";
}

std::vector<std::string> enumerate_drivers()
{
	std::vector<std::string> res;
	int num_drivers = SDL_GetNumVideoDrivers();

	for(int n = 0; n < num_drivers; ++n) {
		const char* drvname = SDL_GetVideoDriver(n);
		res.emplace_back(drvname ? drvname : "<invalid driver>");
	}

	return res;
}

/**
 * Tests whether the given flags are currently set on the SDL window.
 *
 * @param flags               The flags to test, OR'd together.
 */
static bool window_has_flags(uint32_t flags)
{
	return window && (window->get_flags() & flags) != 0;
}

bool window_is_visible()
{
	return window_has_flags(SDL_WINDOW_SHOWN);
}

bool window_has_focus()
{
	return window_has_flags(SDL_WINDOW_MOUSE_FOCUS | SDL_WINDOW_INPUT_FOCUS);
}

bool window_has_mouse_focus()
{
	return window_has_flags(SDL_WINDOW_MOUSE_FOCUS);
}

std::vector<point> get_available_resolutions(const bool include_current)
{
	std::vector<point> result;

	if(!window) {
		return result;
	}

#ifdef __EMSCRIPTEN__
	{
		// Browser display modes are just the screen size, which can exceed
		// the page viewport. Offer presentation sizes from the engine
		// minimum (800x540) up to the automatic Fit size, which is the
		// maximum item. These are what the user sees; the logical surface
		// behind a small mode is larger (see web_logical_for).
		static const point ladder[] = {
			{800, 540}, {800, 600}, {960, 540}, {1024, 576}, {1024, 768}, {1152, 648},
			{1280, 720}, {1280, 800}, {1280, 1024}, {1366, 768}, {1440, 900},
			{1600, 900}, {1680, 1050}, {1920, 1080}, {1920, 1200},
			{2560, 1440}, {2560, 1600}, {3840, 2160},
		};
		const point min_res = web_min_presentation();
		const point fit = web_fit_presentation();
		for(const point& p : ladder) {
			if(p.x >= min_res.x && p.y >= min_res.y && p.x <= fit.x && p.y <= fit.y) {
				result.push_back(p);
			}
		}
		result.push_back(fit);
		if(include_current) {
			result.push_back(current_resolution());
		}
		std::sort(result.begin(), result.end());
		result.erase(std::unique(result.begin(), result.end()), result.end());
		return result;
	}
#endif

	const int display_index = window->get_display_index();

	const int modes = SDL_GetNumDisplayModes(display_index);
	if(modes <= 0) {
		PLAIN_LOG << "No modes supported";
		return result;
	}

	const point min_res(preferences::min_window_width, preferences::min_window_height);

	// The maximum size to which this window can be set. For some reason this won't
	// pop up as a display mode of its own.
	SDL_Rect bounds;
	SDL_GetDisplayBounds(display_index, &bounds);

	SDL_DisplayMode mode;

	for(int i = 0; i < modes; ++i) {
		if(SDL_GetDisplayMode(display_index, i, &mode) == 0) {
			// Exclude any results outside the range of the current DPI.
			if(mode.w > bounds.w && mode.h > bounds.h) {
				continue;
			}

			if(mode.w >= min_res.x && mode.h >= min_res.y) {
				result.emplace_back(mode.w, mode.h);
			}
		}
	}

	if(std::find(result.begin(), result.end(), min_res) == result.end()) {
		result.push_back(min_res);
	}

	if(include_current) {
		result.push_back(current_resolution());
	}

	std::sort(result.begin(), result.end());
	result.erase(std::unique(result.begin(), result.end()), result.end());

	return result;
}

point current_resolution()
{
	if (testing_) {
		return test_resolution_;
	}
#ifdef __EMSCRIPTEN__
	// The mode the user sees, not the (possibly larger) logical surface.
	if(web_presentation_.x > 0 && web_presentation_.y > 0) {
		return web_presentation_;
	}
#endif
	return point(window->get_size()); // Convert from plain SDL_Point
}

bool is_fullscreen()
{
	if (testing_) {
		return true;
	}
#ifdef __EMSCRIPTEN__
	return wesnoth_web_is_fullscreen() != 0;
#else
	return (window->get_flags() & SDL_WINDOW_FULLSCREEN_DESKTOP) != 0;
#endif
}

#ifdef __EMSCRIPTEN__
point browser_fit_resolution()
{
	return web_fit_presentation();
}

static void queue_browser_size_changed(const point& size)
{
	SDL_Event update{};
	update.window.type = SDL_WINDOWEVENT;
	update.window.event = SDL_WINDOWEVENT_SIZE_CHANGED;
	update.window.data1 = size.x;
	update.window.data2 = size.y;
	SDL_PushEvent(&update);
}

/**
 * Resize the drawable only when layout or density changes. A canvas resize
 * clears the WebGL frame, so also update CSS presentation and redraw.
 */
static bool apply_browser_resolution()
{
	if(!window || headless_ || testing_) {
		return false;
	}
	const web_layout layout = web_target_layout();
	const int scale = web_scale_for(layout.logical);
	const bool resized = point(window->get_size()) != layout.logical;
	const bool density_changed = web_output_scale != scale;
	bool changed = false;
	if(resized || density_changed) {
		LOG_DP << "browser layout " << layout.logical << " at " << scale << "x";
		web_output_scale = scale;
		window->set_size(layout.logical.x, layout.logical.y);
		changed = true;
	}
	if(layout.presentation != web_presentation_) {
		LOG_DP << "browser presentation " << web_presentation_ << " -> " << layout.presentation;
		web_presentation_ = layout.presentation;
		changed = true;
	}
	wesnoth_web_present(web_presentation_.x, web_presentation_.y);
	update_framebuffer();
	if(density_changed && !resized) {
		// SDL only sends SIZE_CHANGED for an SDL window resize. GUI2 needs
		// it for density changes too, to rebuild cached dialog textures.
		queue_browser_size_changed(layout.logical);
	}
	// SDL's web backend never sends EXPOSED, so redraw explicitly.
	draw_manager::invalidate_all();
	return changed;
}

bool browser_graphics_lost()
{
	return window && wesnoth_web_graphics_lost() != 0;
}

/** Wait for the browser to return the WebGL context, then rebuild everything drawn with it. */
static void recover_browser_graphics()
{
	WRN_DP << "WebGL context lost; waiting for the browser to restore it";
	while(!wesnoth_web_graphics_restored()) {
		emscripten_sleep(50);
	}
	window->replace_lost_renderer();
	texture::discard_all();
	image::flush_cache();
	font::flush_texture_cache();
	gui::menu::bluebg_style.unload_images();
	render_texture_.reset();
	current_render_target_.reset();
	emscripten_direct_render_fallback_ = false;
	update_framebuffer();
	wesnoth_web_graphics_recovered();
	// The same path as a density change: open dialogs and the map rebuild their buffers.
	queue_browser_size_changed(window->get_size());
	if(display* disp = display::get_singleton()) {
		disp->recalculate_minimap();
	}
	draw_manager::invalidate_all();
	WRN_DP << "WebGL context restored";
}

void sync_browser_viewport()
{
	if(!window || headless_ || testing_) {
		return;
	}
	if(browser_graphics_lost()) {
		recover_browser_graphics();
	}
	if(!wesnoth_web_viewport_take_dirty()) {
		return;
	}
	// Keep the preference in step with the real browser state (Esc exit,
	// denied request), but not while a request is still in flight.
	if(!wesnoth_web_fullscreen_pending()) {
		const bool fs = wesnoth_web_is_fullscreen() != 0;
		if(fs != preferences::fullscreen()) {
			preferences::_set_fullscreen(fs);
		}
	}
	apply_browser_resolution();
	if(wesnoth_web_take_fullscreen_change()) {
		queue_browser_size_changed(window->get_size());
	}
}
#endif

void set_fullscreen(bool fullscreen)
{
	if (headless_ || testing_) {
		return;
	}

#ifdef __EMSCRIPTEN__
	// Fullscreen the page (not the canvas), so the same viewport policy and
	// shell letterboxing apply; sync_browser_viewport() resizes on change.
	if(window) {
		wesnoth_web_request_fullscreen(fullscreen ? 1 : 0);
	}
#else
	// Only do anything if the current value differs from the desired value
	if (window && is_fullscreen() != fullscreen) {
		if (fullscreen) {
			window->full_screen();
		} else if (preferences::maximized()) {
			window->to_window();
			window->maximize();
		} else {
			window->to_window();
			window->restore();
		}
		update_buffers();
	}
#endif

	// Update the config value in any case.
	preferences::_set_fullscreen(fullscreen);
}

void toggle_fullscreen()
{
	set_fullscreen(!preferences::fullscreen());
}

bool set_resolution(const point& resolution)
{
#ifdef __EMSCRIPTEN__
	if(window && !headless_ && !testing_) {
		// Choosing the maximum (Fit) item selects automatic mode; anything
		// else is a manual mode that persists independently of later
		// viewport clamping.
		const bool was_fit = web_fit_mode();
		const point fit = web_fit_presentation();
		const bool fit_mode = resolution == fit;
		preferences::set(web_pref_fit, fit_mode);
		if(!fit_mode) {
			const point min_res = web_min_presentation();
			preferences::set(web_pref_x, std::max(resolution.x, min_res.x));
			preferences::set(web_pref_y, std::max(resolution.y, min_res.y));
		}
		LOG_DP << "browser resolution mode " << (fit_mode ? "fit" : "manual")
		       << " " << resolution;
		const bool changed = apply_browser_resolution();
		return changed || was_fit != fit_mode;
	}
#endif

	if(resolution == current_resolution()) {
		return false;
	}

	if(!window) {
		throw error("tried to set resolution with no window");
	}

	if(testing_) {
		LOG_DP << "resizing test resolution to " << resolution;
		test_resolution_ = resolution;
		return update_test_framebuffer();
	}

	window->restore();
	window->set_size(resolution.x, resolution.y);
	window->center();

	update_buffers();

	// Change the saved values in preferences.
	LOG_DP << "updating resolution to " << resolution;
	preferences::_set_resolution(resolution);
	preferences::_set_maximized(false);

	return true;
}

void update_buffers(bool autoupdate)
{
	if(headless_) {
		return;
	}

	LOG_DP << "updating video buffers";
	if(update_framebuffer() && autoupdate) {
		draw_manager::invalidate_all();
	}
}

std::pair<float, float> get_dpi()
{
	float hdpi = 0.0f, vdpi = 0.0f;
	if(window && SDL_GetDisplayDPI(window->get_display_index(), nullptr, &hdpi, &vdpi) == 0) {
#ifdef TARGET_OS_OSX
		// SDL 2.0.12 changes SDL_GetDisplayDPI. Function now returns DPI
		// multiplied by screen's scale factor. This part of code reverts
		// this multiplication.
		//
		// For more info see issue: https://github.com/wesnoth/wesnoth/issues/5019
		if(sdl::get_version() >= version_info{2, 0, 12}) {
			float scale_factor = desktop::apple::get_scale_factor(window->get_display_index());
			hdpi /= scale_factor;
			vdpi /= scale_factor;
		}
#endif
	}
	return { hdpi, vdpi };
}

std::vector<std::pair<std::string, std::string>> renderer_report()
{
	std::vector<std::pair<std::string, std::string>> res;
	SDL_Renderer* rnd;
	SDL_RendererInfo ri;

	if(window && (rnd = *window) && SDL_GetRendererInfo(rnd, &ri) == 0) {
		std::string renderer_name = ri.name ? ri.name : "<unknown>";

		if(ri.flags & SDL_RENDERER_SOFTWARE) {
			renderer_name += " (sw)";
		}

		if(ri.flags & SDL_RENDERER_ACCELERATED) {
			renderer_name += " (hw)";
		}

		std::string renderer_max = std::to_string(ri.max_texture_width) +
								   'x' +
								   std::to_string(ri.max_texture_height);

		res.emplace_back("Renderer", renderer_name);
		res.emplace_back("Maximum texture size", renderer_max);
		res.emplace_back("VSync", ri.flags & SDL_RENDERER_PRESENTVSYNC ? "on" : "off");
	}

	return res;
}

} // namespace video
