#include "render_detail.hpp"

#include <charconv>
#include <cstdlib>
#include <sstream>

namespace vf {
fs::path resolve_render_font(const Args& args, const fs::path& root, const std::string& name) {
    if (name.empty() || fs::path(name).filename() != name || name == "." || name == "..")
        throw std::invalid_argument("Font must be a file name");
    std::vector<fs::path> files{fs::path(args.get("fonts", (root / "fonts").string())) / name};
    if (auto dir = std::getenv("VU_FONTS_DIR"); dir && *dir)
        files.emplace_back(fs::path(dir) / name);
    for (auto path : {"/System/Library/Fonts/AppleSDGothicNeo.ttc", "/Library/Fonts/AppleGothic.ttf",
                      "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                      "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
                      "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"})
        files.emplace_back(path);
    for (const auto& path : files)
        if (fs::is_regular_file(path))
            return asset_path({}, path);
    throw std::runtime_error("No subtitle font. Supply --fonts with " + name);
}
}

namespace vf::scene {
BLRgba32 color(const json& value) {
    if (value.is_number_integer())
        return BLRgba32(value.get<uint32_t>());
    auto text = value.get<std::string>();
    static const std::map<std::string, uint32_t> named{
        {"black", 0xff000000}, {"white", 0xffffffff}, {"gold", 0xfff2c94c},
        {"red", 0xffff3b3b}, {"green", 0xff3ddc84}, {"transparent", 0}};
    if (auto it = named.find(text); it != named.end())
        return BLRgba32(it->second);
    if (text.starts_with('#'))
        text.erase(0, 1);
    if (text.size() == 3 || text.size() == 4) {
        auto short_hex = std::move(text);
        text.clear();
        for (char ch : short_hex)
            text.append(2, ch);
    }
    uint32_t c = 0;
    auto [end, err] = std::from_chars(text.data(), text.data() + text.size(), c, 16);
    if (err != std::errc{} || end != text.data() + text.size() || (text.size() != 6 && text.size() != 8))
        throw std::invalid_argument("Invalid color");
    return BLRgba32(text.size() == 6 ? c | 0xff000000u : (c >> 8) | (c << 24));
}

namespace {
BLFontFace open_face(const fs::path& path) {
    BLFontData data;
    check(data.create_from_file(path.c_str(), BL_FILE_READ_MMAP_ENABLED), "Load font");
    BLFontFace best;
    int error = 10000;
    for (uint32_t i = 0; i < data.face_count(); ++i) {
        BLFontFace face;
        if (face.create_from_data(data, i) == BL_SUCCESS) {
            auto delta = std::abs(int(face.weight()) - 600);
            if (delta < error) {
                error = delta;
                best = face;
            }
        }
    }
    if (error == 10000)
        throw std::runtime_error("No usable face in " + path.filename().string());
    return best;
}

BLFont scaled_font(const BLFontFace& face, double size) {
    if (!std::isfinite(size) || size <= 0 || size > 4096)
        throw std::invalid_argument("Invalid font size");
    BLFont font;
    check(font.create_from_face(face, float(size)), "Create font");
    return font;
}

BLTextMetrics metrics(const BLFont& font, std::string_view text) {
    BLGlyphBuffer run;
    check(run.set_utf8_text(text.data(), text.size()), "Decode UTF-8");
    BLTextMetrics m{};
    check(font.get_text_metrics(run, m), "Measure glyphs");
    if (run.has_invalid_chars() || run.has_undefined_chars() || run.has_invalid_font_data())
        throw std::invalid_argument("Missing or invalid glyph. Supply a matching font with --fonts");
    return m;
}

double text_advance(const BLFont& font, std::string_view text) {
    return metrics(font, text).advance.x;
}

struct Row {
    std::string text;
    size_t first, last;
};

std::vector<Row> wrap(const BLFont& font, const Strings& words, double limit) {
    struct Token { std::string text; size_t word; };
    std::vector<Token> tokens;
    for (size_t i = 0; i < words.size(); ++i) {
        const auto& word = words[i];
        if (text_advance(font, word) <= limit) {
            tokens.push_back({word, i});
            continue;
        }
        size_t from = 0;
        while (from < word.size()) {
            size_t end = from;
            while (end < word.size()) {
                auto next = end + 1;
                while (next < word.size() && (uint8_t(word[next]) & 0xc0) == 0x80)
                    ++next;
                if (text_advance(font, std::string_view(word).substr(from, next - from)) > limit) {
                    if (end == from)
                        throw std::invalid_argument("Glyph too large for caption");
                    break;
                }
                end = next;
            }
            tokens.push_back({word.substr(from, end - from), i});
            from = end;
        }
    }
    auto n = tokens.size();
    std::vector<double> cost(n + 1);
    std::vector<size_t> cuts(n);
    auto append = [&](std::string& line, size_t j) {
        if (!line.empty() && tokens[j - 1].word != tokens[j].word)
            line += ' ';
        line += tokens[j].text;
    };
    for (size_t i = n; i-- > 0;) {
        cost[i] = std::numeric_limits<double>::infinity();
        std::string line;
        for (size_t j = i; j < std::min(n, i + 100); ++j) {
            append(line, j);
            double remaining = limit - text_advance(font, line);
            if (remaining < 0 && i != j)
                break;
            double score = cost[j + 1] + remaining * remaining + 0.25 * limit * limit;
            if (score < cost[i]) {
                cost[i] = score;
                cuts[i] = j + 1;
            }
        }
    }
    std::vector<Row> result;
    for (size_t i = 0; i < n; i = cuts[i]) {
        std::string line;
        for (size_t j = i; j < cuts[i]; ++j)
            append(line, j);
        result.push_back({line, tokens[i].word, tokens[cuts[i] - 1].word});
    }
    return result;
}

double caption_size(const Project& p) {
    auto mode = p.style.value("mode", "editorial");
    return p.style.value("size", mode == "pill" ? 43.5 : 54.0) * p.h / 1080;
}

json highlights(const Project& p, const json& shot) {
    auto keys = shot.value("emphasis", shot.value("highlight_words", p.style.value("highlight_words", json::array())));
    if (keys.is_object())
        return keys;
    if (keys.is_string())
        keys = json::array({keys});
    json colors = json::object();
    for (const auto& k : keys)
        colors[k.get<std::string>()] = shot.value("highlight_color", p.style.value("highlight_color", "#CA9A44"));
    return colors;
}

void fill_words(BLContext& ctx, const BLFont& font, const std::string& row, double x, double y,
                BLRgba32 tint, const json& colors) {
    for (size_t i = 0; i < row.size();) {
        size_t pos = row.size(), count = 0;
        BLRgba32 match = tint;
        for (const auto& [word, value] : colors.items()) {
            if (word.empty())
                continue;
            size_t cur = row.find(word, i);
            if (cur < pos || (cur == pos && word.size() > count)) {
                pos = cur;
                count = word.size();
                match = color(value);
            }
        }
        auto length = pos == i ? count : pos - i;
        check(ctx.fill_utf8_text(BLPoint(x, y), font, row.data() + i, length, pos == i ? match : tint), "Fill text");
        x += text_advance(font, std::string_view(row).substr(i, length));
        i += length;
    }
}

TextLayer layer(const Project& p, const BLFontFace& face, const std::string& text, double size, double limit,
                double x, double y, BLRgba32 tint, double stroke, const json& marks,
                bool box = false, bool bottom = false) {
    if (text.empty())
        return {};
    if (!std::isfinite(stroke) || stroke < 0 || stroke > p.h || !std::isfinite(limit) || limit <= 0)
        throw std::invalid_argument("Invalid text dimensions");
    const auto font = scaled_font(face, size);
    std::vector<Row> rows;
    double width = 0;
    std::istringstream paragraphs(text);
    for (std::string line; std::getline(paragraphs, line);) {
        std::istringstream stream(line);
        Strings words;
        for (std::string word; stream >> word;)
            words.push_back(word);
        for (auto& row : wrap(font, words, limit)) {
            width = std::max(width, text_advance(font, row.text));
            rows.emplace_back(std::move(row));
        }
    }
    if (rows.empty())
        return {};
    BLBox ink(0., -.725 * size, 0., .195 * size);
    for (const auto& row : rows) {
        BLGlyphBuffer run;
        check(run.set_utf8_text(row.text.data(), row.text.size()), "Decode caption");
        check(font.shape(run), "Shape caption");
        BLPath outline;
        check(font.get_glyph_run_outlines(run.glyph_run(), outline), "Trace caption");
        if (!outline.is_empty()) {
            BLBox bounds;
            check(outline.get_bounding_box(&bounds), "Measure caption ink");
            ink.y0 = std::min(ink.y0, bounds.y0);
            ink.y1 = std::max(ink.y1, bounds.y1);
        }
    }
    double u = p.h / 1080.0;
    double leading = std::max(1.26 * size, ink.y1 - ink.y0 + stroke);
    int pad = int(std::ceil(stroke + std::max(18.0 * u, 0.32 * size)));
    int w = int(std::ceil(width)) + 2 * pad;
    double ink_h = std::max(size * .92, ink.y1 - ink.y0);
    int h = int(std::ceil((rows.size() - 1) * leading + ink_h)) + 2 * pad;
    if (h > p.h || w > p.w + 2 * pad)
        throw std::invalid_argument("Split the caption to fit the frame");
    BLImage bitmap(w, h, BL_FORMAT_PRGB32);
    BLContext ctx;
    check(ctx.begin(bitmap), "Create text layer");
    ctx.clear_all();
    if (box)
        ctx.fill_round_rect(BLRoundRect(0, 0, w, h, size * .12), BLRgba32(0xb80c0c0e));
    ctx.set_stroke_width(stroke);
    ctx.set_stroke_join(BL_STROKE_JOIN_ROUND);
    ctx.set_stroke_caps(BL_STROKE_CAP_ROUND);
    double top = pad + .5 * (ink_h - ink.y1 - ink.y0);
    if (stroke > 0) {
        BLImage shadow(w, h, BL_FORMAT_PRGB32);
        BLContext sctx;
        check(sctx.begin(shadow), "Create text shadow");
        sctx.clear_all();
        sctx.set_stroke_width(stroke);
        sctx.set_stroke_join(BL_STROKE_JOIN_ROUND);
        sctx.set_stroke_caps(BL_STROKE_CAP_ROUND);
        for (size_t i = 0; i < rows.size(); ++i) {
            const auto& row = rows[i].text;
            double left = (w - text_advance(font, row)) * .5;
            double baseline = top + leading * i;
            check(sctx.stroke_utf8_text(BLPoint(left, baseline + 3.0 * u), font, row.data(), row.size(),
                                        BLRgba32(0xa8000000)), "Text shadow");
        }
        check(sctx.end(), "Finish text shadow");
        blur_image(shadow, 6.0 * u);
        check(ctx.blit_image(BLPointI(0, 0), shadow), "Composite text shadow");
    }
    for (size_t i = 0; i < rows.size(); ++i) {
        const auto& row = rows[i].text;
        double left = (w - text_advance(font, row)) * .5;
        double baseline = top + leading * i;
        if (stroke > 0)
            check(ctx.stroke_utf8_text(BLPoint(left, baseline), font, row.data(), row.size(),
                                       BLRgba32(0xff000000)), "Text outline");
        fill_words(ctx, font, row, left, baseline, tint, marks);
    }
    check(ctx.end(), "Finish text layer");
    int left = std::clamp(int(std::lround(x - .5 * w)), std::min(0, p.w - w), std::max(0, p.w - w));
    int y0 = int(std::lround(bottom ? y - h + pad : y - h * .5));
    return {std::move(bitmap), left, std::clamp(y0, 0, p.h - h)};
}
}

void prepare_type(Project& p) {
    p.face = open_face(p.primary);
    json data = json::array();
    auto timed = [&](const std::string& name) {
        if (!p.data.contains(name + "_json"))
            return p.data.value(name, json::array());
        auto source = read_json(file(p.root, p.data.at(name + "_json").get<std::string>()));
        return source.is_object() ? source.at(name) : source;
    };
    if (p.style.contains("cues") && !p.style.at("cues").empty())
        data = p.style.at("cues");
    else if (p.data.contains("subtitles") && p.data["subtitles"].is_array() && !p.data["subtitles"].empty())
        data = p.data.at("subtitles");
    else
        data = timed("lines");
    bool words = data.empty();
    if (words)
        data = timed("words");
    if (!data.is_array())
        throw std::invalid_argument("Expected an array of text cues");
    std::vector<Cue> items;
    for (const auto& item : data) {
        double start = item.at("start"), end = item.at("end");
        if (start < 0 || end < start || end > (p.total + .5) / p.fps + .001 ||
            (!items.empty() && start < items.back().start))
            throw std::invalid_argument("Invalid caption timestamps");
        auto text = item.value("text", item.value("word", ""));
        if (!text.empty())
            items.push_back({start, end, text});
    }
    if (!words) {
        p.cues = std::move(items);
        return;
    }
    auto font = scaled_font(p.face, caption_size(p));
    for (size_t i = 0; i < items.size(); i += 64) {
        Strings line;
        for (size_t j = i; j < std::min(i + 64, items.size()); ++j)
            line.push_back(items[j].text);
        auto rows = wrap(font, line, .88 * p.w);
        if (std::adjacent_find(rows.begin(), rows.end(), [](const Row& a, const Row& b) {
                return a.last >= b.first;
            }) != rows.end()) {
            p.cues.insert(p.cues.end(), items.begin() + i, items.begin() + i + line.size());
            continue;
        }
        for (const auto& row : rows)
            p.cues.push_back({items[i + row.first].start, items[i + row.last].end, row.text});
    }
}

std::string caption_for(const Project& p, const json& shot, int frame) {
    // Arrays remain cue data; a project boolean supplies the per-shot default.
    const auto setting = p.data.find("subtitles");
    const bool enabled = setting == p.data.end() || !setting->is_boolean() || setting->get<bool>();
    if (!shot.value("subtitles", enabled) || (shot.contains("caption") && shot.at("caption") == false))
        return {};
    if (shot.contains("cap_mid") && shot.at("cap_mid").is_string())
        return shot.at("cap_mid");
    auto type = shot.at("type");
    if ((type == "captions" || type == "blank_center") && shot.contains("text"))
        return shot.at("text");
    if (shot.contains("caption") && shot.at("caption").is_string())
        return shot.at("caption");
    if (p.cues.empty())
        return shot.value("narration", "");
    double t = frame / p.fps;
    auto it = std::upper_bound(p.cues.begin(), p.cues.end(), t,
                               [](double tick, const Cue& cue) { return tick < cue.start; });
    if (it == p.cues.begin() || t >= (it - 1)->end)
        return {};
    return (it - 1)->text;
}

TextLayer subtitle(const Project& p, const json& shot, const std::string& text) {
    bool center = shot["type"] == "blank_center" || (shot.contains("cap_mid") && shot["cap_mid"] != false);
    auto mode = p.style.value("mode", "editorial");
    bool pill = mode == "pill" || mode == "paper" || mode == "unified";
    bool bottom = !center && !p.style.contains("y") && !pill;
    double y = center ? .5 * p.h : bottom ? p.style.value("y_bottom", 994.) * p.h / 1080 :
                                             p.style.value("y", .872) * p.h;
    return layer(p, p.face, text, center ? 60. * p.h / 1080 : caption_size(p), p.w * .88, p.w * .5, y,
                 color(p.style.value("color", json("#ffffff"))),
                 pill ? 0 : p.style.value("stroke_width", 11.) * p.h / 1080,
                 highlights(p, shot), pill && !center, bottom);
}

std::vector<TextLayer> titles_for(const Project& p, const json& shot, const Args& args) {
    std::vector<TextLayer> layers;
    auto label = [&](const json& item, double x, double y, double size, double limit, bool box, const json& tint) {
        if (item.is_null() || item == false)
            return;
        auto text = item.is_object() ? item.value("text", "") : item.get<std::string>();
        auto ink = color(tint);
        if (item.is_object()) {
            x = item.value("x", x);
            y = item.value("y", y);
            size = item.value("size", size / p.scale) * p.scale;
            ink = color(item.value("color", tint));
        }
        if (!text.empty())
            layers.push_back(layer(p, p.face, text, size, limit, x * p.w, y * p.h, ink, size * .11,
                                   highlights(p, shot), box));
    };
    auto kind = shot.at("type");
    if (kind == "head" || (kind == "card" && !shot.contains("src"))) {
        auto title = shot.value("text", shot.value("title", ""));
        auto font = shot.value("font", p.data.value("editorial", json::object()).value("head_font", "sans.ttf"));
        auto path = resolve_render_font(args, p.root, font);
        auto face = path == p.primary ? p.face : open_face(path);
        double size = shot.value("size", kind == "head" ? 116. : 102.6) * p.h / 1080;
        layers.push_back(layer(p, face, title, size, p.w * .88, p.w * .5, p.h * .5,
                               color(shot.value("color", json("#ffffff"))), size * .11, highlights(p, shot)));
    }
    if (kind == "split") {
        const auto& images = shot.at("images");
        auto labels = shot.value("labels", json::array());
        for (size_t i = 0; i < images.size(); ++i) {
            auto item = i < labels.size() ? labels[i] :
                        images[i].is_object() ? images[i].value("label", json(nullptr)) : json(nullptr);
            label(item, (i + .5) / images.size(), .16, p.h * .045, p.w * .84 / images.size(), true, "#ffffff");
        }
    }
    if (shot.contains("badge"))
        label(shot["badge"], .15, .11, p.h * .044, p.w * .9, true, "#fff48e");
    if (shot.contains("label"))
        label(shot["label"], .5, .72, p.h * .043, p.w * .9, true, "#ffffff");
    if (shot.contains("big_text"))
        label(shot["big_text"], .5, .44, p.h * .1, p.w * .9, false, "#ffffff");
    return layers;
}
}
