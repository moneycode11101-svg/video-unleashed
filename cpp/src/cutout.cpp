#include "vf_outputs.hpp"
#include <charconv>
#include <cstring>
#include <stb_image.h>
#include <stb_image_write.h>

namespace vf {
namespace {

struct Rgba {
    int width = 0;
    int height = 0;
    std::unique_ptr<stbi_uc, decltype(&stbi_image_free)> pixels{nullptr, stbi_image_free};

    explicit Rgba(const fs::path& path) {
        int channels;
        if (!stbi_info(path.c_str(), &width, &height, &channels) ||
            width <= 0 || height <= 0 || int64_t(width) * height > 128'000'000)
            throw std::runtime_error("Invalid or oversized image: " + path.string());
        pixels.reset(stbi_load(path.c_str(), &width, &height, &channels, STBI_rgb_alpha));
        if (!pixels) throw std::runtime_error("Cannot decode image: " + path.string());
    }

    uint8_t* at(int x, int y) const {
        return pixels.get() + (size_t(y) * width + x) * 4;
    }
};

void write_rgba(const fs::path& path, const Rgba& image, bool crop) {
    int x0 = 0, y0 = 0, x1 = image.width, y1 = image.height;
    if (crop) {
        x0 = image.width;
        y0 = image.height;
        x1 = y1 = 0;
        for (int y = 0; y < image.height; ++y) {
            const auto* row = image.at(0, y);
            for (int x = 0; x < image.width; ++x) {
                if (!row[x * 4 + 3]) continue;
                x0 = std::min(x0, x);
                y0 = std::min(y0, y);
                x1 = std::max(x1, x + 1);
                y1 = y + 1;
            }
        }
        if (!x1) {
            x0 = y0 = 0;
            x1 = image.width;
            y1 = image.height;
        }
    }
    std::vector<uint8_t> png;
    const auto collect = [](void* dest, void* data, int n) {
        auto* src = static_cast<uint8_t*>(data);
        auto& bytes = *static_cast<std::vector<uint8_t>*>(dest);
        bytes.insert(bytes.end(), src, src + n);
    };
    if (!stbi_write_png_to_func(collect, &png, x1 - x0, y1 - y0, 4,
                                image.at(x0, y0), image.width * 4) || png.empty())
        throw std::runtime_error("Cannot encode PNG");
    atomic_bytes(path, png.data(), png.size());
}

void difference(Rgba& src, const Rgba& background, int threshold) {
    if (src.width != background.width || src.height != background.height)
        throw std::runtime_error("Diff requires two aligned images of equal size");
    auto* p = src.pixels.get();
    const auto* q = background.pixels.get();
    for (size_t n = size_t(src.width) * src.height; n; --n, p += 4, q += 4) {
        int delta = 0;
        for (int c = 0; c < 4; ++c) delta = std::max(delta, std::abs(p[c] - q[c]));
        if (delta <= threshold) std::memset(p, 0, 4);
    }
}

using Color = std::array<double, 3>;

std::optional<Color> edge_color(const Rgba& image) {
    std::array<std::array<int, 256>, 3> counts{};
    int n = 0;
    auto add = [&](int x, int y) {
        const auto* p = image.at(x, y);
        if (p[3]) {
            for (int c = 0; c < 3; ++c) ++counts[c][p[c]];
            ++n;
        }
    };
    for (int x = 0; x < image.width; ++x) {
        add(x, 0);
        add(x, image.height - 1);
    }
    for (int y = 0; y < image.height; ++y) {
        add(0, y);
        add(image.width - 1, y);
    }
    if (!n) return std::nullopt;
    Color result{};
    for (int c = 0; c < 3; ++c) {
        auto item = [&](int index) {
            for (int v = 0; v < 256; ++v)
                if ((index -= counts[c][v]) < 0) return v;
            return 255;
        };
        result[c] = (item((n - 1) / 2) + item(n / 2)) * .5;
    }
    return result;
}

Color parse_color(std::string_view color) {
    if (color.size() != 7 || color[0] != '#') throw std::runtime_error("Use auto or #RRGGBB");
    unsigned value{};
    auto last = color.data() + color.size();
    auto [p, error] = std::from_chars(color.data() + 1, last, value, 16);
    if (error != std::errc{} || p != last) throw std::runtime_error("Use auto or #RRGGBB");
    return {double(value >> 16), double((value >> 8) & 255), double(value & 255)};
}

void key_color(Rgba& src, const Color& target, double tolerance, double feather) {
    const double low = tolerance * tolerance;
    const double high = (tolerance + feather) * (tolerance + feather);
    auto* p = src.pixels.get();
    for (size_t n = size_t(src.width) * src.height; n; --n, p += 4) {
        double r = p[0] - target[0], g = p[1] - target[1], b = p[2] - target[2];
        const double d2 = r * r + g * g + b * b;
        if (d2 <= low) p[3] = 0;
        else if (d2 < high) {
            double t = (std::sqrt(d2) - tolerance) / feather;
            p[3] = uint8_t(std::nearbyint(double(p[3]) * (t * t * (3 - 2 * t))));
        }
        if (!p[3]) std::memset(p, 0, 4);
    }
}

}

int cutout(const Args& args) {
    const bool diff = !args.pos.empty() && args.pos.front() == "diff";
    if (args.pos.empty() || (!diff && args.pos.front() != "key") ||
        args.pos.size() != (diff ? 3u : 2u))
        throw std::runtime_error("Expected cutout diff INPUT BACKGROUND or cutout key INPUT");
    const auto out = args.require("out");
    const auto src = asset_path({}, args.pos[1]);
    outputs::protect(out, {src});
    Rgba image(src);
    if (diff) {
        const int threshold = args.integer("threshold", 18);
        if (threshold < 0 || threshold > 255) throw std::runtime_error("Threshold must be in 0..255");
        const auto bg = asset_path({}, args.pos[2]);
        outputs::protect(out, {bg});
        difference(image, Rgba(bg), threshold);
    } else {
        const double tolerance = args.number("tolerance", 38);
        const double feather = args.number("feather", 8);
        if (!(tolerance >= 0 && tolerance <= 442 && feather >= 0 && feather <= 442))
            throw std::runtime_error("Expected tolerance and feather in 0..442");
        const auto color = args.get("color", "auto");
        const auto target = color == "auto" ? edge_color(image) : std::optional<Color>(parse_color(color));
        if (target) key_color(image, *target, tolerance, feather);
    }
    write_rgba(out, image, args.has("crop"));
    std::cout << out << '\n';
    return 0;
}

}
