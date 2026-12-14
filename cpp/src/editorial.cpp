#include "render_detail.hpp"
#include "vf_outputs.hpp"

#include <cstring>
#include <numbers>

namespace vf::scene {
namespace {
using XY = std::array<double, 2>;

BLRgba32 shade(double alpha) {
    return BLRgba32(uint32_t(std::round(255 * fraction(alpha))) << 24);
}

void segment(BLContext& ctx, const BLImage& image, BLRect rect, XY focus, double zoom,
             bool contain = false, double radius = 0) {
    double sx = rect.w / image.width(), sy = rect.h / image.height();
    double scale = (contain ? std::min(sx, sy) : std::max(sx, sy)) * zoom;
    auto w = image.width() * scale;
    auto h = image.height() * scale;
    double x = rect.x + (rect.w - w) * (w > rect.w ? focus[0] : .5);
    double y = rect.y + (rect.h - h) * (h > rect.h ? focus[1] : .5);
    ctx.save();
    ctx.clip_to_rect(rect);
    if (radius > 0) {
        ctx.clip_to_rect(x, y, w, h);
        BLPattern texture(image, BL_EXTEND_MODE_PAD, BLMatrix2D(scale, 0, 0, scale, x, y));
        check(ctx.fill_round_rect(rect, radius, radius, texture), "Composite rounded frame");
    } else {
        check(ctx.blit_image(BLRect(x, y, w, h), image), "Composite image");
    }
    ctx.restore();
}

void backdrop(BLContext& ctx, const Project& p, const Frame& frame, const json& shot) {
    auto mode = shot.value("bg_mode", "editorial");
    if (shot.contains("bg") && shot.at("bg").is_string()) {
        ctx.save();
        ctx.set_comp_op(BL_COMP_OP_SRC_COPY);
        check(ctx.fill_all(color(shot.at("bg"))), "Initialize background");
        ctx.restore();
    } else if (mode == "editorial" || mode == "paper") {
        double angle = 2 * std::numbers::pi * frame.tick / (24 * p.fps);
        double dx = .008 * p.w * std::cos(angle);
        double dy = .009 * p.h * std::sin(angle);
        auto& ground = frame.ground ? frame.ground : p.background;
        ctx.save();
        ctx.set_comp_op(BL_COMP_OP_SRC_COPY);
        check(ctx.blit_image(BLRect(dx - .012 * p.w, dy - .014 * p.h, 1.024 * p.w, 1.028 * p.h), ground),
              "Composite background");
        ctx.restore();
        if (shot.contains("vignette") && shot.at("vignette") == false)
            return;
        ctx.fill_all(p.vignette);
    } else {
        ctx.fill_all(BLRgba32(0xff0b0b0d));
    }
}

void box_blur_rgba(uint8_t* pixels, int w, int h, intptr_t stride, double sigma) {
    if (w <= 1 || h <= 1 || !(sigma > 0.2))
        return;
    double ideal = std::sqrt(4.0 * sigma * sigma + 1.0);
    int wl = int(std::floor(ideal));
    if (wl % 2 == 0)
        --wl;
    wl = std::max(1, wl);
    int wu = wl + 2;
    double m_ideal = (12.0 * sigma * sigma - 3.0 * wl * wl - 12.0 * wl - 9.0) / (-4.0 * wl - 4.0);
    int m = std::clamp(int(std::lround(m_ideal)), 0, 3);
    int radii[3] = {(0 < m ? wl : wu) / 2, (1 < m ? wl : wu) / 2, (2 < m ? wl : wu) / 2};
    std::vector<uint8_t> a(size_t(w) * h * 4), b(size_t(w) * h * 4);
    for (int y = 0; y < h; ++y)
        std::memcpy(a.data() + size_t(y) * w * 4, pixels + y * stride, size_t(w) * 4);
    for (int pass = 0; pass < 3; ++pass) {
        int r = radii[pass];
        if (r <= 0)
            continue;
        int div = 2 * r + 1;
        for (int y = 0; y < h; ++y) {
            const uint8_t* src = a.data() + size_t(y) * w * 4;
            uint8_t* dst = b.data() + size_t(y) * w * 4;
            int s[4] = {src[0] * (r + 1), src[1] * (r + 1), src[2] * (r + 1), src[3] * (r + 1)};
            for (int j = 1; j <= r; ++j) {
                int idx = std::min(j, w - 1) * 4;
                for (int c = 0; c < 4; ++c)
                    s[c] += src[idx + c];
            }
            for (int x = 0; x < w; ++x) {
                int o = x * 4;
                for (int c = 0; c < 4; ++c)
                    dst[o + c] = uint8_t((s[c] + r) / div);
                int add_i = std::min(x + r + 1, w - 1) * 4;
                int rem_i = std::max(x - r, 0) * 4;
                for (int c = 0; c < 4; ++c)
                    s[c] += src[add_i + c] - src[rem_i + c];
            }
        }
        for (int x = 0; x < w; ++x) {
            int s[4] = {};
            const uint8_t* first = b.data() + x * 4;
            for (int c = 0; c < 4; ++c)
                s[c] = first[c] * (r + 1);
            for (int j = 1; j <= r; ++j) {
                const uint8_t* p = b.data() + (size_t(std::min(j, h - 1)) * w + x) * 4;
                for (int c = 0; c < 4; ++c)
                    s[c] += p[c];
            }
            for (int y = 0; y < h; ++y) {
                uint8_t* dst = a.data() + (size_t(y) * w + x) * 4;
                for (int c = 0; c < 4; ++c)
                    dst[c] = uint8_t((s[c] + r) / div);
                const uint8_t* add_p = b.data() + (size_t(std::min(y + r + 1, h - 1)) * w + x) * 4;
                const uint8_t* rem_p = b.data() + (size_t(std::max(y - r, 0)) * w + x) * 4;
                for (int c = 0; c < 4; ++c)
                    s[c] += add_p[c] - rem_p[c];
            }
        }
    }
    for (int y = 0; y < h; ++y)
        std::memcpy(pixels + y * stride, a.data() + size_t(y) * w * 4, size_t(w) * 4);
}

bool is_still_src(const json& shot) {
    if (!shot.contains("src") || !shot.at("src").is_string())
        return false;
    auto ext = outputs::lower_ext(fs::path(shot.at("src").get<std::string>()));
    return ext == ".jpg" || ext == ".jpeg" || ext == ".png" || ext == ".bmp" ||
           ext == ".webp" || ext == ".avif" || ext == ".tif" || ext == ".tiff";
}

void grade_pixels(BLImage& target) {
    BLImageData data{};
    if (target.make_mutable(&data) != BL_SUCCESS)
        return;
    constexpr double sat = .88, c = 1.04, b = .5 * (1. - c) * 255.;
    constexpr double m00 = (.2126 * (1. - sat) + sat) * c, m01 = .7152 * (1. - sat) * c, m02 = .0722 * (1. - sat) * c;
    constexpr double m10 = .2126 * (1. - sat) * c, m11 = (.7152 * (1. - sat) + sat) * c, m12 = .0722 * (1. - sat) * c;
    constexpr double m20 = .2126 * (1. - sat) * c, m21 = .7152 * (1. - sat) * c, m22 = (.0722 * (1. - sat) + sat) * c;
    for (int y = 0; y < data.size.h; ++y) {
        auto* row = static_cast<uint8_t*>(data.pixel_data) + y * data.stride;
        for (int x = 0; x < data.size.w; ++x) {
            uint8_t* px = row + x * 4;
            double bv = px[0], gv = px[1], rv = px[2];
            int nr = std::clamp(int(std::lround(m00 * rv + m01 * gv + m02 * bv + b)), 0, 255);
            int ng = std::clamp(int(std::lround(m10 * rv + m11 * gv + m12 * bv + b)), 0, 255);
            int nb = std::clamp(int(std::lround(m20 * rv + m21 * gv + m22 * bv + b)), 0, 255);
            px[0] = uint8_t(nb);
            px[1] = uint8_t(ng);
            px[2] = uint8_t(nr);
        }
    }
}

void grade(BLContext& ctx, BLImage& target, const json& shot, const BLRect& full) {
    const auto& kind = shot.at("type");
    bool default_grade = (kind == "video" || kind == "full") && !is_still_src(shot);
    auto style = shot.value("grade", default_grade ? "editorial_broll" : "none");
    if (style != "editorial_broll")
        return;
    ctx.save();
    ctx.set_comp_op(BL_COMP_OP_SOFT_LIGHT);
    ctx.fill_rect(full, BLRgba32(0x61c8913f));
    ctx.set_comp_op(BL_COMP_OP_DARKEN);
    ctx.fill_rect(full, BLRgba32(0x730d0a06));
    ctx.restore();
    check(ctx.flush(BL_CONTEXT_FLUSH_SYNC), "Flush before grade");
    grade_pixels(target);
}

void draw_media(BLContext& ctx, BLImage& target, const Project& p, const Frame& frame, int i, int n) {
    const auto& shot = *frame.shot;
    const auto& kind = shot.at("type");
    double w = p.w, h = p.h;
    BLRect full(0, 0, w, h);
    double u = std::min(w / 1920, h / 1080);
    double t = i / p.fps, k = double(i) / std::max(1, n - 1);
    auto cubic = [](double x) { return 1 - std::pow(1 - fraction(x), 3); };
    if (kind == "preset") {
        p.presets->draw(ctx, shot, i, n, p.fps, p.w, p.h);
        return;
    }
    if (kind == "split") {
        double cell = w / frame.media.size();
        auto& sources = shot.at("images");
        for (size_t j = 0; j < sources.size(); ++j) {
            auto& src = sources.at(j);
            BLRect dest(cell * j + 2, 0, cell - 4, h);
            auto focus = src.is_object() ? src.value("focus", XY{.5, .5}) : XY{.5, .5};
            auto zoom = src.is_object() ? src.value("zoom", 1.) : 1.;
            segment(ctx, frame.media[j], dest, focus, zoom, src.is_object() && src.value("fit", "") == "contain");
            if (shot.value("highlight_idx", -1) == int(j)) {
                ctx.set_stroke_width(std::max(2., .02 * h));
                ctx.stroke_rect(dest, BLRgba32(0xffffd441));
            }
        }
        return;
    }
    if (kind == "card" && shot.contains("gradient")) {
        const auto& colors = shot.at("gradient");
        if (!colors.is_array() || colors.size() < 2)
            throw std::invalid_argument("A gradient needs two or more colors");
        BLGradient gradient(BLLinearGradientValues(0, 0, w, h));
        for (size_t j = 0; j < colors.size(); ++j)
            gradient.add_stop(double(j) / (colors.size() - 1), color(colors[j]));
        ctx.fill_all(gradient);
    }
    if (frame.media.empty())
        return;
    const auto& image = frame.media.front();
    double ratio = double(image.width()) / image.height();
    auto focus = shot.value("focus", XY{.5, .5});
    auto end = shot.value("focus_end", focus);
    for (int j = 0; j < 2; ++j)
        focus[j] += k * (end[j] - focus[j]);
    bool contain = shot.value("fit", "cover") == "contain";
    if (kind == "box" || kind == "card_meme") {
        double pop = .88 + .12 * cubic(t / .6);
        double bw = shot.value("box_w", 1152.) * u * pop, bh = shot.value("box_h", 648.) * u * pop;
        if (!(bw > 0 && bh > 0))
            throw std::invalid_argument("Invalid box dimensions");
        double x = (w - bw) * .5, y = shot.value("box_y", 464.) * u + 6 * u * std::sin(t * 1.6) - bh * .5;
        ctx.save();
        ctx.set_global_alpha(fraction(t / .15));
        for (int j = 10; j > 0; --j) {
            double inset = j * 3 * u;
            ctx.fill_round_rect(BLRoundRect(x - inset, y + 14 * u - inset, bw + 2 * inset, bh + 2 * inset,
                                             10 * u + inset), BLRgba32(0x12000000));
        }
        if (kind == "card_meme")
            ctx.fill_rect(x - 6 * u, y - 6 * u, bw + 12 * u, bh + 12 * u, BLRgba32(0xffffffff));
        segment(ctx, image, BLRect(x, y, bw, bh), focus, 1 + .05 * k, contain, 10 * u);
        ctx.restore();
    } else if (kind == "meme" || kind == "card" || kind == "cut") {
        double mh = shot.value("meme_h", 648.) * u;
        double cy = shot.value("meme_y", 464.) * u, cx = w * .5;
        if (kind == "card") {
            double pop = t < .2 ? 1.15 * cubic(t / .2) : 1.15 - .15 * cubic((t - .2) * 7.5);
            mh = std::min(648., 1152. / ratio) * u * pop * (1 + .045 * std::tanh(std::max(0., t - .33) * .63));
        } else if (kind == "cut") {
            double rise = cubic(t * 3.75), breath = std::sin(std::max(0., t - .27) * 1.11);
            mh = 713 * u * ((1 + .05 * rise) / 1.05 + .01 * breath);
            cy = h * .5 + (25 - 35 * rise - 8 * breath) * u;
            cx = w * shot.value("x", .5) + 12 * u * breath;
        }
        if (mh <= 0)
            return;
        double mw = mh * ratio;
        BLRect dst(cx - mw / 2, cy - mh / 2, mw, mh);
        check(ctx.blit_image(dst, image), "Composite insert");
        if (kind == "card") {
            ctx.set_stroke_width(6 * u);
            ctx.stroke_rect(dst, BLRgba32(0xffffffff));
        }
    } else if (kind == "character") {
        segment(ctx, image, full, focus, 1.065 - .07 * cubic(t / .15));
        BLGradient lower(BLLinearGradientValues(0, h * .55, 0, h));
        lower.add_stop(0, shade(0));
        lower.add_stop(1, shade(.78));
        ctx.fill_all(lower);
    } else {
        double z0 = shot.value("_z0", 1.), z1 = shot.value("_z1", 1.);
        double zoom = z0 + (z1 - z0) * k;
        double sigma = (shot.value("scrim", "") == "blur" || shot.value("blur", 0.) > 0)
            ? std::clamp(shot.value("blur", 30.) * u, 0., 300.) : 0.;
        if (sigma > .1) {
            BLImage media_layer(p.w, p.h, BL_FORMAT_PRGB32);
            BLContext mctx;
            check(mctx.begin(media_layer), "Begin blur layer");
            mctx.set_pattern_quality(BL_PATTERN_QUALITY_BILINEAR);
            mctx.clear_all();
            segment(mctx, image, full, focus, zoom, contain);
            grade(mctx, media_layer, shot, full);
            check(mctx.end(), "Finish blur layer");
            blur_image(media_layer, sigma);
            check(ctx.blit_image(BLPointI(0, 0), media_layer), "Composite blurred media");
        } else {
            segment(ctx, image, full, focus, zoom, contain);
            grade(ctx, target, shot, full);
        }
    }
}

void accents(BLContext& ctx, const json& shot, double w, double h) {
    auto ink = BLRgba32(0xfff33b37);
    ctx.save();
    ctx.set_stroke_width(std::max(2., h / 100));
    ctx.set_stroke_caps(BL_STROKE_CAP_ROUND);
    if (shot.contains("circle") && shot["circle"] != false) {
        const auto& c = shot["circle"];
        double x = .5, y = .5, r = .18;
        if (c.is_array()) {
            x = c.at(0); y = c.at(1); r = c.at(2);
        } else if (c.is_object()) {
            x = c.value("x", .5); y = c.value("y", .5); r = c.value("r", c.value("radius", .18));
        }
        ctx.stroke_circle(w * x, h * y, r * std::min(w, h), ink);
    }
    if (shot.contains("arrow") && shot["arrow"] != false) {
        const auto& arrow = shot["arrow"];
        XY a{.2, .2}, b{.5, .5};
        if (arrow.is_array()) {
            a = {arrow.at(0), arrow.at(1)};
            b = {arrow.at(2), arrow.at(3)};
        } else if (arrow.is_object()) {
            a = arrow.value("from", a); b = arrow.value("to", b);
        }
        double x = a[0] * w, y = a[1] * h, tx = b[0] * w, ty = b[1] * h;
        ctx.stroke_line(x, y, tx, ty, ink);
        double theta = std::atan2(ty - y, tx - x);
        for (double angle : {theta - .5, theta + .5})
            ctx.stroke_line(tx, ty, tx - h * .05 * std::cos(angle), ty - h * .05 * std::sin(angle), ink);
    }
    ctx.restore();
}
}

void blur_image(BLImage& target, double sigma) {
    if (!(sigma > 0.2))
        return;
    int w = target.width(), h = target.height();
    if (w <= 1 || h <= 1)
        return;
    if (sigma >= 8.0 && w >= 160 && h >= 90) {
        int hw = std::max(2, w / 2), hh = std::max(2, h / 2);
        BLImage half;
        check(BLImage::scale(half, target, BLSizeI(hw, hh), BL_IMAGE_SCALE_FILTER_BILINEAR), "Downscale blur");
        BLImageData hd{};
        check(half.make_mutable(&hd), "Mutate half blur");
        box_blur_rgba(static_cast<uint8_t*>(hd.pixel_data), hd.size.w, hd.size.h, hd.stride, sigma * 0.5);
        BLImage up;
        check(BLImage::scale(up, half, BLSizeI(w, h), BL_IMAGE_SCALE_FILTER_BILINEAR), "Upscale blur");
        target = std::move(up);
        return;
    }
    BLImageData data{};
    check(target.make_mutable(&data), "Mutate blur");
    box_blur_rgba(static_cast<uint8_t*>(data.pixel_data), data.size.w, data.size.h, data.stride, sigma);
}

void prepare_background(Project& p) {
    check(p.background.create(p.w, p.h, BL_FORMAT_PRGB32), "Allocate matte");
    BLImageData data{};
    check(p.background.make_mutable(&data), "Access matte");
    uint32_t seed = 2026;
    auto random = [&] {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        return double(seed & 65535) / 65535 - .5;
    };
    int nx = p.w / 12 + 2, ny = p.h / 12 + 2;
    std::vector<double> notes(nx * ny);
    for (auto& v : notes)
        v = (random() + random() + random()) * 8.;
    for (int y = 0; y < p.h; ++y) {
        auto* row = reinterpret_cast<uint32_t*>(static_cast<uint8_t*>(data.pixel_data) + data.stride * y);
        double dy = y * 2.0 / (p.h - 1) - 1.;
        for (int x = 0; x < p.w; ++x) {
            int i = (y / 12) * nx + x / 12;
            double fx = (x % 12) / 12., fy = (y % 12) / 12.;
            double grain = std::lerp(std::lerp(notes[i], notes[i + 1], fx),
                                     std::lerp(notes[i + nx], notes[i + nx + 1], fx), fy);
            double dx = x * 2.0 / (p.w - 1) - 1.;
            int level = int(std::lround(24 + grain + 7.6 * random() - 6.5 * (dx * dx + dy * dy)));
            row[x] = 0xff000002u + 0x010101u * std::clamp(level, 8, 52);
        }
    }
    double x = p.w / 2., y = p.h / 2.;
    auto alpha = p.data.value("editorial", json::object()).value("vignette_alpha", .22);
    p.vignette = BLGradient(BLRadialGradientValues(x, y, x, y, std::hypot(p.w, p.h) * .58));
    p.vignette.add_stop(.45, shade(0));
    p.vignette.add_stop(.78, shade(alpha * .4));
    p.vignette.add_stop(1, shade(alpha));
}

void compose(const Project& p, const Frame& frame, BLImage& target) {
    const auto& shot = *frame.shot;
    int i = frame.tick - shot.at("_start").get<int>();
    int n = shot.at("_end").get<int>() - shot.at("_start").get<int>();
    BLContext ctx;
    check(ctx.begin(target), "Begin frame");
    ctx.set_pattern_quality(BL_PATTERN_QUALITY_BILINEAR);
    backdrop(ctx, p, frame, shot);
    draw_media(ctx, target, p, frame, i, n);
    const auto& kind = shot.at("type");
    bool grain_default = (kind == "video" || kind == "full" || kind == "image") && shot.contains("src");
    auto grain = shot.value("grain_alpha", grain_default ? .06 : 0.);
    if (frame.grain && grain > 0) {
        ctx.save();
        ctx.set_global_alpha(fraction(grain));
        ctx.set_comp_op(BL_COMP_OP_SCREEN);
        ctx.blit_image(BLRect(0, 0, p.w, p.h), frame.grain);
        ctx.restore();
    }
    auto scrim = shot.value("scrim", "");
    double dim = shot.value("dim", scrim == "dim" ? .60 : scrim == "blur" ? .28 : 0.);
    if (dim > 0)
        ctx.fill_all(shade(dim > 1 ? dim / 100 : dim));
    for (const auto& layer : frame.titles) {
        if (!layer.bitmap)
            continue;
        if (&layer == &frame.titles.front() && shot.at("type") == "head") {
            double t = i / p.fps;
            double zoom = t < .133 ? 1.35 - .39 * fraction(t / .133) : .96 + .04 * fraction((t - .133) / .1);
            double y = p.h * .5 - p.h * .016 * std::sin(std::max(0., t - .23) * .9);
            if (shot.value("motion", "") == "drop") {
                double hit = std::max(4., shot.value("hit_frame", p.fps * .36)) / p.fps;
                double d = (t - hit) / .133;
                y += p.h * (d < 0 ? -.13 * fraction(t / hit) : .074 * std::max(0., 1 - d));
                zoom = 1;
            }
            double w = layer.bitmap.width() * zoom, h = layer.bitmap.height() * zoom;
            ctx.blit_image(BLRect((p.w - w) * .5, y - h * .5, w, h), layer.bitmap);
        } else {
            ctx.blit_image(BLPointI(layer.x, layer.y), layer.bitmap);
        }
    }
    accents(ctx, shot, p.w, p.h);
    if (shot.contains("overlay_presets"))
        for (const auto& item : shot.at("overlay_presets"))
            p.presets->draw(ctx, item, i, n, p.fps, p.w, p.h);
    if (frame.caption.bitmap)
        check(ctx.blit_image(BLPointI(frame.caption.x, frame.caption.y), frame.caption.bitmap), "Draw subtitles");
    check(ctx.end(), "Finish frame");
}
}
