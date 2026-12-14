#include "vf.hpp"
#include <blend2d/blend2d.h>
#include <cstdlib>
#include <cstring>
#define STBI_MAX_DIMENSIONS 65535
#define STB_IMAGE_IMPLEMENTATION
#include <stb_image.h>
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include <stb_image_write.h>

namespace vf {

namespace {
size_t pixel_count(int width, int height) {
    if (width < 1 || height < 1 || std::max(width, height) > 65535 ||
        int64_t(width) * height > 256'000'000)
        throw std::invalid_argument("Image dimensions out of range");
    return size_t(width) * height;
}

void check_image(const Image& image) {
    if (pixel_count(image.w, image.h) * 3 != image.rgb.size())
        throw std::invalid_argument("Image buffer size mismatch");
}

void collect_image(void* ctx, void* data, int n) {
    auto& dst = *static_cast<std::vector<uint8_t>*>(ctx);
    auto* p = static_cast<uint8_t*>(data);
    dst.insert(dst.end(), p, p + n);
}

std::pair<BLFont, fs::path> sheet_font(const fs::path& fonts_dir) {
    std::vector<fs::path> fonts;
    if (!fonts_dir.empty()) {
        const auto path = fs::absolute(fonts_dir) / "sans.ttf";
        if (fs::is_regular_file(path))
            fonts.push_back(asset_path({}, path));
    }
    if (auto* dir = std::getenv("VU_FONTS_DIR")) fonts.emplace_back(fs::path(dir) / "sans.ttf");
    for (const auto* name : {"/System/Library/Fonts/AppleSDGothicNeo.ttc",
                             "/System/Library/Fonts/Supplemental/Arial.ttf",
                             "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                             "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                             "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf"})
        fonts.emplace_back(name);
    for (const auto& path : fonts) {
        BLFontFace face;
        BLFont font;
        if (fs::is_regular_file(path) && !face.create_from_file(path.c_str(), BL_FILE_READ_MMAP_ENABLED) &&
            !font.create_from_face(face, 15.5f)) return {std::move(font), path};
    }
    throw std::runtime_error("No sheet font found; set VU_FONTS_DIR with sans.ttf");
}

void draw_label(Image& image, int x, int y, int width, const std::string& text, const BLFont& font) {
    BLImage line(width, 24, BL_FORMAT_XRGB32);
    BLContext ctx(line);
    if (ctx.fill_all(BLRgba32(0xFF101720)) ||
        ctx.fill_utf8_text(BLPointI(6, 18), font, text.c_str(), text.size(), BLRgba32(0xFFE0F3FE)) ||
        ctx.end()) throw std::runtime_error("Cannot render sheet label");
    BLImageData data;
    if (line.get_data(&data)) throw std::runtime_error("Cannot read sheet label");
    for (int row = 0; row < 24; ++row) {
        auto* src = reinterpret_cast<const uint32_t*>(static_cast<const uint8_t*>(data.pixel_data) + row * data.stride);
        auto* dst = image.rgb.data() + (size_t(y + row) * image.w + x) * 3;
        for (int col = 0; col < width; ++col) {
            const auto value = src[col];
            dst[3 * col] = uint8_t(value >> 16);
            dst[3 * col + 1] = uint8_t(value >> 8);
            dst[3 * col + 2] = uint8_t(value);
        }
    }
}
}

Image::Image(int width, int height) : w(width), h(height), rgb(3 * pixel_count(w, h)) {}

Image load_rgb(const fs::path& path) {
    const auto src = asset_path({}, path);
    int width = 0, height = 0;
    if (!stbi_info(src.c_str(), &width, &height, nullptr))
        throw std::invalid_argument("Cannot identify " + path.filename().string());
    pixel_count(width, height);
    std::unique_ptr<stbi_uc, decltype(&stbi_image_free)> decoded(
        stbi_load(src.c_str(), &width, &height, nullptr, 3), stbi_image_free);
    if (!decoded) throw std::invalid_argument("Cannot decode " + path.filename().string());
    Image result(width, height);
    std::memcpy(result.rgb.data(), decoded.get(), result.rgb.size());
    return result;
}

Image resize_rgb(const Image& src, int width, int height) {
    check_image(src);
    if (src.w == width && src.h == height) return src;
    Image dst(width, height);
    struct Sample { int i, j, weight; };
    auto grid = [](int input, int output) {
        std::vector<Sample> samples(output);
        for (int i = 0; i < output; ++i) {
            const auto p = std::clamp((i + .5) * input / output - .5, 0., double(input - 1));
            samples[i] = {int(p), std::min(int(p) + 1, input - 1), int((p - int(p)) * 256 + .5)};
        }
        return samples;
    };
    auto cols = grid(src.w, width), rows = grid(src.h, height);
    for (int y = 0; y < height; ++y) {
        auto [y0, y1, wy] = rows[y];
        auto* a = src.rgb.data() + 3 * size_t(y0) * src.w;
        auto* b = src.rgb.data() + 3 * size_t(y1) * src.w;
        auto* out = dst.rgb.data() + 3 * size_t(y) * width;
        for (auto [x0, x1, wx] : cols) {
            for (int k = 0; k < 3; ++k) {
                const int top = a[3 * x0 + k] * (256 - wx) + a[3 * x1 + k] * wx;
                const int bottom = b[3 * x0 + k] * (256 - wx) + b[3 * x1 + k] * wx;
                *out++ = uint8_t((top * (256 - wy) + bottom * wy + 32768) >> 16);
            }
        }
    }
    return dst;
}

void save_jpg(const fs::path& path, const Image& image, int quality) {
    check_image(image);
    std::vector<uint8_t> bytes;
    if (!stbi_write_jpg_to_func(collect_image, &bytes, image.w, image.h, 3, image.rgb.data(), quality) ||
        bytes.size() < 4) throw std::runtime_error("Cannot encode JPEG");
    atomic_bytes(path, bytes.data(), bytes.size());
}

void save_png(const fs::path& path, const Image& image) {
    check_image(image);
    std::vector<uint8_t> bytes;
    if (!stbi_write_png_to_func(collect_image, &bytes, image.w, image.h, 3,
                                image.rgb.data(), image.w * 3) || bytes.size() < 8)
        throw std::runtime_error("Cannot encode PNG");
    atomic_bytes(path, bytes.data(), bytes.size());
}

fs::path contact_sheet(const std::vector<Image>& tiles, const Strings& labels,
                       const fs::path& path, int cols, int tile_w, int tile_h, const fs::path& fonts_dir) {
    if (tiles.empty() || tiles.size() != labels.size() || cols < 1 ||
        tile_w < 1 || tile_h < 1 || tiles.size() > 65535)
        throw std::invalid_argument("Invalid contact sheet layout");
    cols = std::min(cols, int(tiles.size()));
    const int rows = (int(tiles.size()) + cols - 1) / cols;
    if (tile_w > 65500 / cols || tile_h > 65500 / rows - 24)
        throw std::invalid_argument("Contact sheet too large; increase sample interval");
    Image out(cols * tile_w, rows * (tile_h + 24));
    std::fill(out.rgb.begin(), out.rgb.end(), 17);
    const auto [font, font_path] = sheet_font(fonts_dir);
    for (size_t i = 0; i < tiles.size(); ++i) {
        const auto& tile = tiles[i];
        check_image(tile);
        const int x = int(i % cols) * tile_w, y = int(i / cols) * (tile_h + 24);
        const double s = std::min(double(tile_w) / tile.w, double(tile_h) / tile.h);
        const int w = std::clamp(int(std::round(s * tile.w)), 1, tile_w);
        const int h = std::clamp(int(std::round(s * tile.h)), 1, tile_h);
        const int left = x + (tile_w - w) / 2, top = y + (tile_h - h) / 2;
        Image scaled;
        if (tile.w != w || tile.h != h) scaled = resize_rgb(tile, w, h);
        const auto* data = scaled.rgb.empty() ? tile.rgb.data() : scaled.rgb.data();
        for (int j = 0; j < h; ++j)
            std::memcpy(out.rgb.data() + 3 * (size_t(top + j) * out.w + left),
                        data + 3 * size_t(w) * j, 3 * w);
        draw_label(out, x, y + tile_h, tile_w, labels[i], font);
    }
    save_jpg(path, out, 92);
    return font_path;
}
}
