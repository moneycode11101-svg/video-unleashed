#include "vf_outputs.hpp"
#include <atomic>
#include <thread>

namespace vf {
namespace {

struct Tile {
    fs::path path;
    std::string label;
    Image image;
};

std::string field(const json& row, const std::string& key) {
    if (!row.is_object() || !row.contains(key)) return {};
    const auto& value = row.at(key);
    if (value.is_string()) return value.get<std::string>();
    return value.is_number() ? value.dump() : std::string{};
}

Tile resolve_tile(const json& row, const fs::path& base, size_t index) {
    Tile tile;
    bool online = false;
    std::string name;
    if (row.is_string()) {
        name = row.get<std::string>();
    } else if (row.is_object()) {
        for (const auto* key : {"local_path", "path", "file", "src", "image", "image_path", "local",
                                "preview_path", "thumb_path", "thumbnail", "thumb", "preview", "url"}) {
            const auto value = field(row, key);
            if (value.empty()) continue;
            if (value.find(':') != std::string::npos || value.starts_with("data:")) {
                online = true;
                continue;
            }
            name = value;
            break;
        }
    }
    if (!name.empty()) {
        if (name.find(':') != std::string::npos || name.starts_with("data:"))
            throw std::runtime_error("Sheet requires local image paths");
        tile.path = asset_path(base, name);
    } else if (!online) {
        throw std::runtime_error("Missing image path at item " + std::to_string(index + 1));
    }
    tile.label = "#" + std::to_string(index + 1);
    for (const auto* key : {"label", "title", "query", "name", "id"}) {
        const auto value = field(row, key);
        if (!value.empty()) {
            tile.label += " " + value;
            break;
        }
    }
    if (tile.label.find(' ') == std::string::npos) tile.label += " " + tile.path.filename().string();
    const auto license = field(row, "license");
    if (!license.empty()) tile.label += " " + license;
    return tile;
}

Image thumbnail(const fs::path& path) {
    constexpr int w = 342, h = 192;
    if (path.empty()) {
        Image placeholder(w, h);
        std::fill(placeholder.rgb.begin(), placeholder.rgb.end(), 36);
        return placeholder;
    }
    const auto ext = outputs::lower_ext(path);
    if (ext == ".mp4" || ext == ".mov" || ext == ".webm" || ext == ".mkv" || ext == ".webp" || ext == ".avif") {
        Image result(w, h);
        Pipe decoder({"ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
                      "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,webp_pipe,image2,image2pipe",
                      "-threads", "1", "-i", path.string(), "-map", "0:v:0", "-frames:v", "1",
                      "-filter_threads", "1", "-vf", "scale=342:192:force_original_aspect_ratio=decrease,pad=342:192:(ow-iw)/2:(oh-ih)/2",
                      "-pix_fmt", "rgb24", "-threads:v", "1", "-f", "rawvideo", "pipe:1"}, "r");
        if (decoder.read(result.rgb.data(), result.rgb.size()) != result.rgb.size() || decoder.close() != 0)
            throw std::runtime_error("Could not decode video thumbnail");
        return result;
    }
    Image image = load_rgb(path);
    const double scale = std::min(double(w) / image.w, double(h) / image.h);
    if (scale >= 1) return image;
    return resize_rgb(image, std::max(1, int(std::round(image.w * scale))),
                      std::max(1, int(std::round(image.h * scale))));
}

}

int sheet(const Args& args) {
    const double start = now_sec();
    const fs::path manifest = fs::absolute(args.require("manifest"));
    const fs::path dest = fs::absolute(args.require("out"));
    outputs::check_jpeg(dest);
    const int cols = args.integer("cols", 4);
    if (cols < 1 || cols > 64) throw std::runtime_error("Expected 1..64 columns");
    const auto doc = read_json(manifest);
    const json* rows = &doc;
    if (doc.is_object()) {
        for (const auto* key : {"items", "images", "files", "tiles", "rows", "entries"}) {
            if (doc.contains(key)) {
                rows = &doc.at(key);
                break;
            }
        }
    }
    if (!rows->is_array() || rows->empty() || rows->size() > 200)
        throw std::runtime_error("Sheet requires 1..200 entries");
    std::vector<Tile> tiles;
    std::vector<fs::path> sources{manifest};
    int placeholders = 0;
    for (const auto& row : *rows) {
        auto tile = resolve_tile(row, manifest.parent_path(), tiles.size());
        if (!tile.path.empty()) sources.push_back(tile.path);
        else ++placeholders;
        tiles.emplace_back(std::move(tile));
    }
    outputs::protect(dest, sources);
    const size_t parallelism = std::min<size_t>(4, tiles.size());
    std::atomic_size_t next{0};
    std::vector<std::exception_ptr> errors(parallelism);
    {
        std::vector<std::jthread> pool;
        for (size_t id = 0; id < parallelism; ++id) {
            pool.emplace_back([&, id] {
                try {
                    while (true) {
                        const auto slot = next.fetch_add(1);
                        if (slot >= tiles.size()) return;
                        tiles[slot].image = thumbnail(tiles[slot].path);
                    }
                } catch (...) {
                    errors[id] = std::current_exception();
                    next = tiles.size();
                }
            });
        }
    }
    for (const auto& error : errors) if (error) std::rethrow_exception(error);
    Strings labels;
    std::vector<Image> images;
    for (auto& tile : tiles) {
        labels.emplace_back(std::move(tile.label));
        images.emplace_back(std::move(tile.image));
    }
    const int columns = std::min(cols, int(tiles.size()));
    outputs::Scratch work(outputs::directory(dest.parent_path()));
    const auto result = work.path() / "sheet.jpg";
    contact_sheet(images, labels, result, columns, 342, 192);
    outputs::publish(result, dest);
    std::cout << json{{"out", dest.string()}, {"count", tiles.size()}, {"cols", columns},
                      {"rows", (int(tiles.size()) + columns - 1) / columns}, {"placeholders", placeholders},
                      {"total_sec", now_sec() - start}}.dump() << '\n';
    return 0;
}
}
