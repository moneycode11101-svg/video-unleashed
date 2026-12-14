#include "vf_plugin.hpp"

extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* f, const char*) {
    const double t = f->time_sec, w = f->width, h = f->height, u = f->unit;
    const double slit = f->num("slit_sec", .12), open = f->num("open_sec", .35);
    const double hold = slit + open + f->num("scan_hold_sec", 1.30), out = f->num("scan_out_sec", .35);
    if (t >= hold + out) return;
    if (t < slit) {
        const double p = 1 - t / slit;
        const double bw = w * (1 - .86 * p * p * p), bh = 5 * u < 2 ? 2 : 5 * u;
        ctx->fill_all(BLRgba32(0xFF000000));
        for (int k = 12; k >= 1; --k) {
            const double dx = k * 2.4 * u, dy = k * 1.1 * u;
            ctx->fill_rect((w - bw) * .5 - dx, (h - bh) * .5 - dy, bw + 2 * dx, bh + 2 * dy,
                           BLRgba32(uint32_t((16 - k) * 2) << 24 | 0xF0F6FF));
        }
        ctx->fill_rect((w - bw) * .5, (h - bh) * .5, bw, bh, BLRgba32(0xFFFFFFFF));
        return;
    }
    if (t < slit + open) {
        const double p = 1 - (t - slit) / open;
        const double shutter = .498 * h * p * p * p;
        ctx->fill_rect(0, 0, w, shutter, BLRgba32(0xFF000000));
        ctx->fill_rect(0, h - shutter, w, shutter, BLRgba32(0xFF000000));
        ctx->set_comp_op(BL_COMP_OP_SCREEN);
        ctx->set_global_alpha(.48 * __builtin_pow(p, 4.8));
        ctx->fill_rect(0, shutter, w, h - 2 * shutter, BLRgba32(0xFFFFFFFF));
    }
    ctx->set_comp_op(BL_COMP_OP_OVERLAY);
    ctx->set_global_alpha(t <= hold ? .6 : .6 * (1 - (t - hold) / out));
    const int step = h < 540 ? 2 : int(4 * h / 1080 + .5);
    for (int y = 0; y < f->height; y += step) {
        ctx->fill_rect(BLRectI(0, y, f->width, step / 2), BLRgba32(0x5A000000));
        ctx->fill_rect(BLRectI(0, y + step / 2, f->width, 1), BLRgba32(0x16FFFFFF));
    }
}
