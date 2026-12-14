#pragma once
#include "vf.hpp"
#include "vf_plugin.hpp"

namespace vf {
class PresetRegistry {
    struct Module;
    std::map<std::string, std::shared_ptr<Module>> modules_;
    std::map<std::string, std::string> trust_;
    fs::path root_;
    std::string job_, fonts_;
    std::string inspect(const json& shots, bool load);
public:
    PresetRegistry(const Args& args, fs::path presets_dir, fs::path job_dir, fs::path fonts_dir);
    std::string validate(const json& shots);
    void prepare(const json& shots);
    void draw(BLContext& ctx, const json& item, int frame, int total_frames, double fps, int width, int height) const;
};
}
