#include "../src/box_blur.hpp"
#include <cstring>
#include <iostream>
#include <random>
#include <stdexcept>
using vf::scene::detail::box_blur_rgba;

// Reference is the exact previous native implementation.
static void reference(uint8_t* pixels, int w, int h, intptr_t stride, double sigma) {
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


int main() {
    std::mt19937 rng(42);
    size_t cases = 0;
    for (int w : {1, 2, 3, 13, 32}) for (int h : {1, 2, 5, 17})
        for (double sigma : {0., .2, .3, .7, 1., 3., 7.5, 30., 150.})
            for (int padding : {0, 12}) for (bool negative : {false, true}) {
                const intptr_t row = w * 4 + padding, stride = negative ? -row : row;
                const size_t start = negative ? size_t(h - 1) * row : 0;
                std::vector<uint8_t> a(size_t(row) * h);
                for (auto& value : a) value = uint8_t(rng());
                auto b = a;
                reference(a.data() + start, w, h, stride, sigma);
                box_blur_rgba(b.data() + start, w, h, stride, sigma);
                if (a != b) throw std::runtime_error("Blur pixel or padding mismatch");
                ++cases;
            }
    std::cout << cases << " blur cases passed (byte-identical including padding)\n";
}
