#include "vf_plugin.hpp"

static double square(double p) { return p * p; }
static double ramp(double t, double length) { return t < length ? t / length : 1; }

extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* f, const char*) {
    const double t = f->time_sec, cx = .5 * f->width, u = f->unit;
    const auto* headline = f->str("headline");
    if (*headline && t > 0) {
        double scale = t < .117 ? 1.15 * (1 - square(1 - t / .117)) :
                       t < .183 ? 1 + .15 * square(1 - (t - .117) / .066) :
                       1 + .018 * ramp(t - .183, 3.5);
        ctx->save();
        ctx->translate(cx, f->num("y", 540) * u);
        ctx->scale(scale);
        double size = f->num("size", 117) * u;
        VfText title{headline, 0, 0, size, f->width * .88, 0xFFFFFFFF, 0xFF000000, 10 * size / 117};
        title.highlights = true;
        f->label(ctx, title);
        ctx->restore();
    }
    const double dt = t - f->num("x_at", 1e20);
    if (dt < 0) return;
    const double pop = dt < .10 ? 1.06 - .51 * square(1 - dt / .10) :
                       dt < .167 ? 1 + .06 * square(1 - (dt - .10) / .067) :
                       1 + .012 * ramp(dt - .167, 3);
    const double factor = f->num("x_scale", 1.02) * pop * u;
    ctx->translate(cx, f->num("x_y", 540) * u);
    ctx->scale(factor);
    if (auto* img = f->image(f, f->str("x_src", "assets/x-mark.png"), false)) {
        ctx->blit_image(BLPoint(-.5 * img->width(), -.5 * img->height()), *img);
    } else {
        ctx->set_stroke_caps(BL_STROKE_CAP_ROUND);
        for (int shadow = 1; shadow >= 0; --shadow) {
            ctx->set_stroke_width(shadow ? 40 : 34);
            const BLRgba32 c(shadow ? 0x63000000 : 0xF5E01B22);
            for (double sign = -1; sign <= 1; sign += 2)
                ctx->stroke_line(-228.8 * sign, -228.8 + 6 * shadow, 228.8 * sign, 228.8 + 6 * shadow, c);
        }
    }
}
