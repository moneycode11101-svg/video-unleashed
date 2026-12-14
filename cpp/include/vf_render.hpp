#pragma once

#include "vf.hpp"
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace vf {
fs::path resolve_render_font(const Args&, const fs::path& job_dir, const std::string& name = "sans.ttf");
json render_project(const Args&, const fs::path& project_path, const fs::path& out, double scale = 1.0);
void render_selected(const Args&, const fs::path& project, double scale, const std::vector<int>& frames,
                     const std::function<void(int, const uint8_t*, int, int)>& sink);
void mux_video(const fs::path& project, const fs::path& silent_movie, const fs::path& destination);
std::string select_encoder(const std::string& requested, int w, int h, double fps);
std::vector<std::string> encode_command(const fs::path& movie, const std::string& encoder, int w, int h, double fps);
}
