#include "render_detail.hpp"
#include "vf_outputs.hpp"
#include <charconv>

#include <condition_variable>
#include <cstring>
#include <iomanip>
#include <mutex>
#include <numbers>
#include <set>
#include <sstream>
#include <sys/resource.h>
#include <thread>

namespace vf {
namespace scene {
fs::path file(const fs::path& root, const fs::path& src) {
    if (src.empty() || src.is_absolute())
        throw std::invalid_argument("Project media paths must be relative");
    return asset_path(root, src);
}
}

namespace {
using scene::Frame;
using scene::Project;
using scene::TextLayer;
using scene::file;
using scene::check;
using Sink = std::function<void(int, const uint8_t*, int, int)>;
using XY = std::array<double, 2>;

std::string decimal(double x) {
    if (!std::isfinite(x))
        throw std::invalid_argument("Nonfinite number");
    std::ostringstream stream;
    stream << std::fixed << std::setprecision(9) << x;
    return stream.str();
}

void append(Strings& cmd, std::initializer_list<std::string> args) {
    cmd.insert(cmd.end(), args.begin(), args.end());
}

void codec_options(Strings& cmd, const std::string& encoder) {
    append(cmd, {"-c:v", encoder});
    if (encoder == "h264_videotoolbox")
        append(cmd, {"-allow_sw", "0", "-b:v", "12M"});
    else if (encoder == "h264_nvenc")
        append(cmd, {"-preset", "p4", "-cq", "19", "-b:v", "0"});
    else if (encoder == "libx264")
        append(cmd, {"-preset", "veryfast", "-crf", "19"});
    else
        throw std::invalid_argument("Unsupported encoder");
    append(cmd, {"-bf", "0", "-pix_fmt", "yuv420p"});
}

bool still(const fs::path& path) {
    auto ext = outputs::lower_ext(path);
    return ext == ".jpg" || ext == ".jpeg" || ext == ".png" || ext == ".bmp" ||
           ext == ".webp" || ext == ".avif" || ext == ".tif" || ext == ".tiff";
}

void motion(json& s, const json* prev) {
    auto kind = s.at("type");
    bool same = kind == "image" && prev && prev->at("type") == "image" && prev->at("src") == s.at("src");
    auto focus = s.value("focus", same ? prev->at("focus_end").get<XY>() : XY{.5, .5});
    auto start = same ? prev->at("focus_end").get<XY>() : focus;
    auto end = s.value("focus_end", focus);
    auto pan = s.value("pan", "");
    if (!pan.empty()) {
        if (pan != "left" && pan != "right" && pan != "up" && pan != "down")
            throw std::invalid_argument("Invalid pan direction");
        size_t axis = pan == "up" || pan == "down";
        bool reverse = pan == "left" || pan == "up";
        if (!same && !s.contains("focus"))
            start[axis] = reverse ? 1 : 0;
        end[axis] = reverse ? 0 : 1;
    }
    for (double v : {start[0], start[1], end[0], end[1]})
        if (!(v >= 0 && v <= 1))
            throw std::invalid_argument("Expected normalized focus coordinates");
    s["focus"] = start;
    s["focus_end"] = end;
    bool full = kind == "video" || kind == "image" || kind == "full";
    double z0 = full ? 1.07 : 1., z1 = full ? (kind == "image" ? 1.18 : 1.20) : 1.;
    if (s.contains("zoom")) {
        const auto& zoom = s.at("zoom");
        if (zoom.is_array()) {
            if (zoom.size() != 2)
                throw std::invalid_argument("Zoom expects a positive number or two numbers");
            z0 = zoom.at(0);
            z1 = zoom.at(1);
        } else {
            z0 = z1 = zoom.get<double>();
        }
    } else if (same) {
        z1 = prev->at("_z1");
    }
    if (same)
        z0 = prev->at("_z1");
    if (!(z0 > 0 && z1 > 0 && z0 <= 1000 && z1 <= 1000))
        throw std::invalid_argument("Invalid zoom");
    s["_z0"] = z0;
    s["_z1"] = z1;
}

void timing(Project& p, const fs::path& project_path, double scale) {
    auto path = asset_path({}, project_path);
    p.root = path.parent_path();
    p.data = read_json(path);
    auto& data = p.data;
    if (!data.is_object() || data.value("schema", "vf-project@1") != "vf-project@1")
        throw std::invalid_argument("Unsupported project schema");
    auto mode = data.value("bg_mode", "editorial");
    p.fps = data.value("fps", mode == "paper" ? 60. : 30.);
    for (auto key : {"width", "height"})
        if (data.contains(key) && (!data.at(key).is_number_integer() || data.at(key).get<double>() < 16 ||
                                   data.at(key).get<double>() > 16384))
            throw std::invalid_argument("Invalid project dimensions");
    int w = data.value("width", 1280), h = data.value("height", 720);
    if (!(p.fps > 0 && p.fps <= 240 && scale > 0 && scale <= 1) ||
        w < 16 || h < 16 || w > 16384 || h > 16384 || w % 2 || h % 2 || int64_t(w) * h > 67108864)
        throw std::invalid_argument("Expected even dimensions, 0 < fps <= 240 and 0 < scale <= 1");
    p.w = std::max(16, 2 * int(std::nearbyint(w * scale * .5)));
    p.h = std::max(16, 2 * int(std::nearbyint(h * scale * .5)));
    p.scale = double(p.h) / h;
    if (!data.contains("voice_wav") && fs::is_regular_file(p.root / "voice.wav"))
        data["voice_wav"] = "voice.wav";
    auto& shots = data.at("shots");
    if (!shots.is_array() || shots.empty())
        throw std::invalid_argument("Shots must be a nonempty array");
    static const std::set<std::string> types{"bg", "video", "full", "image", "box", "meme", "character",
        "split", "preset", "head", "cut", "card", "card_meme", "blank", "blank_center", "captions"};
    double at = 0;
    const json* prev = nullptr;
    int anchor = 0;
    for (auto& s : shots) {
        double start = s.at("start"), end = s.at("end");
        if (start < 0 || std::abs(at - start) > 1e-6 || end <= start || end * p.fps > 2147483646)
            throw std::invalid_argument("Gap, overlap, or invalid shot duration at shot " + std::to_string(p.starts.size() + 1));
        int a = int(std::nearbyint(start * p.fps)), b = int(std::nearbyint(end * p.fps));
        if (a != p.total || b <= a)
            throw std::invalid_argument("Shot must cover at least one complete frame");
        auto kind = s.value("type", s.value("kind", ""));
        if (!types.contains(kind))
            throw std::invalid_argument("Unknown shot type: " + kind);
        s["type"] = kind;
        if (!s.contains("bg_mode"))
            s["bg_mode"] = mode;
        for (auto key : {"grain_alpha", "vignette"})
            if (!s.contains(key) && data.contains(key))
                s[key] = data.at(key);
        if (kind == "split" && (!s.at("images").is_array() || s.at("images").size() < 2 || s.at("images").size() > 3))
            throw std::invalid_argument("Split requires two or three images");
        if (s.value("src_in", 0.) < 0)
            throw std::invalid_argument("Negative media offset");
        if (kind == "preset")
            s.at("preset_name").get_ref<const std::string&>();
        if (kind != "blank" || !s.value("hold", false))
            anchor = int(p.starts.size());
        s["_anchor"] = anchor;
        s["_start"] = a;
        s["_end"] = b;
        motion(s, prev);
        p.starts.push_back(a);
        p.total = b;
        prev = &s;
        at = end;
    }
}

Strings sources(const json& shot) {
    if (shot.at("type") == "split") {
        Strings refs;
        for (const auto& item : shot.at("images"))
            refs.push_back((item.is_object() ? item.at("src") : item).get<std::string>());
        return refs;
    }
    static const std::set<std::string> required{"video", "full", "image", "box", "meme", "cut", "character", "card_meme"};
    if (shot.contains("src") || required.contains(shot.at("type").get<std::string>()))
        return {shot.at("src").get<std::string>()};
    return {};
}

struct Track {
    fs::path source;
    double at, offset, duration, gain, outro_fade, duck_down, duck_up, loop_crossfade;
    bool loop, music;
};

std::vector<Track> tracks(const Project& p) {
    double duration = p.total / p.fps;
    std::vector<Track> result;
    auto add = [&](json spec, bool music, double gain) {
        if (spec.is_string())
            spec = {{"src", spec.get<std::string>()}};
        if (!spec.is_object())
            throw std::invalid_argument("Invalid audio track");
        auto source = file(p.root, spec.at("src").get<std::string>());
        double lead = spec.value("whoosh_lead", spec.value("whoosh_lead_frames", 0.) / 30.);
        double at = spec.value("start", spec.value("at", 0.));
        double trim = spec.value("src_in", spec.value("src_offset", 0.));
        if (lead < 0 || at < 0 || trim < 0)
            throw std::invalid_argument("Negative audio track time");
        at = std::max(0., at - lead);
        double length = std::min({spec.value("end", duration) - at, spec.value("duration", duration), duration - at});
        gain = spec.value("volume", gain);
        if (spec.contains("gain_db")) {
            double db = spec.at("gain_db");
            if (db < -144 || db > 36)
                throw std::invalid_argument("Invalid gain_db");
            gain = std::pow(10., db / 20);
        }
        if (!(gain >= 0 && gain <= 64 && length > 0))
            throw std::invalid_argument("Invalid audio track duration or volume");
        double outro_fade = std::max(0., spec.value("outro_fade_sec", .5));
        double duck_down = std::max(0., spec.value("duck_fade_down_sec", .02));
        double duck_up = std::max(0., spec.value("duck_fade_up_sec", .08));
        double loop_cf = spec.value("loop_crossfade", 30.);
        if (!std::isfinite(loop_cf) || loop_cf < 0)
            throw std::invalid_argument("Negative loop crossfade");
        result.push_back({source, at, trim, length, gain, outro_fade, duck_down, duck_up, loop_cf,
                          spec.value("loop", music), music});
    };
    if (p.data.contains("voice_wav") && !p.data.at("voice_wav").is_null())
        add(p.data.at("voice_wav"), false, 1.);
    for (auto name : {"bgm", "sfx"}) {
        if (!p.data.contains(name) || p.data.at(name).is_null())
            continue;
        const auto& entries = p.data.at(name);
        bool music = std::string_view(name) == "bgm";
        double volume = music ? std::pow(10., -15.4 / 20) : .7;
        if (entries.is_array()) {
            for (const auto& entry : entries)
                add(entry, music, volume);
        } else {
            add(entries, music, volume);
        }
    }
    for (const auto& shot : p.data.at("shots"))
        if ((shot.at("type") == "video" || shot.at("type") == "full") && !shot.value("mute", true))
            add(shot, false, 1.);
    return result;
}

void write_music_pcm(const Project& p, const Track& track, const fs::path& output) {
    constexpr int rate = 48000;
    constexpr size_t block_frames = 65536;
    const size_t length = size_t(std::llround(rate * track.duration));
    if (!length)
        throw std::invalid_argument("Empty background music");
    // Spool once: bounded memory even when the decoded source itself is long.
    // Scratch is removed on normal exit and exceptions, not on SIGKILL.
    outputs::Scratch scratch(output.parent_path());
    std::fstream source(scratch.path() / "decoded.f32", std::ios::binary | std::ios::in |
                        std::ios::out | std::ios::trunc);
    if (!source)
        throw std::runtime_error("Cannot create background music spool");
    Strings cmd{"ffmpeg", "-nostdin", "-v", "error", "-ss", decimal(track.offset),
                "-protocol_whitelist", "file,pipe", "-i", track.source.string(),
                "-vn", "-t", decimal(track.duration), "-ac", "2", "-ar", "48000", "-f", "f32le", "pipe:1"};
    Pipe pipe(cmd, "r");
    std::vector<float> block(block_frames * 2), head(block_frames * 2), env(block_frames);
    size_t frames = 0;
    while (size_t got = pipe.read(block.data(), block.size() * sizeof(float))) {
        if (got % (2 * sizeof(float)))
            throw std::runtime_error("Incomplete stereo frame in background music");
        source.write(reinterpret_cast<const char*>(block.data()), std::streamsize(got));
        if (!source)
            throw std::runtime_error("Failed to spool background music");
        frames += got / (2 * sizeof(float));
    }
    if (pipe.close())
        throw std::runtime_error("Failed to decode background music");
    if (!frames)
        throw std::invalid_argument("Empty background music");
    source.flush();
    if (!source)
        throw std::runtime_error("Failed to flush background music spool");
    auto disk_read = [&](size_t first, size_t n, float* dest) {
        if (first > frames || n > frames - first)
            throw std::logic_error("Background music source range out of bounds");
        source.seekg(std::streamoff(first) * (2 * sizeof(float)), std::ios::beg);
        if (!source.read(reinterpret_cast<char*>(dest), std::streamsize(n * 2 * sizeof(float))))
            throw std::runtime_error("Failed to read background music spool");
    };
    // Avoid a disk seek per sample for extremely short loop sources.
    std::vector<float> cache;
    if (frames <= block_frames) {
        cache.resize(frames * 2);
        disk_read(0, frames, cache.data());
    }
    auto read = [&](size_t first, size_t n, float* dest) {
        if (!cache.empty())
            std::memcpy(dest, cache.data() + first * 2, n * 2 * sizeof(float));
        else
            disk_read(first, n, dest);
    };
    const bool repeat = track.loop && frames < length;
    const size_t written = repeat ? length : std::min(length, frames);
    const size_t overlap = std::min(size_t(std::llround(rate * track.loop_crossfade / 30.0)), frames / 2);
    const size_t period = frames - overlap;

    // Precompute global ramp extents once; never restart a ramp at a block edge.
    struct Span { size_t begin, end; float v0, v1; };
    std::vector<Span> spans;
    const float gain = float(track.gain), default_low = std::min(gain, .001f);
    const size_t down_n = size_t(std::llround(rate * track.duck_down));
    const size_t up_n = size_t(std::llround(rate * track.duck_up));
    auto add_span = [&](size_t a, size_t b, float v0, float v1) {
        if (a < b) spans.push_back({a, b, v0, v1});
    };
    for (const auto& shot : p.data.at("shots")) {
        auto tag = shot.value("tag", shot.value("beat", ""));
        if (!shot.value("duck", false) && !shot.contains("duck_db") && tag != "pause" && tag != "twist")
            continue;
        float low = shot.contains("duck_db")
            ? std::min(gain, float(std::pow(10., shot.at("duck_db").get<double>() / 20.)))
            : default_low;
        long long l_raw = std::llround((shot.at("start").get<double>() - track.at) * rate);
        long long r_raw = std::llround((shot.at("end").get<double>() - track.at) * rate);
        size_t left = size_t(std::clamp<long long>(l_raw, 0, static_cast<long long>(length)));
        size_t right = size_t(std::clamp<long long>(r_raw, 0, static_cast<long long>(length)));
        if (left >= right)
            continue;
        add_span(left > down_n ? left - down_n : 0, left, gain, low);
        add_span(left, right, low, low);
        add_span(right, right + std::min(up_n, length - right), low, gain);
    }
    std::sort(spans.begin(), spans.end(), [](const Span& a, const Span& b) { return a.begin < b.begin; });
    std::vector<const Span*> active;
    size_t next_span = 0;
    const size_t outro = std::min(written, size_t(std::llround(track.outro_fade * rate)));
    const size_t outro_base = written - outro;
    std::ofstream out(output, std::ios::binary);
    if (!out)
        throw std::runtime_error("Cannot create processed music");
    for (size_t first = 0; first < length;) {
        const size_t count = std::min(block_frames, length - first), last = first + count;
        std::fill_n(block.data(), count * 2, 0.f);
        if (!repeat) {
            if (first < written)
                read(first, std::min(count, written - first), block.data());
        } else {
            // Each full source copy starts P=F-O samples after the previous one.
            // Its head is mixed with the previous tail only when the previous
            // copy ended strictly before length. This preserves the old loop's
            // retroactive seam even when only one new frame is appended.
            for (size_t i = first; i < last;) {
                const size_t cycle = i / period, pos = i % period;
                float* dst = block.data() + (i - first) * 2;
                if (cycle && pos < overlap) {
                    const size_t n = std::min(last - i, overlap - pos);
                    read(period + pos, n, dst);
                    if (length - cycle * period > overlap) {
                        read(pos, n, head.data());
                        for (size_t j = 0; j < n; ++j) {
                            double theta = overlap > 1 ? (.5 * std::numbers::pi * (pos + j) / (overlap - 1)) : 0.;
                            float fade_in = float(std::sin(theta)), fade_out = float(std::cos(theta));
                            dst[j * 2] = dst[j * 2] * fade_out + head[j * 2] * fade_in;
                            dst[j * 2 + 1] = dst[j * 2 + 1] * fade_out + head[j * 2 + 1] * fade_in;
                        }
                    }
                    i += n;
                } else {
                    const size_t n = std::min(last - i, period - pos);
                    read(pos, n, dst);
                    i += n;
                }
            }
        }
        std::fill_n(env.data(), count, gain);
        std::erase_if(active, [&](const Span* s) { return s->end <= first; });
        while (next_span < spans.size() && spans[next_span].begin < last) {
            if (spans[next_span].end > first)
                active.push_back(&spans[next_span]);
            ++next_span;
        }
        for (const Span* s : active) {
            const size_t a = std::max(first, s->begin), b = std::min(last, s->end);
            const size_t span = s->end - s->begin;
            for (size_t i = a; i < b; ++i) {
                float curve = s->v0;
                if (s->v0 != s->v1) {
                    double t = span > 1 ? (std::numbers::pi * (i - s->begin) / (span - 1)) : std::numbers::pi;
                    curve = s->v0 + (s->v1 - s->v0) * float(.5 - .5 * std::cos(t));
                }
                env[i - first] = std::min(env[i - first], curve);
            }
        }
        if (outro) {
            for (size_t i = std::max(first, outro_base); i < std::min(last, written); ++i) {
                const size_t j = i - outro_base;
                double t = outro > 1 ? (.5 * std::numbers::pi * j / (outro - 1)) : .5 * std::numbers::pi;
                float f = (j + 1 == outro) ? 0.f : float(std::cos(t));
                env[i - first] *= f;
            }
        }
        for (size_t i = 0; i < count; ++i) {
            block[i * 2] *= env[i];
            block[i * 2 + 1] *= env[i];
        }
        out.write(reinterpret_cast<const char*>(block.data()), std::streamsize(count * 2 * sizeof(float)));
        if (!out)
            throw std::runtime_error("Failed to write processed music");
        first = last;
    }
    out.close();
    if (!out)
        throw std::runtime_error("Failed to close processed music");
}

void mix(const Project& p, const fs::path& movie, const fs::path& dest) {
    double duration = p.total / p.fps;
    auto inputs = tracks(p);
    outputs::Scratch audio_tmp(dest.parent_path());
    Strings cmd{"ffmpeg", "-y", "-nostdin", "-v", "error", "-i", fs::absolute(movie).string()};
    if (inputs.empty()) {
        append(cmd, {"-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-map", "0:v:0", "-map", "1:a:0"});
    } else {
        std::string graph, combined;
        int i = 0;
        for (const auto& track : inputs) {
            std::string id = std::to_string(++i);
            double vol = track.gain;
            if (track.music) {
                auto pcm = audio_tmp.path() / ("music-" + id + ".f32");
                write_music_pcm(p, track, pcm);
                append(cmd, {"-f", "f32le", "-ar", "48000", "-ac", "2", "-i", pcm.string()});
                vol = 1.0;
            } else {
                if (track.loop)
                    append(cmd, {"-stream_loop", "-1"});
                append(cmd, {"-ss", decimal(track.offset), "-t", decimal(track.duration), "-protocol_whitelist", "file,pipe",
                             "-i", track.source.string()});
            }
            graph += "[" + id + ":a:0]aresample=48000,asetpts=N/SR/TB,aformat=channel_layouts=stereo,volume=" + decimal(vol);
            graph += ",adelay=" + std::to_string(std::llround(track.at * 48000)) + "S:all=1[a" + id + "];";
            combined += "[a" + id + "]";
        }
        graph += combined + "amix=inputs=" + std::to_string(inputs.size()) + ":duration=longest:normalize=0,apad,atrim=end_sample=" +
                 std::to_string(std::llround(duration * 48000)) +
                 ",loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,alimiter=limit=0.89:level=false:latency=1,asetpts=N/SR/TB[a]";
        append(cmd, {"-filter_complex", graph, "-map", "0:v:0", "-map", "[a]"});
    }
    append(cmd, {"-t", decimal(duration), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                 "-movflags", "+faststart", fs::absolute(dest).string()});
    if (run(cmd))
        throw std::runtime_error("Audio mux failed");
}


double wav_duration(const fs::path& path) {
    std::ifstream stream(path, std::ios::binary);
    auto read = [&](size_t n) {
        std::array<unsigned char, 16> b{};
        if (!stream.read(reinterpret_cast<char*>(b.data()), std::streamsize(n)))
            throw std::invalid_argument("Truncated WAV header");
        return b;
    };
    auto little = [](const unsigned char* b) {
        return uint32_t(b[0]) | uint32_t(b[1]) << 8 | uint32_t(b[2]) << 16 | uint32_t(b[3]) << 24;
    };
    const auto header = read(12);
    const uint64_t limit = uint64_t(little(header.data() + 4)) + 8;
    if (std::memcmp(header.data(), "RIFF", 4) || std::memcmp(header.data() + 8, "WAVE", 4) ||
        limit > fs::file_size(path))
        throw std::invalid_argument("Invalid or truncated voice WAV");
    uint32_t rate = 0, block = 0;
    for (uint64_t pos = 12; pos + 8 <= limit;) {
        stream.seekg(std::streamoff(pos));
        auto chunk = read(8);
        uint32_t size = little(chunk.data() + 4);
        if (pos + 8 + size > limit)
            throw std::invalid_argument("Truncated WAV chunk");
        if (!std::memcmp(chunk.data(), "fmt ", 4) && size >= 16) {
            auto fmt = read(16);
            uint32_t kind = fmt[0] | fmt[1] << 8;
            if (kind != 1 && kind != 3 && kind != 65534)
                throw std::invalid_argument("Expected PCM or float WAV");
            rate = little(fmt.data() + 4);
            block = fmt[12] | fmt[13] << 8;
        }
        if (!std::memcmp(chunk.data(), "data", 4) && block && rate && size && size % block == 0)
            return double(size / block) / rate;
        pos += 8ull + size + (size & 1);
    }
    throw std::invalid_argument("Empty or invalid WAV data");
}

void verify_binding(const Project& p, std::vector<fs::path>& refs) {
    const auto& data = p.data;
    if (data.contains("voice_wav") && !data.at("voice_wav").is_null()) {
        const auto& voice = data.at("voice_wav");
        auto src = (voice.is_object() ? voice.at("src") : voice).get<std::string>();
        auto duration = wav_duration(file(p.root, src));
        double end = data.at("shots").back().at("end");
        if (std::abs(duration - end) > .5 / p.fps + 1e-6)
            throw std::invalid_argument("Final shot differs from voice duration by more than half a frame");
    }
    fs::path script;
    json stamp;
    if (fs::exists(p.root / ".vf-voice.json") || fs::is_symlink(p.root / ".vf-voice.json")) {
        auto binding = file(p.root, ".vf-voice.json");
        refs.push_back(binding);
        stamp = read_json(binding);
        if (stamp.value("schema", "") != "vf-voice@1")
            throw std::invalid_argument("Invalid speech binding");
        script = stamp.at("script").get<std::string>();
        if (script.is_absolute()) {
            auto base = fs::canonical(p.root);
            script = fs::canonical(asset_path({}, script)).lexically_relative(base);
        }
        if (script.empty() || (script.extension() != ".txt" && script.extension() != ".md" && script.extension() != ".tsv"))
            throw std::invalid_argument("Invalid bound script");
        for (auto name : {"voice.wav", "words.json", "lines.json"}) {
            auto src = file(p.root, name);
            if (sha256_file(src) != stamp.at("hashes").at(name).get<std::string>())
                throw std::invalid_argument("Stale speech artifact: " + std::string(name));
            refs.push_back(src);
        }
    } else if (fs::is_regular_file(p.root / "script.txt")) {
        script = "script.txt";
    }
    if (!script.empty()) {
        auto source = file(p.root, script);
        auto digest = sha256_file(source);
        if ((!stamp.is_null() && stamp.at("script_sha256").get<std::string>() != digest) ||
            (data.contains("script_sha256") && !data.at("script_sha256").is_null() &&
             data.at("script_sha256").get<std::string>() != digest))
            throw std::invalid_argument("Script changed; regenerate speech and the project");
        refs.push_back(source);
    }
}

std::vector<fs::path> prepare(const Args& args, Project& p, const fs::path& path, double scale,
                             bool validate_only = false, int worker_ceiling = 128) {
    timing(p, path, scale);
    int defaults = std::clamp(int(std::thread::hardware_concurrency()), 1, 8);
    int workers = args.integer("workers", defaults);
    if (workers < 1 || workers > 128)
        throw std::invalid_argument("Expected 1..128 workers");
    p.workers = std::min({workers, p.total, worker_ceiling});
    if (uint64_t(p.w) * p.h * 8 * p.workers > 3000000000ull)
        throw std::invalid_argument("Frame buffers too large. Reduce --workers");
    p.style = p.data.value("subtitle_style", json::object());
    if (!p.style.contains("highlight_words") && p.data.contains("highlight_words"))
        p.style["highlight_words"] = p.data.at("highlight_words");
    p.fonts = fs::absolute(args.get("fonts", (p.root / "fonts").string()));
    p.primary = resolve_render_font(args, p.root, p.style.value("font", "sans.ttf"));
    std::vector<fs::path> refs{path, p.primary};
    verify_binding(p, refs);
    for (const auto& shot : p.data.at("shots")) {
        for (const auto& src : sources(shot))
            refs.push_back(file(p.root, src));
        if (shot.at("type") == "head") {
            auto name = shot.value("font", p.data.value("editorial", json::object()).value("head_font", "sans.ttf"));
            refs.push_back(resolve_render_font(args, p.root, name));
        }
    }
    for (const auto& t : tracks(p))
        refs.push_back(t.source);
    for (auto key : {"lines_json", "words_json"})
        if (p.data.contains(key))
            refs.push_back(file(p.root, p.data.at(key).get<std::string>()));
    if (p.data.contains("source_hashes")) {
        for (const auto& [name, digest] : p.data.at("source_hashes").items()) {
            auto source = file(p.root, name);
            if (sha256_file(source) != digest.get<std::string>())
                throw std::invalid_argument("Stale source hash: " + name);
            refs.push_back(source);
        }
    }
    auto editorial = p.data.value("editorial", json::object());
    auto optional_plate = [&](const std::string& key, const std::string& fallback) -> fs::path {
        if (editorial.contains(key)) {
            auto media = file(p.root, editorial.at(key).get<std::string>());
            refs.push_back(media);
            return media;
        }
        auto local = p.root / "assets" / fallback;
        if (fs::is_regular_file(local)) {
            auto media = file(p.root, "assets/" + fallback);
            refs.push_back(media);
            return media;
        }
        if (const char* env_assets = std::getenv("VU_ASSETS_DIR"); env_assets && *env_assets) {
            fs::path base = fs::absolute(env_assets);
            check_path(base);
            for (const auto& sub : {fs::path(fallback), fs::path("core") / fallback, fs::path("overlay") / fallback}) {
                auto cand = base / sub;
                if (fs::is_regular_file(cand)) {
                    check_path(cand);
                    refs.push_back(cand);
                    return cand;
                }
            }
        }
        return fs::path{};
    };
    p.bg_video = optional_plate("bg_video", "bg-black.mp4");
    p.grain_video = optional_plate("grain", "paint-grain.mp4");
    scene::prepare_type(p);
    if (!validate_only)
        scene::prepare_background(p);
    auto directory = fs::absolute(args.get("presets-dir", (p.root / "presets").string()));
    p.presets = std::make_unique<PresetRegistry>(args, directory, p.root, p.fonts);
    if (validate_only)
        p.presets->validate(p.data.at("shots"));
    else
        p.presets->prepare(p.data.at("shots"));
    return refs;
}

class Clip {
    int w = 0, h = 0, count = 0, cursor = -1;
    BLImage current;
    std::unique_ptr<Pipe> pipe;
public:
    Clip(const fs::path& path, int width, int height, int total, double fps, double trim, bool loop, bool blend = false) {
        bool single = still(path);
        if (single && current.read_from_file(path.c_str()) == BL_SUCCESS)
            return;
        auto info = probe(path);
        double ratio = std::min({1., 2. * width / info.width, 2. * height / info.height});
        w = std::max(2, 2 * int(std::lround(info.width * ratio * .5)));
        h = std::max(2, 2 * int(std::lround(info.height * ratio * .5)));
        count = single ? 1 : total;
        Strings cmd{"ffmpeg", "-nostdin", "-v", "fatal", "-threads", "1", "-filter_threads", "1"};
        if (loop && !single)
            append(cmd, {"-stream_loop", "-1"});
        append(cmd, {"-ss", decimal(trim), "-protocol_whitelist", "file,pipe", "-i", path.string(), "-map", "0:v:0", "-an"});
        std::string filter;
        if (!single) {
            if (blend && outputs::lower_ext(path) != ".gif" && (loop || total > 2))
                filter += "framerate=fps=" + decimal(fps) + ":interp_start=0:interp_end=255:scene=8.2,";
            filter += "fps=" + decimal(fps) + ",tpad=stop_mode=clone:stop_duration=" + decimal(total / fps) + ",";
        }
        filter += "scale=" + std::to_string(w) + ":" + std::to_string(h) + ",format=bgra";
        append(cmd, {"-vf", filter, "-frames:v", std::to_string(count), "-fps_mode", "passthrough", "-threads", "1",
                     "-f", "rawvideo", "-pix_fmt", "bgra", "pipe:1"});
        pipe = std::make_unique<Pipe>(cmd, "r");
    }

    BLImage frame(int index) {
        if (!pipe)
            return current;
        if (index < cursor)
            throw std::invalid_argument("Media frames must be decoded in order");
        index = std::min(index, count - 1);
        if (index == cursor)
            return current;
        size_t bytes = size_t(w) * h * 4;
        BLImage decoded(w, h, BL_FORMAT_PRGB32);
        BLImageData data{};
        check(decoded.make_mutable(&data), "Allocate decoder frame");
        if (!data.pixel_data || std::abs(data.stride) < 4 * w)
            throw std::runtime_error("Decoder target is too narrow for BGRA");
        std::vector<uint8_t> packed;
        if (data.stride != 4 * w)
            packed.resize(bytes);
        auto* pixels = packed.empty() ? static_cast<uint8_t*>(data.pixel_data) : packed.data();
        while (cursor < index) {
            if (pipe->read(pixels, bytes) != bytes)
                throw std::runtime_error("Video decoder returned a short frame");
            ++cursor;
        }
        for (size_t j = 0; j < bytes; j += 4) {
            unsigned a = pixels[j + 3];
            if (a < 255)
                for (size_t c = 0; c < 3; ++c)
                    pixels[j + c] = uint8_t((pixels[j + c] * a + 127) / 255);
        }
        if (!packed.empty())
            for (int y = 0; y < h; ++y)
                std::memcpy(static_cast<uint8_t*>(data.pixel_data) + y * data.stride,
                            pixels + size_t(y) * w * 4, size_t(w) * 4);
        if (cursor + 1 == count) {
            if (pipe->close())
                throw std::runtime_error("Video decoder failed");
            pipe.reset();
        }
        current = std::move(decoded);
        return current;
    }
};

class Producer {
    const Args& args;
    const Project& p;
    std::unique_ptr<Clip> ground, grain;
    std::vector<std::unique_ptr<Clip>> media;
    std::vector<TextLayer> titles;
    TextLayer caption;
    std::string last_text;
    int last_anchor = -1, last_shot = -1;
public:
    Producer(const Args& args, const Project& p) : args(args), p(p) {}

    Frame next(int frame) {
        const auto& shots = p.data.at("shots");
        int id = int(std::upper_bound(p.starts.begin(), p.starts.end(), frame) - p.starts.begin()) - 1;
        const auto& active = shots.at(id);
        int anchor = active.at("_anchor");
        const auto& shot = shots.at(anchor);
        int start = shot.at("_start"), stop = shot.at("_end");
        int tick = std::min(frame, stop - 1);
        if (anchor != last_anchor) {
            media.clear();
            auto& type = shot.at("type");
            auto mode = shot.value("bg_mode", "editorial");
            bool blend = mode == "editorial" || mode == "paper";
            for (const auto& src : sources(shot)) {
                auto path = file(p.root, src);
                bool loop = shot.value("loop", type == "character" || type == "meme" || type == "box" ||
                                         outputs::lower_ext(path) == ".gif");
                media.push_back(std::make_unique<Clip>(path, p.w, p.h, stop - start, p.fps, shot.value("src_in", 0.), loop, blend));
            }
            titles = scene::titles_for(p, shot, args);
            last_anchor = anchor;
        }
        auto text = scene::caption_for(p, active, frame);
        if (last_shot != id || text != last_text) {
            caption = text.empty() ? TextLayer{} : scene::subtitle(p, active, text);
            last_text = text;
            last_shot = id;
        }
        Frame f;
        f.index = frame;
        f.tick = tick;
        f.shot = &shot;
        for (auto& clip : media)
            f.media.push_back(clip->frame(tick - start));
        if (!p.bg_video.empty() && scene::uses_backdrop(shot)) {
            if (!ground)
                ground = std::make_unique<Clip>(p.bg_video, p.w, p.h, p.total, p.fps, 0., true, true);
            f.ground = ground->frame(tick);
        }
        if (!p.grain_video.empty() && scene::grain_alpha(shot) > 0) {
            if (!grain)
                grain = std::make_unique<Clip>(p.grain_video, p.w / 2, p.h / 2, p.total, p.fps, 0., true, true);
            f.grain = grain->frame(tick);
        }
        f.titles = titles;
        f.caption = caption;
        return f;
    }
};

class FrameSlot {
    const Project& p;
    BLImage image;
    std::vector<uint8_t> packed;
    Frame frame;
    std::mutex mutex;
    std::condition_variable changed;
    bool pending = false, stopping = false;
    std::exception_ptr exception;
    std::thread thread;

    void work() {
        std::unique_lock lock(mutex);
        while (true) {
            changed.wait(lock, [&] { return pending || stopping; });
            if (stopping)
                break;
            lock.unlock();
            try {
                scene::compose(p, frame, image);
            } catch (...) {
                exception = std::current_exception();
            }
            lock.lock();
            pending = false;
            changed.notify_one();
        }
    }

public:
    explicit FrameSlot(const Project& project)
        : p(project), image(p.w, p.h, BL_FORMAT_PRGB32), thread([this] { work(); }) {}

    ~FrameSlot() {
        {
            std::lock_guard lock(mutex);
            stopping = true;
        }
        changed.notify_one();
        thread.join();
    }

    void send(Frame next) {
        std::lock_guard lock(mutex);
        frame = std::move(next);
        pending = true;
        changed.notify_one();
    }

    void receive(const Sink& sink) {
        std::unique_lock lock(mutex);
        changed.wait(lock, [&] { return !pending; });
        if (exception)
            std::rethrow_exception(exception);
        BLImageData data{};
        check(image.get_data(&data), "Read rendered frame");
        if (std::abs(data.stride) < p.w * 4 || !data.pixel_data)
            throw std::runtime_error("Invalid output stride");
        auto* pixels = static_cast<const uint8_t*>(data.pixel_data);
        if (data.stride != p.w * 4) {
            packed.resize(size_t(p.w) * p.h * 4);
            for (int y = 0; y < p.h; ++y)
                std::memcpy(packed.data() + size_t(y) * p.w * 4, pixels + y * data.stride, size_t(p.w) * 4);
            pixels = packed.data();
        }
        sink(frame.index, pixels, p.w, p.h);
    }
};

void generate(const Args& args, const Project& p, const std::vector<int>* selected, const Sink& sink) {
    int count = selected ? int(selected->size()) : p.total;
    if (!count)
        return;
    int n = std::min(count, p.workers);
    Producer producer(args, p);
    std::vector<std::unique_ptr<FrameSlot>> slots;
    for (int i = 0; i < n; ++i)
        slots.push_back(std::make_unique<FrameSlot>(p));
    int previous = -1;
    for (int i = 0; i < count; ++i) {
        int index = selected ? selected->at(i) : i;
        if (index <= previous || index >= p.total)
            throw std::invalid_argument("Frame indices must be increasing and in range");
        auto next = producer.next(index);
        auto& slot = slots[i % n];
        if (i >= n)
            slot->receive(sink);
        slot->send(std::move(next));
        previous = index;
    }
    for (int i = count - n; i < count; ++i)
        slots[i % n]->receive(sink);
}

int verify(const fs::path& path, int total, double fps) {
    auto csv = capture({"ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "packet=pts_time", "-of", "csv=p=0", path.string()});
    int count = 0;
    std::istringstream rows(csv);
    for (std::string line; std::getline(rows, line);) {
        if (line.empty())
            continue;
        double time = std::stod(line);
        if (!std::isfinite(time) || std::abs(time * fps - count) > .05)
            throw std::runtime_error("Video timestamp mismatch at packet " + std::to_string(count));
        ++count;
    }
    if (count != total)
        throw std::runtime_error("Encoded frame count mismatch");
    return count;
}

double peak_mb() {
    rusage stat{};
    if (getrusage(RUSAGE_SELF, &stat))
        throw std::runtime_error("Cannot read memory high-water mark");
#ifdef __APPLE__
    return stat.ru_maxrss / 1048576.;
#else
    return stat.ru_maxrss / 1024.;
#endif
}
}

std::vector<fs::path> inspect_project(const Args& args, Project& p, const fs::path& path, double scale) {
    return prepare(args, p, path, scale, true);
}

int verify_video(const fs::path& path, int total, double fps) {
    return verify(path, total, fps);
}

std::string select_encoder(const std::string& requested, int w, int h, double fps) {
    if (requested == "libx264")
        return requested;
    if (requested != "auto" && requested != "h264_videotoolbox" && requested != "h264_nvenc")
        throw std::invalid_argument("Invalid --encoder");
#ifdef __APPLE__
    const std::string hardware = "h264_videotoolbox";
#else
    const std::string hardware = "h264_nvenc";
#endif
    const auto candidate = requested == "auto" ? hardware : requested;
    Strings test{"ffmpeg", "-nostdin", "-v", "quiet", "-f", "lavfi", "-i",
                 "color=s=" + std::to_string(w) + "x" + std::to_string(h) + ":r=" + decimal(fps), "-frames:v", "3"};
    codec_options(test, candidate);
    append(test, {"-f", "null", "-"});
    if (!run(test))
        return candidate;
    if (requested != "auto")
        throw std::runtime_error("Requested hardware encoder unavailable: " + candidate);
    return "libx264";
}

Strings encode_command(const fs::path& movie, const std::string& encoder, int w, int h, double fps) {
    Strings cmd{"ffmpeg", "-nostdin", "-y", "-v", "error", "-filter_threads", "2", "-f", "rawvideo",
                "-pix_fmt", "bgra", "-s", std::to_string(w) + "x" + std::to_string(h), "-framerate", decimal(fps),
                "-i", "pipe:0", "-an"};
    codec_options(cmd, encoder);
    append(cmd, {"-video_track_timescale", "90000", fs::absolute(movie).string()});
    return cmd;
}

void render_selected(const Args& args, const fs::path& path, double scale, const std::vector<int>& frames, const Sink& sink) {
    Project p;
    prepare(args, p, path, scale, false, int(std::clamp<size_t>(frames.size(), 1, 128)));
    generate(args, p, &frames, sink);
}

void mux_video(const fs::path& path, const fs::path& movie, const fs::path& destination) {
    Project p;
    timing(p, path, 1.0);
    std::vector<fs::path> inputs{path, movie};
    for (const auto& track : tracks(p))
        inputs.push_back(track.source);
    outputs::protect(destination, inputs);
    mix(p, movie, destination);
}

json render_project(const Args& args, const fs::path& path, const fs::path& out, double scale) {
    double start = now_sec();
    Project p;
    auto refs = prepare(args, p, path, scale);
    auto directory = outputs::directory(out);
    auto final = directory / "final.mp4";
    auto report = directory / "telemetry.json";
    outputs::protect(final, refs);
    outputs::protect(report, refs);
    outputs::Scratch scratch(directory);
    auto movie = scratch.path() / "video.mp4";
    auto result = scratch.path() / "final.mp4";
    double prepared = now_sec();
    auto encoder = select_encoder(args.get("encoder", "auto"), p.w, p.h, p.fps);
    double before = now_sec();
    Pipe pipe(encode_command(movie, encoder, p.w, p.h, p.fps), "w");
    generate(args, p, nullptr, [&](int, const uint8_t* pixels, int w, int h) {
        pipe.write(pixels, size_t(w) * h * 4);
    });
    if (pipe.close())
        throw std::runtime_error("FFmpeg encoding failed with " + encoder);
    double rendered = now_sec();
    mix(p, movie, result);
    double mixed = now_sec();
    int packets = verify(result, p.total, p.fps);
    outputs::publish(result, final);
    double done = now_sec();
    json timing{
        {"total_frames", p.total}, {"duration_sec", p.total / p.fps}, {"render_sec", rendered - before},
        {"effective_fps", p.total / (rendered - before)}, {"mux_sec", mixed - rendered}, {"total_sec", done - start},
        {"encoder", encoder}, {"workers", p.workers}, {"width", p.w}, {"height", p.h}, {"fps", p.fps},
        {"peak_rss_mb", peak_mb()}, {"rss_scope", "host_process_high_water"}, {"output_bytes", fs::file_size(final)},
        {"verified_video_packets", packets}, {"font", p.primary.filename().string()}, {"caption_rows", p.cues.size()},
        {"per_stage_sec", {{"prepare", prepared - start}, {"probe", before - prepared},
                           {"render", rendered - before}, {"mux", mixed - rendered}, {"verify", done - mixed}}}};
    write_json(report, timing);
    return timing;
}

#ifdef VF_BGM_BENCHMARK
// Test-only entry point; use the production parser, Track and PCM/mux code.
int benchmark_bgm(const Args& args) {
    const fs::path path = args.require("project");
    const fs::path out = fs::absolute(args.require("out"));
    Project p;
    timing(p, path, 1.0);
    auto inputs = tracks(p);
    if (inputs.size() != 1 || !inputs.front().music)
        throw std::invalid_argument("Benchmark requires exactly one BGM track");
    outputs::protect(out, {path, inputs.front().source});
    const auto start = now_sec();
    if (args.has("movie"))
        mux_video(path, args.require("movie"), out);
    else
        write_music_pcm(p, inputs.front(), out);
    json report{{"stage_sec", now_sec() - start}, {"host_peak_mib", peak_mb()},
                {"output_bytes", fs::file_size(out)}};
    std::cout << report.dump() << '\n';
    return 0;
}
#endif

int frames(const Args& args) {
    const auto start = now_sec();
    auto integers = [](std::string_view text, size_t limit, std::string_view option) {
        std::vector<int> result;
        for (;;) {
            const auto comma = text.find(',');
            const auto token = text.substr(0, comma);
            int value = 0;
            const auto [end, error] = std::from_chars(token.data(), token.data() + token.size(), value);
            if (token.empty() || error != std::errc{} || end != token.data() + token.size() ||
                value < 0 || result.size() >= limit)
                throw std::invalid_argument("Invalid --" + std::string(option) +
                    ": expected at most " + std::to_string(limit) + " comma-separated nonnegative integers");
            result.push_back(value);
            if (comma == text.npos) break;
            text.remove_prefix(comma + 1);
        }
        return result;
    };
    auto selected = integers(args.require("frames"), 4096, "frames");
    std::sort(selected.begin(), selected.end());
    if (std::adjacent_find(selected.begin(), selected.end()) != selected.end())
        throw std::invalid_argument("--frames must not contain duplicates");
    auto roi = args.has("roi") ? integers(args.require("roi"), 4, "roi") : std::vector<int>{};
    const fs::path project = args.require("project");
    const fs::path requested_out = args.require("out");
    Project p;
    const auto inputs = prepare(args, p, project, args.number("scale", 1.), false,
                                int(std::min<size_t>(selected.size(), 128)));
    if (selected.back() >= p.total)
        throw std::invalid_argument("Requested frame is outside the project");
    if (!args.has("roi")) roi = {0, 0, p.w, p.h};
    if (roi.size() != 4 || roi[2] < 1 || roi[3] < 1 ||
        int64_t(roi[0]) + roi[2] > p.w || int64_t(roi[1]) + roi[3] > p.h)
        throw std::invalid_argument("--roi must fit inside the scaled frame");

    const auto out = outputs::directory(requested_out);
    const auto report = out / "frames.json";
    outputs::protect(report, inputs);
    outputs::Scratch scratch(out);
    const auto run_name = "frames-" + scratch.path().filename().string().substr(4);
    const auto bundle = scratch.path() / "images";
    fs::create_directory(bundle);
    Image crop(roi[2], roi[3]);
    json results = json::array();
    generate(args, p, &selected, [&](int index, const uint8_t* pixels, int w, int h) {
        if (w != p.w || h != p.h) throw std::runtime_error("Frame geometry changed");
        // The compositor supplies premultiplied BGRA. Its RGB channels are
        // exactly the visible color over black; preserve them without YUV loss.
        for (int y = 0; y < crop.h; ++y) {
            const auto* src = pixels + 4 * (size_t(y + roi[1]) * w + roi[0]);
            auto* dst = crop.rgb.data() + 3 * size_t(y) * crop.w;
            for (int x = 0; x < crop.w; ++x) {
                dst[x * 3] = src[x * 4 + 2];
                dst[x * 3 + 1] = src[x * 4 + 1];
                dst[x * 3 + 2] = src[x * 4];
            }
        }
        std::ostringstream name;
        name << "frame-" << std::setw(10) << std::setfill('0') << index << ".png";
        save_png(bundle / name.str(), crop);
        results.push_back({{"frame", index}, {"sec", index / p.fps},
                           {"file", run_name + "/" + name.str()},
                           {"rgb_sha256", sha256(std::string_view(
                               reinterpret_cast<const char*>(crop.rgb.data()), crop.rgb.size()))}});
    });
    const json manifest{{"schema", "vf-frames@1"}, {"width", p.w}, {"height", p.h},
                        {"fps", p.fps}, {"total_frames", p.total}, {"scale", p.scale}, {"roi", roi},
                        {"pixel_format", "rgb24"}, {"alpha", "flattened_on_black"},
                        {"workers", p.workers}, {"frames", results}, {"total_sec", now_sec() - start}};
    write_json(scratch.path() / "frames.json", manifest);
    const auto published = out / run_name;
    // Reserve a fresh destination, then publish the completed directory. Old
    // manifests continue to reference immutable files if a later export fails.
    if (!fs::create_directory(published)) throw std::runtime_error("Frame export directory already exists");
    try {
        fs::rename(bundle, published);
        outputs::protect(report, inputs);
        outputs::publish(scratch.path() / "frames.json", report);
    } catch (...) {
        std::error_code ignored;
        fs::remove_all(published, ignored);
        throw;
    }
    std::cout << manifest.dump() << '\n';
    return 0;
}

int render(const Args& args) {
    auto report = render_project(args, args.require("project"), args.require("out"));
    std::cout << report.dump() << '\n';
    return 0;
}
}
