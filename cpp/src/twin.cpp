#include "render_detail.hpp"
#include "vf_outputs.hpp"

#include <iomanip>
#include <numeric>
#include <sstream>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

namespace vf {
namespace {
using scene::Project;

std::string core_fingerprint() {
#ifdef __APPLE__
    std::vector<char> executable(4096);
    uint32_t size = uint32_t(executable.size());
    if (_NSGetExecutablePath(executable.data(), &size) != 0) {
        executable.resize(size);
        if (_NSGetExecutablePath(executable.data(), &size) != 0)
            throw std::runtime_error("Cannot identify renderer");
    }
    return sha256_file(fs::canonical(executable.data()));
#else
    return sha256_file(fs::canonical("/proc/self/exe"));
#endif
}

std::string digest(const json& obj) {
    return sha256(obj.dump());
}

struct Keys {
    Strings shots;
    std::string audio;
};

Keys media_keys(const Args& args, const Project& p, const std::string& encoder) {
    const auto version = core_fingerprint();
    const auto& shots = p.data.at("shots");
    std::map<fs::path, std::string> memo;
    auto content = [&](const fs::path& path) {
        if (path.empty()) return std::string{};
        auto [it, inserted] = memo.try_emplace(path);
        if (inserted) it->second = sha256_file(path);
        return it->second;
    };
    auto asset = [&](const json& ref) {
        const auto& name = ref.is_string() ? ref : ref.at("src");
        return content(scene::file(p.root, name.get<std::string>()));
    };
    json common = p.data;
    for (auto* name : {"shots", "words", "lines", "words_json", "lines_json", "voice_wav", "bgm", "sfx",
                       "source_hashes", "script_sha256"}) common.erase(name);
    if (common.contains("subtitles") && common["subtitles"].is_array()) common.erase("subtitles");
    if (common.contains("subtitle_style")) common.at("subtitle_style").erase("cues");
    if (common.contains("editorial")) {
        // Plate paths and bytes affect only shots whose compositor uses them.
        // Hash the resolved content below, including plates found by fallback.
        auto& editorial = common.at("editorial");
        editorial.erase("bg_video");
        editorial.erase("grain");
        if (editorial.empty()) common.erase("editorial");
    }
    const auto base = digest(json::array({version, common, encoder, p.w, p.h, p.fps, p.cues.empty(),
                                         content(p.primary)}));
    json audio = json::array({version, p.total, p.fps});
    auto track = [&](const json& item) { audio.push_back({item, asset(item)}); };
    for (const auto* key : {"voice_wav", "bgm", "sfx"}) {
        if (!p.data.contains(key) || p.data.at(key).is_null()) continue;
        const auto& source = p.data.at(key);
        audio.push_back(key);
        if (source.is_array()) {
            for (const auto& item : source) track(item);
        } else track(source);
    }

    Keys keys;
    size_t earliest = 0;
    for (const auto& shot : shots) {
        const int first = shot.at("_start"), last = shot.at("_end");
        json row = json::array({base, shot});
        const auto& anchor = shots.at(shot.at("_anchor").get<size_t>());
        // The extension selects still/GIF decoding paths, so it remains a dependency.
        if (scene::uses_backdrop(anchor)) row.push_back({"background", outputs::lower_ext(p.bg_video), content(p.bg_video)});
        if (scene::grain_alpha(anchor) > 0) row.push_back({"grain", outputs::lower_ext(p.grain_video), content(p.grain_video)});
        if (shot.contains("src")) row.push_back(asset(shot));
        if (shot.contains("images")) for (const auto& item : shot.at("images")) row.push_back(asset(item));
        if (shot.at("type") == "head") {
            const auto name = shot.value("font", p.data.value("editorial", json::object()).value("head_font", "sans.ttf"));
            row.push_back(content(resolve_render_font(args, p.root, name)));
        }
        if (shot.at("type") == "preset" || shot.contains("overlay_presets")) {
            row.push_back(p.presets->validate(json::array({shot})));
            if (fs::is_directory(p.fonts)) {
                json fonts = json::object();
                for (const auto& entry : fs::directory_iterator(p.fonts)) {
                    const auto ext = outputs::lower_ext(entry.path());
                    if (ext == ".ttf" || ext == ".otf" || ext == ".ttc")
                        fonts[entry.path().filename().string()] = content(entry.path());
                }
                row.push_back(fonts);
            }
            auto media = [&](const json& item) {
                if (!item.contains("props")) return;
                for (const auto& [key, value] : item.at("props").items())
                    if (value.is_string() && !value.get_ref<const std::string&>().empty() &&
                        (key == "src" || key.ends_with("_src"))) row.push_back(asset(value));
            };
            media(shot);
            if (shot.contains("overlay_presets")) for (const auto& item : shot.at("overlay_presets")) media(item);
        }
        if (shot.at("_anchor").get<size_t>() < keys.shots.size())
            row.push_back(keys.shots.at(shot.at("_anchor").get<size_t>()));
        while (earliest < p.cues.size() && p.cues[earliest].end <= first / p.fps) ++earliest;
        for (size_t j = earliest; j < p.cues.size() && p.cues[j].start < last / p.fps; ++j) {
            const auto& cue = p.cues[j];
            if (cue.end > first / p.fps) row.push_back({cue.start, cue.end, cue.text});
        }
        keys.shots.push_back(digest(row));
        if ((shot.at("type") == "video" || shot.at("type") == "full") && !shot.value("mute", true))
            track(shot);
        const auto tag = shot.value("tag", shot.value("beat", ""));
        if (shot.value("duck", false) || shot.contains("duck_db") || tag == "pause" || tag == "twist")
            audio.push_back({shot.at("start"), shot.at("end"), shot.value("duck_db", json(nullptr))});
    }
    keys.audio = digest(audio);
    return keys;
}

fs::path sidecar(const fs::path& path) {
    return fs::path(path.string() + ".sha256");
}

bool valid_cache(const fs::path& path) {
    const auto checksum = sidecar(path);
    outputs::protect(path);
    outputs::protect(checksum);
    if (!fs::is_regular_file(path) || !fs::is_regular_file(checksum) ||
        !fs::file_size(path) || fs::file_size(checksum) != 64) return false;
    std::string expected(64, '\0');
    std::ifstream file(checksum, std::ios::binary);
    return file.read(expected.data(), 64) && expected == sha256_file(path);
}

void publish_cache(const fs::path& temporary, const fs::path& path, const std::vector<fs::path>& inputs) {
    outputs::protect(path, inputs);
    outputs::protect(sidecar(path), inputs);
    const auto sha = sha256_file(temporary);
    outputs::publish(temporary, path);
    atomic_bytes(sidecar(path), sha.data(), sha.size());
}

json keyframe_sheet(const Args& args, const Project& p, const fs::path& project, double scale, const fs::path& dest) {
    const double start = now_sec();
    const int count = int(p.starts.size());
    const int cols = int(std::ceil(std::sqrt(double(count))));
    const int rows = (count + cols - 1) / cols;
    if (int64_t(cols) * p.w > 65500 || int64_t(rows) * p.h > 65500 ||
        int64_t(cols) * p.w * rows * p.h > 256000000)
        throw std::runtime_error("Keyframe sheet too large; reduce --scale or split the project");
    Image board(cols * p.w, rows * p.h);
    std::vector<int> frames;
    for (const auto& shot : p.data.at("shots")) {
        const int a = shot.at("_start"), b = shot.at("_end");
        const auto offset = shot.value("keyframe", json((b - a) / 2));
        if (!offset.is_number_integer() || offset < 0 || offset >= b - a)
            throw std::runtime_error("Invalid relative keyframe for shot " + std::to_string(frames.size() + 1));
        frames.push_back(a + offset.get<int>());
    }
    int index = 0;
    render_selected(args, project, scale, frames, [&](int f, const uint8_t* pixels, int w, int h) {
        if (f != frames.at(index) || w != p.w || h != p.h) throw std::runtime_error("Keyframe layout mismatch");
        const int left = index % cols * w, top = index / cols * h;
        for (int y = 0; y < h; ++y) {
            auto* out = board.rgb.data() + 3 * (size_t(top + y) * board.w + left);
            const auto* src = pixels + 4 * size_t(y) * w;
            for (int x = 0; x < w; ++x) {
                out[3 * x] = src[4 * x + 2];
                out[3 * x + 1] = src[4 * x + 1];
                out[3 * x + 2] = src[4 * x];
            }
        }
        ++index;
    });
    if (index != count) throw std::runtime_error("Missing keyframe");
    save_jpg(dest, board);
    return {{"keyframes", frames}, {"columns", cols}, {"rows", rows}, {"sheet_width", board.w},
            {"sheet_height", board.h}, {"keyframes_sec", now_sec() - start}, {"output_bytes", fs::file_size(dest)}};
}

void render_misses(const Args& args, const Project& p, const fs::path& project, double scale, const std::string& encoder,
                   const std::vector<size_t>& misses, const std::vector<fs::path>& parts,
                   const std::vector<fs::path>& inputs, const fs::path& temp) {
    if (misses.empty()) return;
    std::vector<int> frames;
    const auto& shots = p.data.at("shots");
    for (auto id : misses) {
        const int a = shots[id].at("_start"), b = shots[id].at("_end");
        const auto base = frames.size();
        frames.resize(base + b - a);
        std::iota(frames.begin() + base, frames.end(), a);
    }
    size_t current = 0, next_frame = 0;
    std::unique_ptr<Pipe> pipe;
    render_selected(args, project, scale, frames, [&](int f, const uint8_t* pixels, int w, int h) {
        const auto id = misses.at(current);
        const auto movie = temp / parts.at(id).filename();
        if (w != p.w || h != p.h || f != frames.at(next_frame++)) throw std::runtime_error("Unexpected frame in twin");
        if (!pipe) {
            auto cmd = encode_command(movie, encoder, w, h, p.fps);
            cmd.insert(cmd.end() - 1, {"-threads:v", "2"});
            pipe = std::make_unique<Pipe>(cmd, "w");
        }
        pipe->write(pixels, size_t(w) * h * 4);
        if (f + 1 == shots[id].at("_end").get<int>()) {
            if (pipe->close() != 0) throw std::runtime_error("Twin shot encoding failed");
            pipe.reset();
            publish_cache(movie, parts.at(id), inputs);
            ++current;
        }
    });
    if (pipe || current != misses.size() || next_frame != frames.size())
        throw std::runtime_error("Twin renderer returned too few frames");
}

void concat(const Project& p, const fs::path& project, const std::vector<fs::path>& parts, const fs::path& audio,
            bool audio_hit, const fs::path& scratch, const fs::path& output, const std::vector<fs::path>& inputs) {
    const auto manifest = scratch / "shots.ffconcat";
    std::ostringstream list;
    list << "ffconcat version 1.0\n" << std::fixed << std::setprecision(6);
    for (size_t i = 0; i < parts.size(); ++i) {
        const auto copy = scratch / (std::to_string(i) + ".mp4");
        std::error_code ec;
        fs::create_hard_link(parts[i], copy, ec);
        if (ec) fs::copy_file(parts[i], copy);
        const auto& shot = p.data.at("shots").at(i);
        const auto us = [&](const char* field) {
            return std::llround(shot.at(field).get<int>() * 1000000.0 / p.fps);
        };
        list << "file " << copy.filename().string() << "\nduration " << (us("_end") - us("_start")) / 1000000. << '\n';
    }
    const auto text = list.str();
    atomic_bytes(manifest, text.data(), text.size());
    Strings cmd{"ffmpeg", "-nostdin", "-y", "-v", "error", "-protocol_whitelist", "file,pipe",
                "-f", "concat", "-safe", "1", "-i", manifest.string()};
    if (audio_hit) {
        cmd.insert(cmd.end(), {"-protocol_whitelist", "file,pipe", "-i", audio.string(), "-map", "0:v:0", "-map", "1:a:0",
                               "-c", "copy", "-movflags", "+faststart", output.string()});
        if (run(cmd)) throw std::runtime_error("Twin cached audio mux failed");
        return;
    }
    const auto silent = scratch / "silent.mp4";
    cmd.insert(cmd.end(), {"-map", "0:v:0", "-c:v", "copy", silent.string()});
    if (run(cmd)) throw std::runtime_error("Twin concatenation failed");
    mux_video(project, silent, output);
    const auto soundtrack = scratch / "audio.m4a";
    if (run({"ffmpeg", "-nostdin", "-y", "-v", "error", "-i", output.string(), "-map", "0:a:0", "-c:a", "copy", soundtrack.string()}))
        throw std::runtime_error("Twin audio cache write failed");
    publish_cache(soundtrack, audio, inputs);
}

json render_twin(const Args& args, const Project& p, const fs::path& project, double scale,
                 const fs::path& out, const std::vector<fs::path>& inputs) {
    const auto final = out / "final.mp4";
    outputs::protect(final, inputs);
    const auto cache = outputs::directory(args.get("cache-dir", (out / "shot_cache").string()));
    outputs::Scratch scratch(cache);
    outputs::Scratch staging(out);
    const auto temp = scratch.path();
    const auto requested = args.get("encoder", "auto");
    const auto encoder = select_encoder(requested, p.w, p.h, p.fps);
    const auto t0 = now_sec();
    const auto keys = media_keys(args, p, encoder);
    std::vector<fs::path> parts;
    std::vector<size_t> misses;
    std::vector<int> rendered;
    for (size_t i = 0; i < keys.shots.size(); ++i) {
        const auto part = cache / (keys.shots[i] + ".mp4");
        parts.push_back(part);
        if (!valid_cache(part)) {
            misses.push_back(i);
            rendered.push_back(int(i + 1));
        }
    }
    const auto audio = cache / (keys.audio + ".m4a");
    const bool audio_hit = valid_cache(audio);
    const double t1 = now_sec();
    render_misses(args, p, project, scale, encoder, misses, parts, inputs, temp);
    const double t2 = now_sec();
    const auto movie = staging.path() / "result.mp4";
    concat(p, project, parts, audio, audio_hit, temp, movie, inputs);
    const double t3 = now_sec();
    const int packets = verify_video(movie, p.total, p.fps);
    const auto info = probe(movie);
    if (!info.audio || info.width != p.w || info.height != p.h ||
        std::abs(info.audio_duration - p.total / p.fps) > std::max(.05, 1.1 / p.fps))
        throw std::runtime_error("Twin video or audio verification failed");
    outputs::publish(movie, final);
    return {{"encoder", encoder}, {"workers", p.workers}, {"cache_hits", parts.size() - misses.size()},
            {"cache_misses", misses.size()}, {"cache_hit", misses.empty() && audio_hit}, {"audio_cache_hit", audio_hit},
            {"shot_keys", keys.shots}, {"re_rendered_shots", rendered}, {"cache_check_sec", t1 - t0},
            {"render_sec", misses.empty() ? 0. : t2 - t1}, {"concat_sec", t3 - t2},
            {"verified_video_packets", packets}, {"output_bytes", fs::file_size(final)}};
}
}

int twin(const Args& args) {
    const double start = now_sec();
    const auto project = asset_path({}, args.pos.at(0));
    const bool stills = args.has("keyframes");
    const double scale = args.number("scale", .333);
    if (!(scale > 0 && scale <= 1)) throw std::runtime_error("Expected 0 < --scale <= 1");
    Project p;
    auto inputs = inspect_project(args, p, project, scale);
    const auto out = outputs::directory(args.require("out"));
    const auto report = out / (stills && fs::is_regular_file(out / "final.mp4") ? "keyframes_telemetry.json" : "telemetry.json");
    outputs::protect(report, inputs);
    json stats{{"shot_count", p.starts.size()}, {"total_frames", p.total}, {"fps", p.fps},
               {"duration_sec", p.total / p.fps}, {"width", p.w}, {"height", p.h}};
    if (stills) {
        const auto dest = fs::absolute(args.require("keyframes"));
        outputs::check_jpeg(dest);
        outputs::protect(dest, inputs);
        stats.update(keyframe_sheet(args, p, project, scale, dest));
    } else {
        stats.update(render_twin(args, p, project, scale, out, inputs));
    }
    stats["total_sec"] = now_sec() - start;
    write_json(report, stats);
    std::cout << stats.dump() << '\n';
    return 0;
}

}
