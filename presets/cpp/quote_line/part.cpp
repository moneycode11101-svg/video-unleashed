#include "vf_plugin.hpp"

extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* f, const char*) {
    const double u = f->unit, cx = .5 * f->width, cy = f->num("y", 540) * u;
    const double reveal = .58 * f->total_frames / f->fps;
    ctx->translate(cx, cy);
    ctx->scale(1 + .016 * f->progress);
    VfText quote{f->str("text"), 0, 0, f->num("size", 72) * u, f->width * .84};
    quote.stroke = 5 * u;
    quote.leading = 1.42;
    quote.reveal_sec = f->num("reveal_sec", reveal < .8 ? .8 : reveal);
    quote.highlights = true;
    quote.font = "serif.ttf";
    f->label(ctx, quote);
}
