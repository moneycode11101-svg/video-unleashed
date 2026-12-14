#include "vf_plugin.hpp"

static double square(double x) { return x * x; }

extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* f, const char*) {
    const char* text = f->str("text");
    if (!*text) return;
    const double u = f->unit, t = f->time_sec, drift = 1 + .018 * f->progress;
    const double size = f->num("size", 104) * u;
    VfText label{text, 0, 0, size, f->width * .8};
    label.stroke = 10 * u;
    const double tw = f->label(nullptr, label);
    const double dur = f->num("brush_sec", .67);
    const double q = t / (dur < .05 ? .05 : dur);
    const double p = q < 1 ? q : 1;
    const double bw = (tw * 1.54 < 620 * u ? 620 * u : tw * 1.54) * drift;
    const double bh = size * 2.65 < bw * .3 ? bw * .3 : size * 2.65;
    const uint32_t tint = (f->ink("brush_color", 0xFFE01B22) & 0x00FFFFFF) | 0xEE000000;
    ctx->translate(f->width * .5, f->num("y", 535) * u);
    if (auto* mask = f->film(f, f->str("brush_src", "assets/brush.mov"), p, tint)) {
        ctx->blit_image(BLRect(-bw * .5, -bh * .5, bw, bh), *mask);
    } else if (p > 0) {
        const double sweep = 1 - (1 - p) * (1 - p) * (1 - p);
        ctx->save();
        ctx->clip_to_rect(BLRect(-bw * .5, -bh * .5, bw * sweep, bh));
        ctx->fill_round_rect(-bw * .5, -.72 * size, bw, 1.44 * size, 18 * u, 18 * u, BLRgba32(tint));
        ctx->restore();
    }
    const double dt = t - f->num("text_at", .08);
    if (dt <= 0) return;
    const double scale = dt < .11 ? 1.12 * (1 - square(1 - dt / .11)) :
                         dt < .18 ? 1 + .12 * square(1 - (dt - .11) / .07) : 1;
    ctx->scale(scale * drift);
    f->label(ctx, label);
}
