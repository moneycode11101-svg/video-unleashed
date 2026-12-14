#include "vf_plugin.hpp"

static double clamp(double p) { return p < 0 ? 0 : p > 1 ? 1 : p; }

extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* f, const char*) {
    const double u = f->unit, t = f->time_sec, cy = f->num("cy", 522) * u;
    const bool pair = __builtin_strcmp(f->str("mode", "single"), "pair") == 0;
    const double h = f->num("person_h", pair ? 535 : 560) * u * (1 + .014 * f->progress);
    auto person = [&](const char* side, const char* src, double x, const char* label, bool flip, double delay) {
        if (t < delay) return;
        const double cx = x * u, alpha = f->num("already_visible", 0) ? 1 : clamp((t - delay) / .30);
        ctx->save();
        ctx->set_global_alpha(alpha);
        ctx->translate(cx, cy);
        if (flip) ctx->scale(-1, 1);
        if (const auto* img = f->image(f, src, true)) {
            const double w = h * img->width() / img->height();
            ctx->blit_image(BLRect(-w * .5, -h * .5, w, h), *img);
        } else {
            const BLRgba32 shade(0xFFDCE0E8);
            ctx->fill_circle(0, -.22 * h, .165 * h, shade);
            ctx->fill_round_rect(-.27 * h, .02 * h, .54 * h, .48 * h, .165 * h, .165 * h, shade);
        }
        ctx->restore();
        double at = 0;
        const char* text = f->quote(f->props, side, t, &at);
        if (*text) {
            const double y = cy - .5 * h - 44 * u;
            ctx->set_global_alpha(alpha * clamp((t - at) / .15));
            f->label(ctx, {text, cx, y < 56 * u ? 56 * u : y, f->num("quote_size", 46) * u,
                           f->width * (pair ? .42 : .85), 0xFFFFFFFF, 0xFF000000, 7.5 * u, 1.24, -1});
        }
        if (*label) {
            ctx->set_global_alpha(alpha);
            f->label(ctx, {label, cx, cy + h * .5 + 17 * u, f->num("helper_size", 50) * u,
                           f->width * (pair ? .42 : .85), 0xFFCA9A44, 0xFF000000, 8 * u, 1.24, 1});
        }
        ctx->set_global_alpha(1);
    };
    if (!pair) {
        person("center", f->str("src"), f->num("x", 960), f->str("label"), f->num("flip", 0), 0);
        return;
    }
    person("left", f->str("left_src"), f->num("left_x", 545), f->str("left_label"),
           f->num("left_flip", 0), f->num("left_at", 0));
    person("right", f->str("right_src"), f->num("right_x", 1375), f->str("right_label"),
           f->num("right_flip", 0), f->num("right_at", 0));
    ctx->translate(.5 * f->width, cy);
    ctx->scale(u);
    ctx->set_stroke_join(BL_STROKE_JOIN_ROUND);
    const char* dir = f->str("arrow");
    const double start = f->num("arrow_at", .25);
    const bool left = !__builtin_strcmp(dir, "left");
    if ((left || !__builtin_strcmp(dir, "right")) && t > start) {
        const double d = 1 - clamp((t - start) / .18);
        ctx->save();
        if (left) ctx->scale(-1, 1);
        ctx->translate(-28 * d * d * d, 0);
        ctx->set_global_alpha(1 - d * d * d);
        const BLPoint points[] = {{-96, -16}, {44, -16}, {44, -44}, {96, 0}, {44, 44}, {44, 16}, {-96, 16}};
        ctx->set_stroke_width(10);
        ctx->stroke_polygon(points, 7, BLRgba32(0xFF000000));
        ctx->fill_polygon(points, 7, BLRgba32(0xFFFFFFFF));
        ctx->restore();
    }
    const double x = t - f->num("arrow_x_at", 1e20);
    if (x < 0) return;
    const double q = 1 - x / .10;
    const double peak = x < .10 ? 1.06 - .51 * q * q : 1.06 - .06 * clamp((x - .10) / .067);
    ctx->scale(peak);
    if (auto* mark = f->image(f, f->str("x_src", "assets/x-mark.png"), false)) {
        ctx->scale(f->num("arrow_x_scale", .42));
        ctx->blit_image(BLPoint(-.5 * mark->width(), -.5 * mark->height()), *mark);
    } else {
        ctx->set_stroke_width(22);
        ctx->set_stroke_caps(BL_STROKE_CAP_ROUND);
        ctx->stroke_line(-78, -78, 78, 78, BLRgba32(0xF5E01B22));
        ctx->stroke_line(78, -78, -78, 78, BLRgba32(0xF5E01B22));
    }
}
