#include "vf.hpp"

#include <cerrno>
#include <charconv>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <iomanip>
#include <numeric>
#include <sstream>
#include <unistd.h>

namespace vf {
namespace {

template<size_t N>
std::array<int, N> numbers(const std::string& value, const std::string& option) {
    std::array<int, N> fields{};
    const char* cur = value.data();
    const char* end = cur + value.size();
    for (size_t i = 0; i < N; ++i) {
        while (cur != end && *cur == ' ') ++cur;
        auto [next, error] = std::from_chars(cur, end, fields[i]);
        while (next != end && *next == ' ') ++next;
        if (error != std::errc{} || (i + 1 == N ? next != end : next == end || *next != ','))
            throw std::invalid_argument("Expected " + std::to_string(N) + " integers for --" + option);
        cur = next + (i + 1 != N);
    }
    return fields;
}

struct Region {
    int x, y, w, h;
};

Region region(const Args& args, const VideoInfo& info) {
    if (!args.has("roi")) return {0, 0, info.width, info.height};
    auto [x, y, w, h] = numbers<4>(args.require("roi"), "roi");
    if (x < 0 || y < 0 || w < 1 || h < 1 || w > info.width - x || h > info.height - y)
        throw std::invalid_argument("ROI outside the frame");
    return {x, y, w, h};
}

class TimestampPipe {
    int write_fd = -1;
    std::unique_ptr<FILE, decltype(&std::fclose)> in{nullptr, &std::fclose};
public:
    TimestampPipe() {
        int ends[2];
        if (::pipe(ends) < 0) throw std::runtime_error("Cannot create timestamp pipe");
        if (ends[1] <= STDERR_FILENO) {
            int fd = ::fcntl(ends[1], F_DUPFD, STDERR_FILENO + 1);
            ::close(ends[1]);
            if (fd < 0) {
                ::close(ends[0]);
                throw std::runtime_error("Cannot relocate timestamp pipe");
            }
            ends[1] = fd;
        }
        if (::fcntl(ends[0], F_SETFD, FD_CLOEXEC) == 0) in.reset(::fdopen(ends[0], "r"));
        if (!in) {
            ::close(ends[0]);
            ::close(ends[1]);
            throw std::runtime_error("Cannot open timestamp pipe");
        }
        write_fd = ends[1];
    }
    ~TimestampPipe() { close_writer(); }
    void close_writer() {
        if (write_fd >= 0) ::close(write_fd);
        write_fd = -1;
    }
    std::string filter() const {
        return "metadata=mode=add:key=vf_pts:value=1,"
               "metadata=mode=print:key=vf_pts:file='pipe\\:" + std::to_string(write_fd) + "':direct=1";
    }
    double next() {
        char line[256];
        if (!std::fgets(line, sizeof(line), in.get())) throw std::runtime_error("Missing frame timestamp");
        const char* raw = std::strstr(line, "pts:");
        if (!raw) throw std::runtime_error("Missing presentation timestamp");
        char* end = nullptr;
        errno = 0;
        auto pts = std::strtoll(raw + 4, &end, 10);
        if (errno || end == raw + 4 || !std::fgets(line, sizeof(line), in.get()) ||
            std::string_view(line) != "vf_pts=1\n")
            throw std::runtime_error("Invalid frame timestamp");
        return double(pts) / 1'000'000.0;
    }
};

template<class F>
void decode(const fs::path& video, const VideoInfo& info, Region roi, int max_width,
            const std::string& trim, F&& consume) {
    std::unique_ptr<Pipe> decoder;
    TimestampPipe stamps;
    int w = roi.w, h = roi.h;
    std::string filters = "settb=AVTB";
    if (!trim.empty()) filters += "," + trim;
    if (w != info.width || h != info.height)
        filters += ",crop=" + std::to_string(w) + ":" + std::to_string(h) + ":" + std::to_string(roi.x)
                + ":" + std::to_string(roi.y) + ":exact=1";
    if (max_width > 0 && w > max_width) {
        h = std::max(1, int(std::nearbyint(double(h) * max_width / w)));
        w = max_width;
        filters += ",scale=" + std::to_string(w) + ":" + std::to_string(h) + ":flags=area";
    }
    filters += "," + stamps.filter() + ",format=rgb24";
    Image frame(w, h);
    decoder = std::make_unique<Pipe>(Strings{"ffmpeg", "-v", "error", "-nostdin", "-xerror",
        "-filter_threads", "2", "-protocol_whitelist", "file,pipe", "-i", video.string(), "-map", "0:v:0", "-vf", filters,
        "-fps_mode", "passthrough", "-flush_packets", "1", "-threads:v", "1", "-f", "rawvideo", "pipe:1"}, "r");
    stamps.close_writer();
    size_t count = 0;
    while (size_t n = decoder->read(frame.rgb.data(), frame.rgb.size())) {
        if (n != frame.rgb.size()) throw std::runtime_error("Incomplete decoded frame");
        consume(count++, stamps.next(), frame);
    }
    if (decoder->close() != 0) throw std::runtime_error("Video decoding failed");
    if (count == 0) throw std::runtime_error("Empty video or frame range");
}

std::string seconds_label(double seconds, int decimals) {
    std::ostringstream label;
    label << std::fixed << std::setprecision(decimals) << seconds << "s";
    return label.str();
}

struct Tiles {
    std::vector<Image> images;
    Strings labels;
    int stored_width = 320;

    static std::array<int, 3> layout(int n) {
        int cols = std::min(n, std::max(4, int(std::ceil(std::sqrt(n * 0.6)))));
        int w = std::min(320, 9000 / cols);
        int h = int(std::nearbyint(w * 9.0 / 16.0));
        if (w < 80 || (n + cols - 1) / cols * (h + 24) > 65000)
            throw std::runtime_error("Too many tiles, increase the sampling interval");
        return {cols, w, h};
    }
    Image thumbnail(const Image& frame) const {
        double scale = std::min(double(stored_width) / frame.w, (stored_width * 9.0 / 16) / frame.h);
        if (scale >= 1) return frame;
        return resize_rgb(frame, std::max(1, int(std::lround(frame.w * scale))),
                          std::max(1, int(std::lround(frame.h * scale))));
    }
    void add(const Image& frame, std::string label) {
        int w = layout(int(images.size()) + 1)[1];
        if (stored_width > w * 1.2) {
            stored_width = w;
            for (auto& image : images) image = thumbnail(image);
        }
        images.push_back(thumbnail(frame));
        labels.push_back(std::move(label));
    }
    void save(const fs::path& path) {
        if (images.empty()) throw std::runtime_error("No frames to display");
        auto [cols, w, h] = layout(int(images.size()));
        contact_sheet(images, labels, path, cols, w, h);
        images.clear();
    }
};

json cutsheet(const Args& args, const fs::path& video, const VideoInfo& info) {
    const fs::path out = args.require("out");
    const double every = args.number("every", 2.5);
    const double threshold = args.number("threshold", 0.28);
    if (!(every > 0 && std::isfinite(every) && threshold > 0 && threshold <= 1))
        throw std::invalid_argument("Expected every > 0 and 0 < threshold <= 1");
    std::vector<double> starts;
    Tiles shots, samples;
    std::vector<uint8_t> prev;
    double next_sample = 0, last = 0;
    decode(video, info, {0, 0, info.width, info.height}, 320, "",
           [&](size_t, double t, Image& frame) {
        uint64_t sum = 0;
        if (!prev.empty()) {
            for (size_t i = 0; i < frame.rgb.size(); ++i)
                sum += std::abs(int(frame.rgb[i]) - prev[i]);
        }
        if (prev.empty() || double(sum) / (255.0 * frame.rgb.size()) >= threshold) {
            starts.push_back(t);
            shots.add(frame, "#" + std::to_string(starts.size()) + "   " + seconds_label(t, 3));
        }
        if (t >= next_sample) {
            samples.add(frame, seconds_label(t, 2));
            next_sample = (std::floor(t / every) + 1) * every;
        }
        if (prev.empty()) prev.resize(frame.rgb.size());
        prev.swap(frame.rgb);
        last = t;
    });
    double duration = info.duration > last ? info.duration : last + 1.0 / (info.fps > 0 ? info.fps : 30);
    shots.save(out / "cutsheet.jpg");
    samples.save(out / "strip.jpg");
    std::ostringstream tsv;
    tsv << "shot\tstart\tend\tduration\n" << std::fixed << std::setprecision(6);
    for (size_t i = 0; i < starts.size(); ++i) {
        double end = i + 1 < starts.size() ? starts[i + 1] : duration;
        tsv << (i + 1) << '\t' << starts[i] << '\t' << end << '\t' << (end - starts[i]) << '\n';
    }
    auto cuts = tsv.str();
    atomic_bytes(out / "cuts.tsv", cuts.data(), cuts.size());
    return {{"shots", shots.labels.size()}, {"samples", samples.labels.size()}, {"duration", duration}};
}

bool changed(const std::vector<uint8_t>& prev, const std::vector<uint8_t>& current) {
    if (prev.empty()) return true;
    if (prev == current) return false;
    const size_t pixels = prev.size() / 3;
    const size_t needed = (pixels + 1999) / 2000;
    size_t loud = 0;
    uint64_t total = 0;
    for (size_t j = 0; j < prev.size(); j += 3) {
        int delta = std::abs(int(prev[j]) - current[j])
                  + std::abs(int(prev[j + 1]) - current[j + 1])
                  + std::abs(int(prev[j + 2]) - current[j + 2]);
        total += delta;
        if (delta >= 120 && ++loud >= needed) return true;
    }
    return total * 5 >= 9 * pixels;
}

json stutter(const Args& args, const fs::path& video, const VideoInfo& info) {
    const double start = args.number("from", 0);
    const double end = args.number("to", info.duration > 0 ? info.duration : std::numeric_limits<double>::max());
    if (!(start >= 0 && start < end && std::isfinite(end)))
        throw std::invalid_argument("Expected 0 <= from < to in seconds");
    std::string trim = "trim=start=" + std::to_string(start);
    if (args.has("to")) trim += ":end=" + std::to_string(end);
    struct Bin { size_t frames = 0, distinct = 0; };
    std::vector<Bin> bins;
    std::vector<uint8_t> prev;
    double last = -1;
    decode(video, info, region(args, info), 480, trim, [&](size_t, double t, Image& frame) {
        if (t < start || t >= end) return;
        last = t;
        if (t - start > 1'000'000) throw std::runtime_error("Time range too long");
        size_t bin = size_t(std::floor(t - start + 1e-7));
        if (bins.size() <= bin) bins.resize(bin + 1);
        ++bins[bin].frames;
        bins[bin].distinct += changed(prev, frame.rgb);
        if (prev.empty()) prev.resize(frame.rgb.size());
        prev.swap(frame.rgb);
    });
    if (bins.empty()) throw std::runtime_error("Empty time range");
    double stop = std::min(end, info.duration > 0 ? info.duration : last + 1.0 / (info.fps > 0 ? info.fps : 30));
    double low = std::numeric_limits<double>::max(), high = 0;
    size_t unique = 0;
    json rows = json::array();
    auto rate = [](size_t n, double seconds) {
        return std::nearbyint(n * 1000.0 / seconds) / 1000.0;
    };
    for (size_t i = 0; i < bins.size(); ++i) {
        const auto& b = bins[i];
        double length = std::min(1.0, stop - (start + i));
        if (length <= 0) throw std::runtime_error("Invalid video duration");
        double fps = rate(b.distinct, length);
        low = std::min(low, fps);
        high = std::max(high, fps);
        unique += b.distinct;
        rows.push_back({{"start", start + i}, {"frames", b.frames}, {"unique_frames", b.distinct}, {"effective_fps", fps}});
    }
    return {{"per_second", std::move(rows)}, {"summary", {{"source_fps", info.fps}, {"min_fps", low},
            {"max_fps", high}, {"effective_fps", rate(unique, stop - start)}}}};
}

using Channels = std::array<std::optional<double>, 2>;

Channels luma(const Image& frame) {
    uint64_t r = 0, g = 0, b = 0;
    for (size_t i = 0; i < frame.rgb.size(); i += 3) {
        r += frame.rgb[i];
        g += frame.rgb[i + 1];
        b += frame.rgb[i + 2];
    }
    return {(0.2126 * r + 0.7152 * g + 0.0722 * b) / (frame.rgb.size() / 3), std::nullopt};
}

Channels centroid(const Image& frame, const Region& roi, const std::array<int, 3>& rgb, double tolerance) {
    uint64_t sx = 0, sy = 0, count = 0;
    const auto* pixel = frame.rgb.data();
    for (int y = 0; y < frame.h; ++y) {
        for (int x = 0; x < frame.w; ++x, pixel += 3) {
            int r = pixel[0] - rgb[0], g = pixel[1] - rgb[1], b = pixel[2] - rgb[2];
            if (r*r + g*g + b*b <= tolerance * tolerance) {
                sx += x;
                sy += y;
                ++count;
            }
        }
    }
    if (!count) return {std::nullopt, std::nullopt};
    return {roi.x + double(sx) / count, roi.y + double(sy) / count};
}

Channels edges(const Image& frame, double tolerance) {
    std::array<std::array<int, 256>, 3> histogram{};
    auto add = [&](int x, int y) {
        const auto* pixel = frame.rgb.data() + (size_t(y) * frame.w + x) * 3;
        for (int k = 0; k < 3; ++k) ++histogram[k][pixel[k]];
    };
    for (int x = 0; x < frame.w; ++x) {
        add(x, 0);
        add(x, frame.h - 1);
    }
    for (int y = 0; y < frame.h; ++y) {
        add(0, y);
        add(frame.w - 1, y);
    }
    std::array<int, 3> low{}, high{};
    for (int k = 0; k < 3; ++k) {
        const int half = frame.w + frame.h;
        int count = 0, lower = 0, upper = 0;
        for (int value = 0; value < 256; ++value) {
            int next = count + histogram[k][value];
            if (count < half && next >= half) lower = value;
            if (next > half) {
                upper = value;
                break;
            }
            count = next;
        }
        double median = (lower + upper) * 0.5;
        low[k] = int(std::ceil(median - tolerance));
        high[k] = int(std::floor(median + tolerance));
    }
    int left = frame.w, right = -1, top = frame.h, bottom = -1;
    const auto* pixel = frame.rgb.data();
    for (int y = 0; y < frame.h; ++y) {
        for (int x = 0; x < frame.w; ++x, pixel += 3) {
            if (pixel[0] >= low[0] && pixel[0] <= high[0] && pixel[1] >= low[1] &&
                pixel[1] <= high[1] && pixel[2] >= low[2] && pixel[2] <= high[2]) continue;
            left = std::min(left, x);
            right = std::max(right, x);
            top = std::min(top, y);
            bottom = y;
        }
    }
    return {std::max(0, right - left + 1), std::max(0, bottom - top + 1)};
}

struct Series {
    std::vector<double> times, values;

    double span() const { return values.empty() ? 0 : std::abs(values.back() - values.front()); }

    json fit(const std::string& field) const {
        if (values.size() < 3 || span() < 1e-6 || times.back() <= times.front()) return nullptr;
        const double duration = times.back() - times.front();
        const double delta = values.back() - values.front();
        std::vector<double> t(values.size()), y(values.size());
        for (size_t i = 0; i < t.size(); ++i) {
            t[i] = times[i] - times.front();
            y[i] = (values[i] - values.front()) / delta;
        }
        double mean = std::accumulate(y.begin(), y.end(), 0.0) / y.size();
        double variance = 0;
        for (double v : y) variance += (v - mean) * (v - mean);
        auto best = [&](double low, double high, auto make_curve) {
            double min_error = std::numeric_limits<double>::max(), param = 0;
            for (int j = 0; j <= 400; ++j) {
                double candidate = low * std::exp(std::log(high / low) * (j / 400.0));
                auto curve = make_curve(candidate);
                double error = 0;
                for (size_t i = 0; i < t.size(); ++i) {
                    double diff = curve(t[i]) - y[i];
                    error += diff * diff;
                    if (error >= min_error) break;
                }
                if (error < min_error) {
                    min_error = error;
                    param = candidate;
                }
            }
            return std::pair{param, 1 - min_error / variance};
        };
        auto [power, power_r2] = best(0.1, 20, [duration](double p) {
            return [=](double s) { return 1.0 - std::pow(std::clamp(1.0 - s / duration, 0.0, 1.0), p); };
        });
        auto [tau, exp_r2] = best(duration / 1000, duration * 10, [duration](double v) {
            const double d = std::expm1(-duration / v);
            return [=](double s) { return std::expm1(-s / v) / d; };
        });
        return {{"field", field}, {"p", power}, {"tau", tau},
                {"overshoot_ratio", std::max(0.0, *std::max_element(y.begin(), y.end()) - 1)},
                {"power_r2", power_r2}, {"exponential_r2", exp_r2}, {"r2", std::max(power_r2, exp_r2)},
                {"model", power_r2 >= exp_r2 ? "power" : "exponential"}};
    }
};

json motion(const Args& args, const fs::path& video, const VideoInfo& info) {
    const int first = args.integer("from", -1), stop = args.integer("to", -1);
    const std::string mode = args.require("mode");
    const auto rgb = numbers<3>(args.get("rgb", "255,0,0"), "rgb");
    const double tolerance = args.number("tol", 35);
    const Region roi = region(args, info);
    if (first < 0 || stop <= first || !(tolerance >= 0 && tolerance <= 442))
        throw std::invalid_argument("Expected increasing frame indices and tolerance in 0..442");
    if (std::any_of(rgb.begin(), rgb.end(), [](int v) { return v < 0 || v > 255; }))
        throw std::invalid_argument("Expected --rgb R,G,B with values in 0..255");
    Strings fields;
    if (mode == "luma") fields = {"luma"};
    else if (mode == "color") fields = {"x", "y"};
    else if (mode == "edge") fields = {"width", "height"};
    else throw std::invalid_argument("Expected --mode luma, edge or color");
    std::array<Series, 2> series;
    const bool fit = args.has("fit");
    json rows = json::array();
    const auto trim = "trim=start_frame=" + std::to_string(first) + ":end_frame=" + std::to_string(stop);
    decode(video, info, roi, 0, trim, [&](size_t offset, double t, const Image& frame) {
        Channels values = mode == "color" ? centroid(frame, roi, rgb, tolerance)
                        : mode == "edge" ? edges(frame, tolerance) : luma(frame);
        json row = {{"frame", first + offset}, {"time", t}};
        for (size_t i = 0; i < fields.size(); ++i) {
            const auto& value = values[i];
            if (!value) row[fields[i]] = nullptr;
            else {
                if (mode == "edge") row[fields[i]] = int(*value);
                else row[fields[i]] = *value;
                if (fit) {
                    series[i].times.push_back(t);
                    series[i].values.push_back(*value);
                }
            }
        }
        rows.push_back(std::move(row));
    });
    json result;
    result["mode"] = mode;
    result["frames"] = std::move(rows);
    if (fit) {
        result["fit"] = nullptr;
        double largest = 0;
        for (size_t i = 0; i < fields.size(); ++i) {
            auto candidate = series[i].fit(fields[i]);
            if (!candidate.is_null() && series[i].span() > largest) {
                largest = series[i].span();
                result["fit"] = candidate;
            }
            result["fits"][fields[i]] = std::move(candidate);
        }
    }
    return result;
}

}

int analyze(const Args& args) {
    if (args.pos.size() != 2)
        throw std::invalid_argument("Usage: vf-core analyze cutsheet|stutter|motion <video> [options]");
    const std::string& command = args.pos[0];
    const auto video = fs::canonical(asset_path({}, args.pos[1]));
    const auto info = probe(video);
    if (info.width <= 0 || info.height <= 0) throw std::runtime_error("Expected a video stream");
    json report;
    if (command == "cutsheet") report = cutsheet(args, video, info);
    else if (command == "stutter") report = stutter(args, video, info);
    else if (command == "motion") report = motion(args, video, info);
    else throw std::invalid_argument("Unknown analyze command " + command);
    if (!args.has("json")) {
        const char* rows = command == "motion" ? "frames" : "per_second";
        if (report.contains(rows)) {
            for (const auto& row : report[rows]) {
                bool first = true;
                for (const auto& [key, value] : row.items()) {
                    std::cout << (first ? "" : "  ") << key << '=' << value;
                    first = false;
                }
                std::cout << '\n';
            }
            report.erase(rows);
        }
    }
    std::cout << report.dump(args.has("json") ? -1 : 2) << '\n';
    return 0;
}

}
