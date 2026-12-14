#include "vf_plugin.hpp"

extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* f, const char*) {
    const double t = f->time_sec - f->num("start_sec", 0), u = f->unit;
    const char* text = f->str("text");
    if (t <= 0 || !*text) return;
    double y = f->num("y", 540);
    if (t < .117) {
        const double p = 1 - t / .117;
        y += 8 - (f->num("drop_px", 90) + 8) * p * p;
    } else if (t < .183) {
        const double p = 1 - (t - .117) / .066;
        y += 8 * p * p;
    }
    const double zoom = 1 + .018 * (t < .183 ? 0 : t > 3.683 ? 1 : (t - .183) / 3.5);
    ctx->set_global_alpha(t < .055 ? t / .055 : 1);
    ctx->translate(f->width * .5, y * u);
    ctx->scale(zoom);
    f->label(ctx, {text, 0, 0, f->num("size", 100) * u, f->width * .86,
                   f->ink("color", 0xFFE01B22), f->ink("stroke_color", 0xFFFFFFFF),
                   f->num("stroke_width", 20) * u});
}
