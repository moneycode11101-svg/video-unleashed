#pragma once
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iostream>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>
#include <nlohmann/json.hpp>

namespace vf {
namespace fs = std::filesystem;
using json = nlohmann::json;
using Strings = std::vector<std::string>;

struct Args {
    Strings pos;
    std::map<std::string, Strings> opts;
    bool has(const std::string& key) const;
    std::string get(const std::string& key, std::string fallback = {}) const;
    std::string require(const std::string& key) const;
    Strings all(const std::string& key) const;
    int integer(const std::string& key, int fallback) const;
    double number(const std::string& key, double fallback) const;
};

void check_path(const fs::path& path);
json read_json(const fs::path& path);
void write_json(const fs::path& path, const json& obj);
void atomic_bytes(const fs::path& path, const void* data, size_t len);
std::string sha256(std::string_view data);
std::string sha256_file(const fs::path& path);
fs::path asset_path(const fs::path& base, const fs::path& src);
double now_sec();

class Pipe {
    int fd_ = -1;
    int pid_ = -1;
    int status_ = -1;
public:
    Pipe(const Strings& cmd, const std::string& mode);
    Pipe(const Pipe&) = delete;
    Pipe& operator=(const Pipe&) = delete;
    ~Pipe();
    size_t read(void* data, size_t size);
    void write(const void* data, size_t size);
    int close();
};
int run(const Strings& cmd);
std::string capture(const Strings& cmd);

struct VideoInfo {
    int width = 0, height = 0;
    double fps = 0, duration = 0;
    int64_t frames = 0;
    bool audio = false;
    double audio_duration = 0;
};
VideoInfo probe(const fs::path& video);

struct Image {
    int w = 0, h = 0;
    std::vector<uint8_t> rgb;
    Image() = default;
    Image(int width, int height);
};
Image load_rgb(const fs::path& path);
Image resize_rgb(const Image& src, int width, int height);
void save_jpg(const fs::path& path, const Image& image, int quality = 90);
void save_png(const fs::path& path, const Image& image);
fs::path contact_sheet(const std::vector<Image>& tiles, const Strings& labels,
                       const fs::path& path, int cols = 4, int tile_w = 320, int tile_h = 180,
                       const fs::path& fonts_dir = {});

int render(const Args& args);
int frames(const Args& args);
int register_preset(const Args& args);
int qa(const Args& args);
int analyze(const Args& args);
int cutout(const Args& args);
int twin(const Args& args);
int sheet(const Args& args);
}
