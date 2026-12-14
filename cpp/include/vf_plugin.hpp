#pragma once
#include <blend2d/blend2d.h>

struct VfText {
    const char* text;
    double cx, cy, size, limit;
    uint32_t fill = 0xFFFFFFFF;
    uint32_t outline = 0xFF000000;
    double stroke = 0;
    double leading = 1.18;
    int anchor = 0;
    double reveal_sec = -1;
    bool highlights = false;
    const char* font = "sans.ttf";
};

struct VfFrameCtx {
    int width, height, frame_idx, total_frames;
    double fps, time_sec, progress, unit;
    const char* job_dir;
    const char* fonts_dir;
    const void* props;
    double (*number)(const void*, const char*, double);
    const char* (*string)(const void*, const char*, const char*);
    uint32_t (*color)(const void*, const char*, uint32_t);
    const char* (*quote)(const void*, const char*, double, double*);
    double (*text)(BLContext*, const VfFrameCtx*, const VfText*);
    // Returned image/film/tint pointers stay valid until this vf_render_frame
    // call returns, including cache eviction. Do not retain them across calls.
    const BLImage* (*image)(const VfFrameCtx*, const char*, bool);
    const BLImage* (*film)(const VfFrameCtx*, const char*, double, uint32_t);
    const BLImage* (*image_tinted)(const VfFrameCtx*, const char*, uint32_t, bool);

    double num(const char* key, double fallback) const { return number(props, key, fallback); }
    const char* str(const char* key, const char* fallback = "") const { return string(props, key, fallback); }
    uint32_t ink(const char* key, uint32_t fallback) const { return color(props, key, fallback); }
    double label(BLContext* ctx, const VfText& style) const { return text(ctx, this, &style); }
    const BLImage* tinted(const char* name, uint32_t rgba, bool crop = false) const {
        return image_tinted(this, name, rgba, crop);
    }
};

extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* fctx, const char* props_json);
