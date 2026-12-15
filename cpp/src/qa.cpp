#include "vf_outputs.hpp"
#include <deque>
#include <iomanip>
#include <set>
#include <sstream>

namespace vf {
namespace {
constexpr double epsilon = 1e-7;

Strings requested_failures(const Args& args) {
    const std::set<std::string> known{"static_hold", "repeated_holds", "shimmer_flicker", "flash",
                                      "black_ratio", "no_audio_stream"};
    Strings result;
    if (!args.has("fail-on")) return result;
    const auto value = args.get("fail-on");
    size_t start = 0;
    for (;;) {
        const auto comma = value.find(',', start);
        const auto code = value.substr(start, comma == std::string::npos ? comma : comma - start);
        if (!known.contains(code) || std::find(result.begin(), result.end(), code) != result.end())
            throw std::invalid_argument("Expected distinct QA finding codes in --fail-on");
        result.push_back(code);
        if (comma == std::string::npos) return result;
        start = comma + 1;
    }
}

json expectations_for(const json& project, const Strings& fail_on) {
    Strings audio_basis;
    // An optional video's mute=false does not prove that its source has audio.
    // QA may run on an exported project without its original source media.
    for (const auto* key : {"voice_wav", "bgm", "sfx"})
        if (project.contains(key) && !project.at(key).is_null() && !project.at(key).empty())
            audio_basis.emplace_back(std::string("project.") + key);
    if (std::find(fail_on.begin(), fail_on.end(), "no_audio_stream") != fail_on.end())
        audio_basis.emplace_back("fail_on:no_audio_stream");
    return {{"fail_on", fail_on}, {"audio_required", !audio_basis.empty()}, {"audio_basis", audio_basis}};
}

std::string decimal(double v, int precision = 2) {
    std::ostringstream out;
    out << std::fixed << std::setprecision(precision) << v;
    return out.str();
}

double number(const json& o, const std::string& key, double fallback = 0) {
    if (!o.contains(key) || o.at(key).is_null() || o.at(key) == "N/A") return fallback;
    const auto& v = o.at(key);
    const double result = v.is_number() ? v.get<double>() : std::stod(v.get<std::string>());
    if (!std::isfinite(result)) throw std::runtime_error("Invalid " + key);
    return result;
}

double ratio(const std::string& s) {
    const auto i = s.find('/');
    const auto den = i == std::string::npos ? 1.0 : std::stod(s.substr(i + 1));
    return den > 0 ? std::stod(s.substr(0, i)) / den : 0;
}

std::string stamp(int i, int n) {
    std::string s = std::to_string(i);
    if (int(s.size()) < n) s.insert(0, size_t(n - int(s.size())), '0');
    return s;
}

struct Pages {
    fs::path root;
    std::string prefix;
    int cols = 4, page_size = 16, size = 0;
    Strings files, labels;
    std::vector<Image> frames;
    fs::path fonts_dir, used_font;

    Pages(fs::path dir, std::string name, int columns = 4, int limit = 16, fs::path fonts = {})
        : root(std::move(dir)), prefix(std::move(name)), cols(columns), page_size(limit), fonts_dir(std::move(fonts)) {}

    void push(const Image& image, std::string label) {
        frames.push_back(image);
        labels.emplace_back(std::move(label));
        ++size;
        if (int(frames.size()) == page_size) flush();
    }

    void flush() {
        if (frames.empty()) return;
        const auto suffix = files.empty() && prefix == "cutsheet" ? "" : "_p" + std::to_string(files.size() + 1);
        const auto name = prefix + suffix + ".jpg";
        used_font = contact_sheet(frames, labels, root / name, cols, frames.front().w, frames.front().h, fonts_dir);
        files.push_back(name);
        frames.clear();
        labels.clear();
    }
};

struct Target {
    double at = 0;
    std::string label;
};

std::deque<Target> targets_for(const json& shots) {
    std::deque<Target> targets;
    for (const auto& s : shots) {
        const double a = number(s, "start", -1), b = number(s, "end", -1);
        if (a < 0 || b <= a) throw std::runtime_error("Invalid shot interval");
        const auto media = fs::path(s.value("preset_name", s.value("src", s.value("type", "video")))).filename().string();
        auto title = "#" + stamp(int(targets.size()) + 1, 3) + " " + decimal(a) + "-" + decimal(b) + "s " + media;
        targets.push_back({(a + b) / 2, std::move(title)});
    }
    std::stable_sort(targets.begin(), targets.end(), [](const auto& a, const auto& b) { return a.at < b.at; });
    return targets;
}

struct StripWindow {
    double start;
    int shot;
    std::string label;
    json frames = json::array();
};

std::vector<StripWindow> windows_for(const json& shots, double duration) {
    std::vector<StripWindow> selected;
    auto add = [&](double t, int number, const std::string& label) {
        const double start = std::clamp(t, 0.0, std::max(0.0, duration - 1));
        if (selected.size() == 5) return;
        for (const auto& row : selected) if (std::abs(row.start - start) < 0.5) return;
        selected.push_back({start, number, label});
    };
    for (const auto* tag : {"editorial_chat", "editorial_say_choice", "card", "editorial_loss_bars",
                            "editorial_chapter", "cut", "head"}) {
        if (selected.size() == 5) break;
        for (size_t n = 0; n < shots.size(); ++n) {
            const auto& shot = shots[n];
            auto match = [&](const json& layer) {
                if (layer.value("preset_name", layer.value("type", "")) != tag) return false;
                const std::string field = std::string_view(tag) == "editorial_say_choice" ? "x_at" :
                                          std::string_view(tag) == "editorial_loss_bars" ? "second_at" : "";
                const double offset = !field.empty() && layer.contains("props") ? number(layer["props"], field) : 0;
                add(number(shot, "start") + offset - 0.133333, int(n + 1), tag);
                return true;
            };
            if (match(shot) || (shot.contains("overlay_presets") && std::any_of(
                shot["overlay_presets"].begin(), shot["overlay_presets"].end(), match))) break;
        }
    }
    for (size_t n = 0; n < shots.size() && selected.size() < 5; ++n)
        add(number(shots[n], "start") - 0.133333, int(n + 1), shots[n].value("type", "transition"));
    for (int i = 0; i < 5 && selected.size() < 5; ++i) {
        const double t = std::max(0., duration - 1) * i / 4;
        int index = 0;
        for (const auto& shot : shots) {
            ++index;
            if (number(shot, "start") <= t && t < number(shot, "end")) break;
        }
        add(t, index, "sample");
    }
    std::sort(selected.begin(), selected.end(), [](const auto& a, const auto& b) { return a.start < b.start; });
    return selected;
}

struct MotionPages {
    int rate;
    std::vector<StripWindow> windows;
    std::vector<Pages> pages;
    MotionPages(int fps, const fs::path& dir, const json& shots, double duration, const fs::path& fonts) : rate(fps) {
        if (!rate) return;
        fs::create_directory(dir);
        windows = windows_for(shots, duration);
        for (size_t i = 0; i < windows.size(); ++i)
            pages.emplace_back(dir, "motion_" + stamp(int(i) + 1, 2), 6, rate, fonts);
    }

    void push(const Image& image, int index, double t) {
        for (size_t i = 0; i < windows.size(); ++i) {
            auto& page = pages[i];
            auto& win = windows[i];
            if (page.size >= rate || t + 1e-6 < win.start + double(page.size) / rate) continue;
            page.push(image, "#" + std::to_string(win.shot) + " f" + std::to_string(index) +
                             " " + decimal(t, 3) + "s " + win.label);
            win.frames.push_back({{"frame", index}, {"pts_sec", t}});
        }
    }

    json finish(double duration, Strings& defects) {
        auto rows = json::array();
        bool incomplete = false;
        for (size_t i = 0; i < windows.size(); ++i) {
            auto& win = windows[i];
            auto& page = pages[i];
            page.flush();
            if (!page.size) throw std::runtime_error("No decoded frames for motion strip");
            if (duration >= 1 && page.size != rate) incomplete = true;
            rows.push_back({{"file", page.files.front()}, {"shot", win.shot}, {"label", win.label},
                            {"start_sec", win.start}, {"fps", rate}, {"frames", std::move(win.frames)}});
        }
        if (incomplete) defects.emplace_back("incomplete_motion_strip");
        return rows;
    }
};

struct FrameMetric {
    double pts = 0, y = 0, score = 0;
};

class Metrics {
    std::unique_ptr<std::FILE, decltype(&std::fclose)> source_{nullptr, std::fclose};
    fs::path path_;
    double time_base_;
public:
    Metrics(fs::path path, double time_base) : path_(std::move(path)), time_base_(time_base) {}
    FrameMetric read(int expected) {
        if (!source_) source_.reset(std::fopen(path_.c_str(), "r"));
        if (!source_) throw std::runtime_error("Missing video metadata file");
        std::clearerr(source_.get());
        char bytes[512];
        bool found = false, have_y = false, have_score = false;
        FrameMetric point{};
        while (std::fgets(bytes, sizeof bytes, source_.get())) {
            const std::string_view line(bytes);
            if (line.starts_with("frame:")) {
                int index;
                long long ticks;
                double seconds;
                if (found || std::sscanf(bytes, "frame:%d pts:%lld pts_time:%lf", &index, &ticks, &seconds) != 3 ||
                    index != expected || !std::isfinite(seconds)) throw std::runtime_error("Invalid frame PTS");
                const double precise = ticks * time_base_;
                point.pts = time_base_ > 0 && std::abs(precise - seconds) <= std::max(1e-7, std::abs(seconds) * 5e-6)
                              ? precise : seconds;
                found = true;
            } else if (found && line.starts_with("lavfi.scd.score=")) {
                point.score = std::strtod(bytes + line.find('=') + 1, nullptr);
                have_score = true;
            } else if (found && line.starts_with("lavfi.signalstats.YAVG=")) {
                point.y = std::strtod(bytes + line.find('=') + 1, nullptr);
                have_y = true;
            }
            if (have_score && have_y) return point;
        }
        throw std::runtime_error("Missing frame metrics at frame " + std::to_string(expected));
    }
    void finish() {
        std::clearerr(source_.get());
        char bytes[512];
        while (std::fgets(bytes, sizeof bytes, source_.get()))
            if (std::string_view(bytes).starts_with("frame:")) throw std::runtime_error("Mismatched frame metrics");
    }
};

struct Still {
    int count = 0;
    double start = 0, longest = 0;
    bool uniform = true;
    std::array<uint8_t, 3> initial{};
    std::vector<uint8_t> reference, sample;
    json holds = json::array();

    void close(double end) {
        const auto round_us = [](double x) { return std::round(x * 1e6) / 1e6; };
        const double duration = round_us(end - start);
        if (count > 1 || duration > 1) longest = std::max(longest, duration);
        if (duration > 1)
            holds.push_back({{"start_sec", round_us(start)}, {"end_sec", round_us(end)},
                             {"duration_sec", duration}, {"frames", count}});
    }

    void push(const Image& image, double t) {
        if (uniform) {
            if (!count) std::copy_n(image.rgb.data(), 3, initial.begin());
            for (size_t i = 0; i < image.rgb.size(); i += 3)
                if (image.rgb[i] != initial[0] || image.rgb[i + 1] != initial[1] || image.rgb[i + 2] != initial[2]) {
                    uniform = false;
                    break;
                }
        }
        sample.resize(image.rgb.size() / 4);
        auto* out = sample.data();
        const int stride = image.w * 3;
        for (int row = 0; row < image.h; row += 2) {
            const auto* p = image.rgb.data() + row * stride;
            for (int x = 0; x < stride; x += 6) {
                for (int ch = 0; ch < 3; ++ch) {
                    const auto* a = p + x + ch;
                    *out++ = uint8_t((a[0] + a[3] + a[stride] + a[stride + 3] + 2) / 4);
                }
            }
        }
        if (count) {
            const auto limit = std::max<size_t>(8, sample.size() / 1000);
            size_t different = 0;
            for (size_t i = 0; i < sample.size() && different <= limit; ++i)
                different += std::abs(int(sample[i]) - reference[i]) >= 10;
            if (different <= limit) {
                ++count;
                return;
            }
            close(t);
        }
        sample.swap(reference);
        start = t;
        count = 1;
    }
};

struct Motion {
    int sec = 0, fixed = 0, short_holds = 0, changed = 0, frames = 0, total_changed = 0;
    int64_t reversals = 0, comparisons = 0;
    double max_shimmer = 0;
    bool stutter = false;
    std::vector<int16_t> previous, previous_delta;
    json rows = json::array();

    void finish(double end) {
        if (!frames) return;
        const double shimmer = comparisons ? std::round(double(reversals) * 100000 / comparisons) / 1000 : 0;
        max_shimmer = std::max(max_shimmer, shimmer);
        const double rate = std::round(1000 * changed / std::max(.001, end - sec)) / 1000;
        rows.push_back({{"sec", sec}, {"frames", frames}, {"changed", changed}, {"effective_fps", rate},
                        {"short_holds", short_holds}, {"stutter", short_holds >= 6}, {"still", !changed},
                        {"shimmer_pct", shimmer}});
        stutter |= short_holds >= 6;
        total_changed += changed;
        fixed = short_holds = changed = frames = 0;
        reversals = comparisons = 0;
    }

    bool push(const Image& image, int index, double t) {
        if (int(t + epsilon) != sec) {
            finish(sec + 1);
            sec = int(t + epsilon);
        }
        const size_t pixels = image.rgb.size() / 3;
        if (!index) {
            previous.resize(pixels);
            previous_delta.resize(pixels);
        }
        int dark = 0, count = 0, oscillating = 0;
        for (size_t i = 0; i < pixels; ++i) {
            const auto* p = image.rgb.data() + i * 3;
            int y = (19595 * p[0] + 38470 * p[1] + 7471 * p[2] + 32768) >> 16;
            const int step = y - previous[i], prior = previous_delta[i];
            dark += y <= 10;
            count += std::abs(step) >= 6;
            oscillating += (prior * step < -9) && (std::abs(prior) >= 3) && (std::abs(step) >= 3);
            previous_delta[i] = int16_t(step);
            previous[i] = int16_t(y);
        }
        if (index > 1) {
            reversals += oscillating;
            comparisons += int64_t(pixels);
        }
        if (index > 0) {
            if (count > .0005 * pixels) {
                ++changed;
                short_holds += fixed >= 1 && fixed <= 4;
                fixed = 0;
            } else ++fixed;
        }
        ++frames;
        return dark >= .995 * pixels;
    }
};

struct Scenes {
    int black_frames = 0;
    double black_sec = 0, lo = 256, hi = 0, max_score = 0;
    bool black = false;
    json cuts = json::array(), short_scenes = json::array(), flashes = json::array();
    std::deque<FrameMetric> recent;

    void push(FrameMetric sample, int index, double t, bool dark) {
        sample.pts = t;
        black = dark && sample.y <= 23;
        black_frames += black;
        lo = std::min(lo, sample.y);
        hi = std::max(hi, sample.y);
        max_score = std::max(max_score, sample.score);
        if (sample.score > 12) {
            if (!cuts.empty() && t - cuts.back().at("sec").get<double>() <= .17)
                short_scenes.push_back({cuts.back().at("sec"), t});
            cuts.push_back({{"sec", t}, {"score", sample.score}, {"frame", index}});
        }
        recent.push_back(sample);
        if (recent.size() > 5) recent.pop_front();
        for (size_t n = 1; n + 2 <= recent.size(); ++n) {
            const auto begin = recent.size() - n - 2;
            const auto& a = recent[begin];
            if (t - recent[begin + 1].pts > .15 + epsilon || std::abs(a.y - sample.y) >= 6) continue;
            bool bright = true;
            json values = json::array({a.y});
            for (size_t j = begin + 1; j <= begin + n; ++j) {
                const auto y = recent[j].y;
                bright &= std::abs(y - sample.y) > 25 && std::abs(y - a.y) > 25;
                values.push_back(y);
            }
            if (bright) {
                values.push_back(sample.y);
                flashes.push_back({{"start", recent[begin + 1].pts}, {"end", t}, {"frames", n}, {"YAVG", values}});
                break;
            }
        }
    }
};

double audio_duration(const fs::path& wav) {
    std::ifstream in(wav, std::ios::binary);
    auto next_u32 = [&]() -> uint32_t {
        std::array<uint8_t, 4> bytes{};
        if (!in.read(reinterpret_cast<char*>(bytes.data()), 4)) throw std::runtime_error("Truncated audio in QA");
        return bytes[0] | (uint32_t(bytes[1]) << 8) | (uint32_t(bytes[2]) << 16) | (uint32_t(bytes[3]) << 24);
    };
    if (next_u32() != 0x46464952) throw std::runtime_error("Invalid wave header");
    in.seekg(12);
    while (in) {
        auto tag = next_u32(), length = next_u32();
        if (tag == 0x61746164) {
            if (uint64_t(length) + uint64_t(in.tellg()) > fs::file_size(wav)) throw std::runtime_error("Truncated audio");
            return double(length) / 48000;
        }
        in.seekg(std::streamoff(length) + (length & 1), std::ios::cur);
    }
    throw std::runtime_error("Missing wave data");
}

json inspect_movie(const fs::path& video, const fs::path& root, const fs::path& project_file, int strips,
                   const fs::path& fonts, const Strings& fail_on) {
    const double start = now_sec();
    const bool specified = !project_file.empty();
    const json project = specified ? read_json(project_file) : json::object();
    if (!project.is_object()) throw std::runtime_error("Invalid QA project");
    const auto expectations = expectations_for(project, fail_on);
    const auto info = json::parse(capture({"ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe",
        "-show_entries", "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,time_base,duration,start_time,nb_frames:format=duration",
        "-of", "json", video.string()}));
    json stream, audio;
    for (const auto& st : info.at("streams")) {
        if (st.value("codec_type", "") == "video" && stream.is_null()) stream = st;
        if (st.value("codec_type", "") == "audio" && audio.is_null()) audio = st;
    }
    if (stream.is_null()) return json{{"defects", {"no_video_stream"}}, {"total_frames", 0},
                                     {"review_findings", json::array()}, {"expectations", expectations}};
    const bool has_audio = !audio.is_null();
    const int width = stream.at("width"), height = stream.at("height");
    double fps = ratio(stream.value("avg_frame_rate", "0/0"));
    if (fps <= 0) fps = ratio(stream.value("r_frame_rate", "0/0"));
    const double duration = number(stream, "duration", number(info.value("format", json::object()), "duration"));
    if (width < 1 || height < 1 || duration <= 0 || duration > 86400 || !std::isfinite(fps))
        throw std::runtime_error("Invalid video metadata");
    if (strips && (strips < 30 || strips > 60 || fps + .001 < strips))
        throw std::runtime_error("Motion strips require 30-60 fps no higher than the source; no frame duplication");
    const double expected_fps = number(project, "fps", project.value("bg_mode", "") == "paper" ? 60 : 30);
    if (expected_fps <= 0 || expected_fps > 240) throw std::runtime_error("Invalid project fps");
    const double tolerance = std::max(.05, 1.1 / std::max(fps, 1.0));
    auto shots = project.value("shots", json::array());
    if (!shots.is_array()) throw std::runtime_error("Expected an array of shots");
    if (shots.empty()) shots.push_back({{"start", 0.}, {"end", duration}});
    auto targets = targets_for(shots);
    Strings defects, warnings, review_findings;
    const auto finding = [&](const std::string& code) {
        review_findings.push_back(code);
        if (std::find(fail_on.begin(), fail_on.end(), code) != fail_on.end()) defects.push_back(code);
    };
    if (!has_audio) {
        finding("no_audio_stream");
        if (expectations.at("audio_required").get<bool>() &&
            std::find(defects.begin(), defects.end(), "no_audio_stream") == defects.end())
            defects.emplace_back("no_audio_stream");
    }
    if (project.value("width", width) != width || project.value("height", height) != height)
        defects.emplace_back("project_resolution");
    double intended = 0;
    for (const auto& shot : shots) intended = std::max(intended, number(shot, "end"));
    if (intended > 86400) throw std::runtime_error("Invalid project duration");
    if (std::abs(intended - duration) > tolerance) defects.emplace_back("project_duration_mismatch");
    const int expected_count = int(std::lround(intended * expected_fps));
    const auto bundle = root / "qa_bundle";
    fs::create_directory(bundle);
    Pages board(root, "cutsheet", std::min(4, int(targets.size())), 16, fonts),
          strip(root, "strip", 4, 16, fonts), sheets(bundle, "frames_2fps", 4, 16, fonts);
    MotionPages motion_pages(strips, root / "motion", shots, duration, fonts);
    const double scale = 384.0 / std::max(width, height);
    const int w = std::max(2, 2 * int(std::round(width * scale / 2)));
    const int h = std::max(2, 2 * int(std::round(height * scale / 2)));
    outputs::Scratch metadata_dir(fs::temp_directory_path());
    const auto metadata = metadata_dir.path() / "metrics";
    const auto filters = "scale=" + std::to_string(w) + ":" + std::to_string(h) +
        ":flags=area,format=yuv420p,scdet=threshold=12,signalstats,metadata=mode=print:file=" + metadata.string() + ":direct=1";
    Strings cmd{"ffmpeg", "-nostdin", "-v", "error", "-xerror", "-y", "-protocol_whitelist", "file,pipe",
                "-filter_threads", "2", "-threads", "3", "-i", video.string(), "-map", "0:v:0", "-vf", filters,
                "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-c:v", "rawvideo", "-threads:v", "1",
                "-f", "rawvideo", "pipe:1"};
    const auto wave = bundle / "audio_24k.wav";
    if (has_audio) cmd.insert(cmd.end(), {"-map", "0:a:0", "-vn", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", wave.string()});
    Metrics metrics(metadata, ratio(stream.value("time_base", "0")));
    Pipe pipe(cmd, "r");
    int seen = 0, tick = 0;
    double first_pts = 0, prior = 0;
    json gaps = json::array();
    Image current(w, h), previous(w, h);
    Still still;
    Motion motion;
    Scenes scenes;
    auto emit = [&](double end) {
        while (tick * .5 < std::min(end, duration) - epsilon) {
            auto title = decimal(tick * .5) + "s";
            sheets.push(previous, title);
            if (tick % 3 == 0) strip.push(previous, title);
            ++tick;
        }
        while (!targets.empty() && targets.front().at < end - epsilon) {
            board.push(previous, targets.front().label);
            targets.pop_front();
        }
        if (scenes.black) scenes.black_sec += std::max(0., end - prior);
    };
    while (const auto size = pipe.read(current.rgb.data(), current.rgb.size())) {
        if (size != current.rgb.size()) throw std::runtime_error("Truncated raw frame");
        const auto entry = metrics.read(seen);
        if (!seen) first_pts = entry.pts;
        const double t = entry.pts - first_pts;
        if (!std::isfinite(t) || t < 0 || t > 86400 || (seen && t <= prior))
            throw std::runtime_error("Non-increasing or invalid video timestamp");
        if (seen) {
            if (fps && t - prior > 2.5 / fps) gaps.push_back({prior, t});
            emit(t);
        }
        still.push(current, t);
        scenes.push(entry, seen, t, motion.push(current, seen, t));
        motion_pages.push(current, seen, t);
        current.rgb.swap(previous.rgb);
        prior = t;
        ++seen;
    }
    if (pipe.close() != 0 || !seen) throw std::runtime_error("FFmpeg decode failed");
    metrics.finish();
    emit(duration);
    motion.finish(duration);
    still.close(duration);
    if (!still.holds.empty()) {
        finding("static_hold");
        if (!specified && !strips && still.uniform) warnings.emplace_back("static_hold_uniform_signal");
    }
    const auto pages = motion_pages.finish(duration, defects);
    if (!targets.empty() || size_t(board.size) != shots.size()) defects.emplace_back("missing_shot_samples");
    if (!scenes.flashes.empty()) finding("flash");
    if (scenes.black_sec / duration >= .9) finding("black_ratio");
    if (motion.stutter) finding("repeated_holds");
    if (motion.max_shimmer >= 3.5) finding("shimmer_flicker");
    if (number(stream, "nb_frames", seen) != seen) defects.emplace_back("frame_count");
    if (specified && (!gaps.empty() || seen != expected_count ||
        std::abs(fps - expected_fps) > std::max(.001, expected_fps * .0001))) defects.emplace_back("project_cadence");
    board.flush();
    strip.flush();
    sheets.flush();
    double decoded = 0, advertised = 0, delay = 0;
    if (has_audio) {
        decoded = audio_duration(wave);
        advertised = number(audio, "duration", decoded);
        delay = std::abs(number(stream, "start_time") - number(audio, "start_time"));
        if (std::max({std::abs(advertised - duration), std::abs(decoded - duration), delay}) > tolerance)
            defects.emplace_back("av_duration");
    }
    return json{
        {"expected_frames", specified ? json(expected_count) : json(nullptr)},
        {"expected_fps", specified ? json(expected_fps) : json(nullptr)}, {"total_frames", seen}, {"fps", fps},
        {"width", width}, {"height", height}, {"video_duration", duration}, {"has_audio", has_audio},
        {"audio_duration", has_audio ? json(advertised) : json(nullptr)},
        {"audio_decoded_sec", has_audio ? json(decoded) : json(nullptr)},
        {"av_start_delta_sec", has_audio ? json(delay) : json(nullptr)}, {"first_pts", first_pts}, {"last_pts_sec", prior},
        {"duration_delta_sec", has_audio ? json(std::abs(advertised - duration)) : json(nullptr)},
        {"YAVG_min", scenes.lo}, {"YAVG_max", scenes.hi}, {"scdet_max", scenes.max_score}, {"scene_cuts", scenes.cuts},
        {"short_scenes", scenes.short_scenes}, {"flashes", scenes.flashes}, {"motion_per_sec", motion.rows},
        {"effective_fps", motion.total_changed / duration}, {"black_frames", scenes.black_frames},
        {"black_ratio", scenes.black_sec / duration}, {"black_sec", scenes.black_sec}, {"pts_gaps", gaps},
        {"font", board.used_font.filename().string()},
        {"shot_count", board.size}, {"contact_pages", board.files}, {"strip_samples", strip.size},
        {"strip_pages", strip.files}, {"bundle_samples", sheets.size}, {"bundle_pages", sheets.files},
        {"motion_strips", pages}, {"max_static_hold_sec", still.longest}, {"max_shimmer_pct", motion.max_shimmer},
        {"static_holds", still.holds}, {"warnings", warnings},
        {"review_findings", review_findings}, {"expectations", expectations},
        {"thresholds", {{"static_hold_sec", 1.0}, {"static_rgb_delta", 10}, {"static_channel_fraction", .001},
                        {"scene_score", 12}, {"flash_delta", 25}, {"black_ratio", .90},
                        {"short_holds_per_sec", 6}, {"shimmer_pct_max", 3.5}}},
        {"defects", defects}, {"qa_sec", now_sec() - start}
    };
}

void publish_evidence(const fs::path& temp, const fs::path& out, const fs::path& motion,
                      const std::vector<fs::path>& inputs) {
    std::vector<std::pair<fs::path, fs::path>> files;
    for (const auto& file : fs::recursive_directory_iterator(temp)) {
        if (!file.is_regular_file()) continue;
        const auto rel = file.path().lexically_relative(temp);
        fs::path dir = rel.parent_path() == "motion" ? motion : out / rel.parent_path();
        const auto dest = outputs::directory(dir) / rel.filename();
        outputs::protect(dest, inputs);
        files.emplace_back(file.path(), dest);
    }
    for (const auto& [from, to] : files) outputs::publish(from, to);
}

}

int qa(const Args& args) {
    const auto out = outputs::directory(args.require("out"));
    const auto report = out / "qa_report.json";
    fs::path video = args.get("video", args.pos.empty() ? "" : args.pos.front());
    fs::path project = args.get("project");
    outputs::protect(report, {video, project});
    json result;
    int code = 1;
    try {
        video = asset_path({}, video);
        if (!project.empty()) project = asset_path({}, project);
        const auto fail_on = requested_failures(args);
        const int strips = args.integer("motion-strips", 0);
        if (!strips && args.has("motion-dir")) throw std::invalid_argument("--motion-dir requires --motion-strips");
        const fs::path motion = args.get("motion-dir", (out.parent_path() / ("motion_" + std::to_string(strips) + "fps")).string());
        double input_hash_sec = 0;
        const auto input_hashes = [&] {
            const auto start = now_sec();
            json hashes{{"video_sha256", sha256_file(video)},
                        {"project_sha256", project.empty() ? json(nullptr) : json(sha256_file(project))}};
            input_hash_sec += now_sec() - start;
            return hashes;
        };
        const auto inputs = input_hashes();
        outputs::Scratch working(out);
        result = inspect_movie(video, working.path(), project, strips, fs::path(args.get("fonts")), fail_on);
        const auto sheet = working.path() / "cutsheet.jpg";
        result["artifacts"] = {{"cutsheet_sha256", fs::is_regular_file(sheet) ? json(sha256_file(sheet)) : json(nullptr)}};
        if (input_hashes() != inputs) throw std::runtime_error("QA input changed during processing");
        result["inputs"] = inputs;
        result["input_hash_sec"] = input_hash_sec;
        publish_evidence(working.path(), out, motion, {video, project});
        code = result.at("defects").empty() ? 0 : 2;
    } catch (const std::exception& error) {
        result = json{{"error", "qa_processing"}, {"detail", std::string(error.what()).substr(0, 300)}};
    }
    result["schema"] = "vf-qa@1";
    result["status_scope"] = "technical_and_explicit_expectations";
    result["editorial_review"] = {{"status", "pending"}};
    result["exit_code"] = code;
    result["status"] = code == 0 ? "PASS" : code == 1 ? "ERROR" : "DEFECT";
    write_json(report, result);
    json summary;
    for (const auto* key : {"status", "status_scope", "exit_code", "defects", "review_findings", "editorial_review",
                           "expectations", "inputs", "artifacts", "input_hash_sec", "total_frames", "max_static_hold_sec", "max_shimmer_pct", "warnings", "error", "detail"})
        if (result.contains(key)) summary[key] = result.at(key);
    std::cout << summary.dump() << '\n';
    return code;
}

}
