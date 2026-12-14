#pragma once
#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace vf::scene::detail {
inline void box_blur_rgba(uint8_t* pixels, int w, int h, intptr_t stride, double sigma) {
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
    if (!radii[0] && !radii[1] && !radii[2])
        return;
    const size_t row_bytes = size_t(w) * 4;
    std::vector<uint8_t> horizontal(row_bytes * h);
    std::vector<int> sums(row_bytes);
    for (int pass = 0; pass < 3; ++pass) {
        int r = radii[pass];
        if (r <= 0)
            continue;
        int div = 2 * r + 1;
        for (int y = 0; y < h; ++y) {
            const uint8_t* src = pixels + y * stride;
            uint8_t* dst = horizontal.data() + size_t(y) * row_bytes;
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
        // Vertical running sums traverse contiguous rows, retaining exact rounding.
        for (size_t x = 0; x < row_bytes; ++x)
            sums[x] = horizontal[x] * (r + 1);
        for (int j = 1; j <= r; ++j) {
            const uint8_t* src = horizontal.data() + size_t(std::min(j, h - 1)) * row_bytes;
            for (size_t x = 0; x < row_bytes; ++x)
                sums[x] += src[x];
        }
        for (int y = 0; y < h; ++y) {
            uint8_t* dst = pixels + y * stride;
            const uint8_t* add = horizontal.data() + size_t(std::min(y + r + 1, h - 1)) * row_bytes;
            const uint8_t* rem = horizontal.data() + size_t(std::max(y - r, 0)) * row_bytes;
            for (size_t x = 0; x < row_bytes; ++x) {
                dst[x] = uint8_t((sums[x] + r) / div);
                sums[x] += add[x] - rem[x];
            }
        }
    }
}
}
