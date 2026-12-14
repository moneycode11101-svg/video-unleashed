#pragma once

#include "vf_render.hpp"
#include "presets.hpp"
#include <blend2d/blend2d.h>

namespace vf::scene {
inline void check(BLResult result, const char* operation) {
    if (result != BL_SUCCESS)
        throw std::runtime_error(std::string(operation) + " failed (" + std::to_string(result) + ")");
}

inline double fraction(double value) {
    return std::clamp(value, 0.0, 1.0);
}

struct Cue {
    double start = 0, end = 0;
    std::string text;
};

struct TextLayer {
    BLImage bitmap;
    int x = 0, y = 0;
};

struct Project {
    fs::path root, fonts, primary;
    json data, style;
    int w = 0, h = 0, total = 0, workers = 0;
    double fps = 0, scale = 1;
    BLFontFace face;
    std::vector<Cue> cues;
    std::vector<int> starts;
    std::unique_ptr<PresetRegistry> presets;
    BLImage background;
    BLGradient vignette;
    fs::path bg_video, grain_video;
};

struct Frame {
    int index = 0, tick = 0;
    const json* shot = nullptr;
    std::vector<BLImage> media;
    BLImage ground, grain;
    std::vector<TextLayer> titles;
    TextLayer caption;
};

fs::path file(const fs::path& root, const fs::path& src);
BLRgba32 color(const json& value);
void prepare_type(Project& p);
std::vector<TextLayer> titles_for(const Project& p, const json& shot, const Args& args);
std::string caption_for(const Project& p, const json& shot, int frame);
TextLayer subtitle(const Project& p, const json& shot, const std::string& text);
bool uses_backdrop(const json& shot);
double grain_alpha(const json& shot);
void prepare_background(Project& p);
void blur_image(BLImage& target, double sigma);
void compose(const Project& p, const Frame& frame, BLImage& target);
}

namespace vf {
std::vector<fs::path> inspect_project(const Args&, scene::Project&, const fs::path&, double);
int verify_video(const fs::path&, int total, double fps);
}
