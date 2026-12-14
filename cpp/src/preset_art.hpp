#pragma once
#include "vf_render.hpp"
#include "vf_plugin.hpp"
#include <charconv>
#include <deque>
#include <mutex>
#include <sstream>
#include <tuple>

namespace vf::art {
// Callbacks lend image handles for one plugin invocation. Cache eviction may
// drop its own handles, but cannot invalidate pointers already lent to code.
class ImageScope {
    inline static thread_local ImageScope* active_ = nullptr;
    std::deque<BLImage> images_;
    ImageScope* previous_;
public:
    ImageScope() : previous_(active_) { active_ = this; }
    ImageScope(const ImageScope&) = delete;
    ImageScope& operator=(const ImageScope&) = delete;
    ~ImageScope() { active_ = previous_; }

    static const BLImage* retain(const BLImage& image) {
        if (!active_) throw std::runtime_error("Preset image requested outside a draw");
        active_->images_.push_back(image); // Shared pixels; stable deque element address.
        return &active_->images_.back();
    }
};

inline const json& data(const void* ptr) { return *static_cast<const json*>(ptr); }

inline double number(const void* ptr, const char* key, double fallback) {
    auto it = data(ptr).find(key);
    if (it == data(ptr).end() || it->is_null()) return fallback;
    if (it->is_boolean()) return it->get<bool>() ? 1.0 : 0.0;
    return it->get<double>();
}

inline const char* string(const void* ptr, const char* key, const char* fallback) {
    const auto it = data(ptr).find(key);
    if (it == data(ptr).end() || it->is_null()) return fallback;
    return it->get_ref<const std::string&>().c_str();
}

inline uint32_t parse_color(const json& obj) {
    if (obj.is_number_unsigned()) return obj.get<uint32_t>();
    auto value = obj.get<std::string>();
    if (value == "red") return 0xFFE01B22;
    if (value == "gold") return 0xFFCA9A44;
    if (value == "white") return 0xFFFFFFFF;
    if (value == "black") return 0xFF000000;
    if (value.starts_with('#')) value.erase(0, 1);
    uint32_t result = 0;
    auto end = value.data() + value.size();
    auto [pos, ec] = std::from_chars(value.data(), end, result, 16);
    if (value.size() != 6 || pos != end || ec != std::errc{})
        throw std::invalid_argument("Expected preset color #RRGGBB");
    return 0xFF000000u | result;
}

inline uint32_t color(const void* ptr, const char* key, uint32_t fallback) {
    auto it = data(ptr).find(key);
    return it == data(ptr).end() ? fallback : parse_color(*it);
}

inline const char* quote(const void* ptr, const char* side, double t, double* start) {
    const char* value = "";
    auto quotes = data(ptr).find("quotes");
    if (quotes != data(ptr).end()) {
        for (const auto& item : *quotes) {
            const auto at = item.value("at", 0.0);
            if (at <= t && item.value("side", "center") == side) {
                value = string(&item, "text", "");
                *start = at;
            }
        }
    }
    return value;
}

inline const BLFontFace& face(const VfFrameCtx* fc, const std::string& font) {
    thread_local std::map<std::array<std::string, 3>, BLFontFace> cache;
    std::array<std::string, 3> key{fc->job_dir, fc->fonts_dir, font};
    if (auto it = cache.find(key); it != cache.end()) return it->second;
    Args args;
    if (*fc->fonts_dir) args.opts["fonts"] = {fc->fonts_dir};
    BLFontData bytes;
    auto file = resolve_render_font(args, fc->job_dir, font);
    if (bytes.create_from_file(file.c_str(), BL_FILE_READ_MMAP_ENABLED) != BL_SUCCESS)
        throw std::runtime_error("Cannot load preset font");
    BLFontFace selected;
    int best = 10000;
    for (uint32_t i = 0; i < bytes.face_count(); ++i) {
        BLFontFace candidate;
        if (candidate.create_from_data(bytes, i) != BL_SUCCESS) continue;
        int delta = std::abs(int(candidate.weight()) - 700);
        if (delta < best) {
            best = delta;
            selected = candidate;
        }
    }
    if (best == 10000) throw std::runtime_error("No usable preset font face");
    if (cache.size() >= 8) cache.clear();
    return cache.emplace(std::move(key), std::move(selected)).first->second;
}

inline double width(const BLFont& font, std::string_view line) {
    BLGlyphBuffer glyphs;
    BLTextMetrics m{};
    if (glyphs.set_utf8_text(line.data(), line.size()) || font.get_text_metrics(glyphs, m) ||
        glyphs.has_invalid_chars() || glyphs.has_undefined_chars())
        throw std::invalid_argument("Font cannot shape preset text; supply a font covering these glyphs");
    return m.advance.x;
}

inline void paint(BLContext& ctx, const BLFont& font, std::string_view word, double x, double y,
                  double sw, uint32_t stroke, uint32_t fill, double unit) {
    if (sw > 0) {
        ctx.set_stroke_width(sw + unit * 1.5);
        ctx.stroke_utf8_text(BLPoint(x, y + 5 * unit), font, word.data(), word.size(), BLRgba32(0x74000000));
        ctx.set_stroke_width(sw);
        ctx.stroke_utf8_text(BLPoint(x, y), font, word.data(), word.size(), BLRgba32(stroke));
    }
    ctx.fill_utf8_text(BLPoint(x, y), font, word.data(), word.size(), BLRgba32(fill));
}

inline double text(BLContext* ctx, const VfFrameCtx* fc, const VfText* s) {
    const auto& props = data(fc->props);
    Strings lines;
    if (s->reveal_sec >= 0 && props.contains("lines") && !props["lines"].empty()) {
        lines = props["lines"].get<Strings>();
    } else {
        std::istringstream source(s->text);
        for (std::string line; std::getline(source, line);) {
            auto begin = line.find_first_not_of(" \t\r");
            if (begin != line.npos) lines.push_back(line.substr(begin, line.find_last_not_of(" \t\r") - begin + 1));
        }
    }
    if (lines.empty()) return 0;
    if (!(s->size > 0 && s->size <= 4096 && s->limit > 0 && s->stroke >= 0))
        throw std::invalid_argument("Invalid text geometry");
    const auto& type = face(fc, fc->str("font", s->font));
    BLFont font;
    if (font.create_from_face(type, float(s->size))) throw std::runtime_error("Cannot create preset font");
    double widest = 0;
    for (const auto& line : lines) widest = std::max(widest, width(font, line));
    const double factor = widest > s->limit ? s->limit / widest : 1;
    const double size = s->size * factor;
    if (factor < 1 && font.create_from_face(type, float(size))) throw std::runtime_error("Cannot resize preset text");
    if (!ctx) return widest * factor;
    const double leading = s->leading * size;
    const double block = (lines.size() - 1) * leading + size;
    const double top = s->cy - (s->anchor > 0 ? 0 : s->anchor < 0 ? block : block * .5);
    const double base = top + (size + font.metrics().cap_height) * .5;
    const auto sw = s->stroke * factor;
    std::map<std::string, uint32_t> marks;
    if (s->highlights && props.contains("highlight_words")) {
        const auto& words = props["highlight_words"];
        if (words.is_array()) {
            for (const auto& item : words)
                if (item.is_string() && !item.get_ref<const std::string&>().empty())
                    marks[item.get<std::string>()] = fc->ink("highlight_color", 0xFFCA9A44);
        } else if (words.is_object()) {
            for (const auto& [key, value] : words.items()) if (!key.empty()) marks[key] = parse_color(value);
        }
    }
    ctx->save();
    ctx->set_stroke_join(BL_STROKE_JOIN_ROUND);
    ctx->set_stroke_caps(BL_STROKE_CAP_ROUND);
    const double global = ctx->global_alpha();
    if (s->reveal_sec >= 0) {
        size_t count = 0, idx = 0;
        std::vector<Strings> split(lines.size());
        for (size_t row = 0; row < lines.size(); ++row) {
            std::istringstream is(lines[row]);
            for (std::string word; is >> word; ++count) split[row].push_back(std::move(word));
        }
        const double space = width(font, " ");
        const auto times = props.find("chunk_times");
        for (size_t row = 0; row < split.size(); ++row) {
            double line_w = 0;
            for (const auto& w : split[row]) line_w += width(font, w) + space;
            double x = s->cx - (line_w - space) * .5;
            for (const auto& word : split[row]) {
                const double at = times != props.end() && idx < times->size() ? times->at(idx).get<double>() :
                    s->reveal_sec * std::pow(double(idx) / std::max<size_t>(count, 1), .55);
                const double alpha = std::clamp((fc->time_sec - at) / .14, 0.0, 1.0);
                if (alpha > 0) {
                    auto fill = s->fill;
                    for (const auto& [part, value] : marks) if (word.find(part) != word.npos) { fill = value; break; }
                    ctx->set_global_alpha(global * alpha);
                    const double y = base + row * leading + 10 * fc->unit * (1 - alpha) * (1 - alpha);
                    paint(*ctx, font, word, x, y, sw, s->outline, fill, fc->unit);
                }
                x += width(font, word) + space;
                ++idx;
            }
        }
        if (font.create_from_face(type, float(118 * fc->unit))) throw std::runtime_error("Cannot create quote font");
        ctx->set_global_alpha(global * std::clamp(fc->time_sec / .25, 0.0, 1.0));
        for (const auto& [mark, y] : std::array<std::pair<const char*, double>, 2>{
            {{"“", top - 22 * fc->unit}, {"”", top + block + 162 * fc->unit}}})
            paint(*ctx, font, mark, s->cx - width(font, mark) * .5, y, 0, 0, 0xFFD0AA4C, fc->unit);
    } else {
        for (size_t row = 0; row < lines.size(); ++row) {
            const auto& line = lines[row];
            double x = s->cx - width(font, line) * .5;
            const auto y = base + row * leading;
            paint(*ctx, font, line, x, y, sw, s->outline, s->fill, fc->unit);
            size_t start = 0;
            while (start < line.size() && !marks.empty()) {
                size_t pos = line.npos, span = 0;
                uint32_t fill = 0;
                for (const auto& [part, value] : marks) {
                    size_t found = line.find(part, start);
                    if (found < pos || (found == pos && part.size() > span)) {
                        pos = found;
                        span = part.size();
                        fill = value;
                    }
                }
                if (pos == line.npos) break;
                double offset = pos ? width(font, std::string_view(line).substr(0, pos)) : 0;
                paint(*ctx, font, std::string_view(line).substr(pos, span), x + offset, y, 0, 0, fill, fc->unit);
                start = pos + span;
            }
        }
    }
    ctx->restore();
    return widest * factor;
}

inline fs::path resource(const VfFrameCtx* fc, const char* name) {
    if (!*name || std::string_view(name) == "procedural") return {};
    const fs::path src(name);
    if (src.is_absolute()) throw std::invalid_argument("Preset assets must be job-relative");
    for (const auto& p : src) if (p == "..") throw std::invalid_argument("Invalid preset asset");
    if (*fc->job_dir && fs::exists(fs::path(fc->job_dir) / src))
        return asset_path(fc->job_dir, src);
    if (const char* base = std::getenv("VU_ASSETS_DIR"); base && *base) {
        if (fs::exists(fs::path(base) / src)) return asset_path(base, src);
        if (fs::exists(fs::path(base) / src.filename())) return asset_path(base, src.filename());
        for (const auto& sub : {fs::path("core") / src.filename(), fs::path("overlay") / src.filename()})
            if (fs::exists(fs::path(base) / sub)) return asset_path(base, sub);
    }
    return {};
}

inline const BLImage* image(const VfFrameCtx* fc, const char* name, bool crop) {
    const auto path = resource(fc, name);
    if (path.empty()) return nullptr;
    thread_local std::map<std::pair<fs::path, bool>, BLImage> pictures;
    auto key = std::make_pair(path, crop);
    if (auto it = pictures.find(key); it != pictures.end()) return ImageScope::retain(it->second);
    BLImage img;
    if (img.read_from_file(path.c_str()) != BL_SUCCESS) throw std::runtime_error("Cannot decode preset image");
    if (crop && img.format() == BL_FORMAT_PRGB32) {
        BLImageData d;
        if (img.get_data(&d)) throw std::runtime_error("Cannot sample preset image");
        int x0 = img.width(), x1 = -1, y0 = img.height(), y1 = -1;
        for (int y = 0; y < img.height(); ++y) {
            const auto* row = static_cast<const uint8_t*>(d.pixel_data) + y * d.stride;
            for (int x = 0; x < img.width(); ++x) if (row[x * 4 + 3]) {
                x0 = std::min(x0, x);
                y0 = std::min(y0, y);
                x1 = std::max(x1, x);
                y1 = std::max(y1, y);
            }
        }
        if (x1 >= x0 && y1 >= y0) {
            BLImage clipped(x1 - x0 + 1, y1 - y0 + 1, BL_FORMAT_PRGB32);
            BLContext canvas(clipped);
            canvas.set_comp_op(BL_COMP_OP_SRC_COPY);
            if (canvas.blit_image(BLPointI(-x0, -y0), img) || canvas.end())
                throw std::runtime_error("Cannot crop preset image");
            img = std::move(clipped);
        }
    }
    if (pictures.size() >= 8) pictures.clear();
    return ImageScope::retain(pictures.emplace(key, std::move(img)).first->second);
}

inline const BLImage* image_tinted(const VfFrameCtx* fc, const char* name, uint32_t rgba, bool crop) {
    const auto path = resource(fc, name);
    if (path.empty()) return nullptr;
    thread_local std::map<std::tuple<fs::path, uint32_t, bool>, BLImage> tinted_cache;
    auto key = std::make_tuple(path, rgba, crop);
    if (auto it = tinted_cache.find(key); it != tinted_cache.end()) return ImageScope::retain(it->second);
    const BLImage* src = image(fc, name, crop);
    if (!src) return nullptr;
    BLImageData sd{};
    if (src->get_data(&sd) != BL_SUCCESS) throw std::runtime_error("Cannot read preset image");
    BLImage out(src->width(), src->height(), BL_FORMAT_PRGB32);
    BLImageData dd{};
    if (out.make_mutable(&dd) != BL_SUCCESS) throw std::runtime_error("Cannot allocate tinted image");
    const unsigned ta = (rgba >> 24) & 255u;
    const unsigned tr = (rgba >> 16) & 255u;
    const unsigned tg = (rgba >> 8) & 255u;
    const unsigned tb = rgba & 255u;
    for (int y = 0; y < sd.size.h; ++y) {
        const auto* sr = static_cast<const uint8_t*>(sd.pixel_data) + y * sd.stride;
        auto* dr = static_cast<uint8_t*>(dd.pixel_data) + y * dd.stride;
        for (int x = 0; x < sd.size.w; ++x) {
            const unsigned a = (sr[x * 4 + 3] * ta + 127u) / 255u;
            dr[x * 4 + 0] = uint8_t((a * tb + 127u) / 255u);
            dr[x * 4 + 1] = uint8_t((a * tg + 127u) / 255u);
            dr[x * 4 + 2] = uint8_t((a * tr + 127u) / 255u);
            dr[x * 4 + 3] = uint8_t(a);
        }
    }
    if (tinted_cache.size() >= 32) tinted_cache.clear();
    return ImageScope::retain(tinted_cache.emplace(std::move(key), std::move(out)).first->second);
}

inline const BLImage* film(const VfFrameCtx* fc, const char* name, double progress, uint32_t color) {
    const auto path = resource(fc, name);
    if (path.empty()) return nullptr;
    using Key = std::pair<fs::path, uint32_t>;
    using Frames = std::vector<BLImage>;
    static std::mutex lock;
    static std::map<Key, std::shared_ptr<Frames>> cache;
    thread_local std::shared_ptr<Frames> current;
    {
        std::lock_guard guard(lock);
        const Key key{path, color};
        if (auto it = cache.find(key); it != cache.end()) current = it->second;
        else {
            auto frames = std::make_shared<Frames>();
            Pipe pipe({"ffmpeg", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
                       "-protocol_whitelist", "file,pipe", "-i", path.string(), "-map", "0:v:0", "-t", "1.4",
                       "-vf", "fps=24,scale=900:300,format=rgba,alphaextract", "-frames:v", "34",
                       "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"}, "r");
            std::vector<uint8_t> alpha(900 * 300);
            while (auto n = pipe.read(alpha.data(), alpha.size())) {
                if (n != alpha.size()) throw std::runtime_error("Truncated brush frame");
                auto& img = frames->emplace_back(900, 300, BL_FORMAT_PRGB32);
                BLImageData d;
                if (img.make_mutable(&d)) throw std::runtime_error("Cannot create preset film");
                for (int y = 0; y < 300; ++y) {
                    auto* row = static_cast<uint8_t*>(d.pixel_data) + y * d.stride;
                    for (int x = 0; x < 900; ++x) {
                        const unsigned a = (alpha[y * 900 + x] * (color >> 24) + 127) / 255;
                        for (int c = 0; c < 3; ++c)
                            row[x * 4 + c] = uint8_t((a * ((color >> (c * 8)) & 255) + 127) / 255);
                        row[x * 4 + 3] = uint8_t(a);
                    }
                }
            }
            if (pipe.close() || frames->empty()) throw std::runtime_error("Cannot decode preset film");
            if (cache.size() >= 2) cache.clear();
            current = cache.emplace(key, std::move(frames)).first->second;
        }
    }
    return ImageScope::retain(current->at(size_t(std::clamp(progress, 0.0, 1.0) * (current->size() - 1))));
}
}
