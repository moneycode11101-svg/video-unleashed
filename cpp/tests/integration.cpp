#include "vf.hpp"
#include <algorithm>
#include <cerrno>
#include <csignal>
#include <cstdlib>
#include <fcntl.h>
#include <spawn.h>
#include <stb_image.h>
#include <stb_image_write.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#endif

extern char** environ;

namespace {
using namespace vf;

void check(bool ok, const std::string& label) {
    if (!ok) throw std::runtime_error(label);
}

void expect(const Strings& cmd, int code = 0) {
    int status = run(cmd);
    if (status != code) {
        std::string message = "Expected exit " + std::to_string(code) + ", got " + std::to_string(status) + ":";
        for (const auto& arg : cmd) message += " " + arg;
        throw std::runtime_error(message);
    }
}

void jpeg(const fs::path& path) {
    auto image = load_rgb(path);
    check(image.w > 0 && image.h > 0, "Missing JPEG: " + path.filename().string());
}

void rgba(const fs::path& path, int width, int height,
          const std::function<void(const uint8_t*)>& test) {
    int w, h, c;
    std::unique_ptr<stbi_uc, decltype(&stbi_image_free)> data(stbi_load(path.c_str(), &w, &h, &c, 4),
                                                            stbi_image_free);
    check(data && w == width && h == height && c == 4, "Wrong RGBA dimensions: " + path.filename().string());
    test(data.get());
}

void cutout_cases(const std::string& exe, const fs::path& dir) {
    auto background = dir / "green screen.png", source = dir / "foreground.png";
    auto result = dir / "result.png";
    std::array<uint8_t, 40 * 30 * 4> pixels{};
    for (int i = 0; i < 40 * 30; ++i) pixels[i * 4 + 1] = pixels[i * 4 + 3] = 255;
    auto save = [&](const fs::path& path) {
        check(stbi_write_png(path.c_str(), 40, 30, 4, pixels.data(), 160) != 0, "PNG fixture creation");
    };
    save(background);
    for (int y = 8; y < 26; ++y) {
        for (int x = 6; x < 20; ++x) {
            auto* p = &pixels[4 * (40 * y + x)];
            p[0] = 255;
            p[1] = 0;
        }
    }
    save(source);
    expect({exe, "cutout", "diff", source, background, "--out", result});
    rgba(result, 40, 30, [&](const auto* p) {
        for (int y = 0; y < 30; ++y)
            for (int x = 0; x < 40; ++x)
                check(p[(y * 40 + x) * 4 + 3] == ((x >= 6 && x < 20 && y >= 8 && y < 26) ? 255 : 0),
                      "Diff mask mismatch");
    });
    expect({exe, "cutout", "key", source, "--out", result, "--crop"});
    rgba(result, 14, 18, [&](const auto* p) {
        check(p[0] == 255 && p[1] == 0 && p[2] == 0 && p[3] == 255, "Auto key color");
    });
    expect({exe, "cutout", "diff", source, result, "--out", dir / "bad-size.png"}, 1);
    pixels[(2 * 40 + 2) * 4 + 1] = 213;
    pixels[(3 * 40 + 2) * 4 + 1] = 213;
    pixels[(3 * 40 + 2) * 4 + 3] = 100;
    save(source);
    expect({exe, "cutout", "key", source, "--out", result, "--color", "#00ff00", "--tolerance", "38", "--feather", "8"});
    rgba(result, 40, 30, [&](const auto* p) {
        check(p[(2 * 40 + 2) * 4 + 3] == 128 && p[(3 * 40 + 2) * 4 + 3] == 50, "Feather alpha");
    });
    expect({exe, "cutout", "key", source, "--out", result, "--color", "#00zz00"}, 1);
    expect({exe, "cutout", "diff", source, background, "--out", result, "--threshold", "-1"}, 1);
    expect({exe, "cutout", "diff", background, background, "--out", result, "--crop"});
    rgba(result, 40, 30, [&](const auto* p) {
        check(std::all_of(p, p + pixels.size(), [](auto c) { return c == 0; }), "Empty matte");
    });
    auto manifest = dir / "assets.json";
    write_json(manifest, {{"items", {{{"path", "green screen.png"}, {"label", "screen"}},
                                     {{"path", "foreground.png"}, {"label", "foreground"}}}}});
    expect({exe, "sheet", "--manifest", manifest, "--out", dir / "tiles.jpg", "--cols", "2"});
    jpeg(dir / "tiles.jpg");
}

void analysis_cases(const std::string& exe, const fs::path& dir) {
    const auto movie = dir / "motion.mp4";
    Pipe encoder({"ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-s", "160x96",
                  "-pix_fmt", "rgb24", "-r", "60", "-i", "pipe:0", "-an", "-c:v", "libx264",
                  "-crf", "0", "-pix_fmt", "yuv444p", movie}, "w");
    Image frame(160, 96);
    for (int i = 0; i < 180; ++i) {
        std::fill(frame.rgb.begin(), frame.rgb.end(), i >= 60 && i < 120 ? 255 : 0);
        if (i < 60) {
            const int start = int(std::nearbyint(16 + 106 * (1 - std::pow(1 - (i / 2) / 29., 3))));
            for (int y = 32; y < 56; ++y)
                for (int x = start; x < start + 16; ++x) frame.rgb[(160 * y + x) * 3] = 255;
        } else if (i >= 120) {
            for (int y = 20; y < 60; ++y) {
                auto row = frame.rgb.begin() + y * 160 * 3;
                std::fill(row + 18 * 3, row + (48 + i - 120) * 3, 255);
            }
        }
        encoder.write(frame.rgb.data(), frame.rgb.size());
    }
    check(encoder.close() == 0, "Failed to encode reference");
    auto cuts = dir / "cuts";
    expect({exe, "analyze", "cutsheet", movie, "--every", ".5", "--threshold", "0.28", "--out", cuts});
    jpeg(cuts / "cutsheet.jpg");
    jpeg(cuts / "strip.jpg");
    std::ifstream tsv(cuts / "cuts.tsv");
    std::string header;
    std::getline(tsv, header);
    check(header == "shot\tstart\tend\tduration", "Cuts header");
    for (int i = 0; i < 3; ++i) {
        int index;
        double a, b, duration;
        check((tsv >> index >> a >> b >> duration) && index == i + 1 && a == i && b == i + 1 && duration == 1,
              "Unexpected cut boundary");
    }
    int extra;
    check(!(tsv >> extra), "Unexpected extra cut");
    auto cadence = json::parse(capture({exe, "analyze", "stutter", movie, "--json"}));
    auto& bins = cadence.at("per_second");
    check(cadence["summary"]["source_fps"] == 60 && bins.size() == 3 &&
          bins[1]["effective_fps"] == 1 && bins[2]["effective_fps"] == 60, "Stutter counts");
    auto fit = json::parse(capture({exe, "analyze", "motion", movie, "--from", "0", "--to", "60",
                                    "--mode", "color", "--rgb", "255,0,0", "--roi", "10,10,140,70",
                                    "--fit", "--json"}));
    check(fit["frames"].size() == 60 && std::abs(fit["fit"]["p"].get<double>() - 3) < .3 &&
          fit["fit"]["tau"] > 0 && fit["fit"]["r2"] > .99 && fit["fit"]["overshoot_ratio"] == 0,
          "Cubic motion fit");
    auto edges = json::parse(capture({exe, "analyze", "motion", movie, "--from", "120", "--to", "180",
                                      "--mode", "edge", "--fit", "--json"}));
    check(edges["frames"].front()["height"] == 40 && edges["frames"].back()["width"] == 89 &&
          std::abs(edges["fit"]["p"].get<double>() - 1) < .02, "Linear edge fit");
    auto luma = json::parse(capture({exe, "analyze", "motion", movie, "--from", "60", "--to", "62",
                                     "--mode", "luma", "--json"}));
    check(luma["frames"].front().at("luma").get<double>() > 254, "White luma");
    expect({exe, "analyze", "stutter", movie, "--roi", "0,0,300,400"}, 1);
}

void negative_qa(const std::string& exe, const fs::path& dir) {
    auto flash = dir / "oscillation.mp4";
    expect({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
            "nullsrc=size=160x96:rate=60:duration=1,geq=lum='if(mod(N,2),180,60)':cb=128:cr=128",
            "-f", "lavfi", "-i", "sine=frequency=330:duration=1:sample_rate=48000",
            "-pix_fmt", "yuv420p", "-c:v", "libx264", "-c:a", "aac", flash});
    auto out = dir / "defects";
    expect({exe, "qa", "--video", flash, "--out", out}, 2);
    auto report = read_json(out / "qa_report.json");
    check(report["exit_code"] == 2 && report["max_shimmer_pct"].get<double>() >= 3.5 &&
          std::find(report["defects"].begin(), report["defects"].end(), "shimmer_flicker") != report["defects"].end(),
          "Shimmer escaped QA");
    auto bad = dir / "broken.mp4";
    std::ofstream(bad) << "bad-input";
    expect({exe, "qa", "--video", bad, "--out", out}, 1);
    check(read_json(out / "qa_report.json").at("status") == "ERROR", "Corrupt stream status");
}

const std::array<std::string, 6> starters = {
    "tv_open", "red_label", "picto", "headline_x", "quote_line", "brush_title"
};

std::string pin(const fs::path& base, const std::string& name, const std::string& ext) {
    const auto src = base / name / ("part." + ext);
    auto digest = read_json(base / "index.json").at("presets").at(name).at("sha256").get<std::string>();
    check(sha256_file(src) == digest, "Unreviewed starter: " + name);
    return digest;
}

struct Fixture {
    std::string exe;
    fs::path repo, dir, project, registry;
    std::string binding;

    Fixture(std::string binary, fs::path root, fs::path out) :
            exe(std::move(binary)), repo(std::move(root)), dir(std::move(out)),
            project(dir / "project.json"), registry(dir / "registry") {}

    void setup(bool all) {
        const auto base = repo / "presets" / "cpp";
        if (all) {
            expect({exe, "register-preset", "--name", "headline_x", "--part", base / "headline_x" / "part.cpp",
                    "--trust-sha256", std::string(64, '0'), "--presets-dir", registry}, 1);
            check(!fs::exists(registry / "index.json"), "Hash failure wrote registry");
        }
        for (const auto& name : starters) {
            if (!all && name != "headline_x") continue;
            const auto digest = pin(base, name, "cpp");
            const auto props = dir / (name + ".json");
            write_json(props, read_json(base / name / "meta.json").value("test_props", json::object()));
            expect({exe, "register-preset", "--name", name, "--part", base / name / "part.cpp",
                    "--trust-sha256", digest, "--props", props, "--presets-dir", registry});
            const auto meta = read_json(registry / name / "meta.json");
            check(meta.at("sha256") == digest && meta.at("deterministic") == true &&
                  meta.at("frame_hashes").size() == 3, "Invalid independent probes: " + name);
            jpeg(registry / name / "preview.jpg");
            if (name == "headline_x") binding = name + "=" + digest;
        }
        expect({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
                "sine=frequency=440:duration=3:sample_rate=48000", "-c:a", "pcm_s16le", dir / "voice.wav"});
        auto spec = json::parse(R"({
          "schema": "vf-project@1", "width": 1280, "height": 720, "fps": 30,
          "voice_wav": "voice.wav", "words_json": "words.json", "bg_mode": "editorial",
          "subtitles": [
            {"start":0, "end":0.75, "text":"One frame at a time"},
            {"start":0.75, "end":1.5, "text":"Measure the motion"},
            {"start":1.5, "end":2.25, "text":"Keep the rhythm"},
            {"start":2.25, "end":3, "text":"Verify every frame"}
          ],
          "shots": [{"type":"preset", "preset_name":"headline_x", "start":0, "end":3,
                     "props":{"headline":"MOTION", "x_at":1.4}}]
        })");
        json words = json::array();
        for (const auto& line : spec.at("subtitles"))
            words.push_back({{"word", line.at("text")}, {"start", line.at("start")}, {"end", line.at("end")}});
        write_json(dir / "words.json", words);
        write_json(project, spec);
    }

    Strings render_cmd(const fs::path& out, bool native, const std::string& encoder) const {
        const auto presets = native ? registry : repo / "presets";
        auto trust = native ? binding : "headline_x=" + pin(presets, "headline_x", "py");
        return {native ? exe : (repo / "bin" / "vf").string(), "render", "--project", project, "--out", out,
                "--encoder", encoder, "--workers", "2", "--presets-dir", presets, "--trust-preset", trust};
    }

    void render_test(const fs::path& out, bool auto_encoder) const {
        const auto cmd = render_cmd(out, true, auto_encoder ? "auto" : "libx264");
        if (auto_encoder) {
            auto denied = cmd;
            denied.back() = "headline_x=" + std::string(64, '0');
            expect(denied, 1);
            check(!fs::exists(out / "final.mp4"), "Untrusted render produced output");
        }
        expect(cmd);
        auto info = probe(out / "final.mp4");
        check(info.width == 1280 && info.height == 720 && info.fps == 30 && info.frames == 90 && info.audio &&
              std::abs(info.duration - 3) < .01, "Render stream contract");
        auto data = read_json(out / "telemetry.json");
        for (const auto* key : {"render_sec", "effective_fps", "mux_sec", "total_sec", "output_bytes"})
            check(data.at(key).is_number() && data.at(key).get<double>() > 0, std::string("Missing timing: ") + key);
        check(data.at("verified_video_packets") == 90 && data.at("total_frames") == 90 &&
              data.at("duration_sec") == 3 && data.at("workers") == 2 &&
              (data.at("encoder") == "libx264" || data.at("encoder") == "h264_videotoolbox" ||
               data.at("encoder") == "h264_nvenc"), "Telemetry values");
    }

    void positive_qa(const fs::path& movie) const {
        auto out = dir / "pass";
        expect({exe, "qa", "--video", movie, "--project", project, "--out", out, "--motion-strips", "30"});
        auto metrics = read_json(out / "qa_report.json");
        check(metrics.at("status") == "PASS" && metrics.at("defects") == json::array() &&
              metrics.at("total_frames") == 90 && metrics.at("max_shimmer_pct").get<double>() < 3.5, "QA contract");
        jpeg(out / "cutsheet.jpg");
        const auto positional = dir / "pass-positional";
        const auto fonts = dir / "qa-fonts";
        fs::create_directories(fonts);
        std::vector<fs::path> font_candidates;
        if (const char* env = std::getenv("VU_FONTS_DIR"))
            font_candidates.emplace_back(fs::path(env) / "sans.ttf");
        for (const char* font : {"/System/Library/Fonts/AppleSDGothicNeo.ttc",
                                "/System/Library/Fonts/Supplemental/Arial.ttf",
                                "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                                "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf"})
            font_candidates.emplace_back(font);
        auto candidate = std::find_if(font_candidates.begin(), font_candidates.end(),
                                      [](const auto& font) { return fs::is_regular_file(font); });
        check(candidate != font_candidates.end(), "QA font fixture unavailable");
        fs::copy_file(*candidate, fonts / "sans.ttf");
        expect({exe, "qa", movie, "--project", project, "--out", positional, "--fonts", fonts});
        const auto alternate = read_json(positional / "qa_report.json");
        check(alternate.at("total_frames") == 90 && alternate.at("font") == "sans.ttf",
              "Positional QA/custom font telemetry");
        expect({exe, "analyze", "cutsheet", movie, "--out", dir / "render-cuts"});
        expect({exe, "analyze", "stutter", movie, "--json"});
        expect({exe, "analyze", "motion", movie, "--from", "0", "--to", "90", "--mode", "luma", "--fit", "--json"});
        std::cout << "render, QA, analyze: 90 packets, shimmer=" << metrics.at("max_shimmer_pct") << "%\n";
    }

    void independent_probes() const {
        auto unstable = dir / "unstable.cpp";
        std::string source = R"cpp(#include "vf_plugin.hpp"
extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx*, const char*) {
    static uint32_t serial = 0;
    ctx->fill_all(BLRgba32(0xff112230u + serial++));
}
)cpp";
        atomic_bytes(unstable, source.data(), source.size());
        const auto before = sha256_file(registry / "index.json");
        expect({exe, "register-preset", "--name", "unstable", "--part", unstable,
                "--trust-sha256", sha256(source), "--presets-dir", registry}, 1);
        check(before == sha256_file(registry / "index.json") && !fs::exists(registry / "unstable"),
              "Non-deterministic preset changed registry");
    }

    void row_alignment() const {
        auto spec = json::parse(R"({
          "width":426, "height":240, "fps":23,
          "shots":[{"type":"bg","bg":"#aadc11","start":0,"end":0.26},
                   {"type":"bg","bg":"#0000ff66","start":0.26,"end":1}]
        })");
        const auto source = dir / "row-test" / "aligned.json";
        write_json(source, spec);
        auto frames = [&](int n) {
            auto out = dir / ("aligned-" + std::to_string(n));
            expect({exe, "render", "--project", source, "--out", out, "--workers", std::to_string(n),
                    "--encoder", "libx264"});
            auto video = out / "final.mp4";
            auto stream = probe(video);
            check(stream.width == 426 && stream.height == 240 && stream.frames == 23,
                  "Unexpected packed frame dimensions");
            return capture({"ffmpeg", "-nostdin", "-v", "error", "-i", video, "-map", "0:v:0",
                            "-f", "hash", "-hash", "sha256", "pipe:1"});
        };
        const auto first = frames(1);
        check(first.starts_with("SHA256=") && first == frames(4), "Frame-slot history leaked into output");
    }

    void twin_test() const {
        const auto out = dir / "twin";
        Strings cmd{exe, "twin", project, "--out", out, "--scale", "0.333", "--cache-dir", dir / "cache",
                    "--presets-dir", registry, "--trust-preset", binding, "--workers", "2"};
        expect(cmd);
        auto before = read_json(out / "telemetry.json");
        check(before.at("cache_misses") == 1 && before.at("verified_video_packets") == 90, "Twin cold cache");
        expect(cmd);
        auto after = read_json(out / "telemetry.json");
        check(after.at("cache_hits") == 1 && after.at("cache_misses") == 0 &&
              after.at("verified_video_packets") == 90, "Twin warm cache");
        auto untrusted = cmd;
        untrusted[untrusted.size() - 3] = "headline_x=" + std::string(64, '0');
        const auto cached = sha256_file(out / "final.mp4");
        expect(untrusted, 1);
        check(cached == sha256_file(out / "final.mp4"), "Warm cache trusted a wrong pin");
        cmd.insert(cmd.end(), {"--keyframes", out / "keys.jpg"});
        expect(cmd);
        jpeg(out / "keys.jpg");
    }
};

uint64_t resident_bytes(pid_t pid) {
#ifdef __APPLE__
    proc_taskinfo info{};
    if (proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &info, sizeof(info)) != sizeof(info)) return 0;
    uint64_t total = info.pti_resident_size;
    std::array<pid_t, 64> children{};
    const int n = proc_listpids(PROC_PPID_ONLY, pid, children.data(), sizeof(children));
    for (int i = 0; i < n / int(sizeof(pid_t)); ++i)
        if (children[i] > 0 && children[i] != pid) total += resident_bytes(children[i]);
    return total;
#else
    const fs::path base = fs::path("/proc") / std::to_string(pid);
    uint64_t pages, rss;
    if (!(std::ifstream(base / "statm") >> pages >> rss)) return 0;
    uint64_t total = rss * sysconf(_SC_PAGESIZE);
    std::error_code ec;
    for (fs::directory_iterator it(base / "task", ec), end; it != end && !ec; it.increment(ec)) {
        std::ifstream children(it->path() / "children");
        pid_t child;
        while (children >> child) total += resident_bytes(child);
    }
    return total;
#endif
}

json measure(Strings cmd, const fs::path& log) {
    std::vector<char*> args;
    for (auto& arg : cmd) args.push_back(arg.data());
    args.push_back(nullptr);
    posix_spawn_file_actions_t io;
    check(!posix_spawn_file_actions_init(&io), "Spawn creation");
    const int redirection = posix_spawn_file_actions_addopen(&io, STDOUT_FILENO, log.c_str(),
                                                             O_WRONLY | O_CREAT | O_TRUNC, 0600);
    pid_t pid = -1;
    const double start = now_sec();
    const auto rc = redirection ? redirection : posix_spawnp(&pid, args[0], &io, nullptr, args.data(), environ);
    posix_spawn_file_actions_destroy(&io);
    check(rc == 0, "Cannot run " + cmd.front());
    uint64_t peak = 0;
    std::jthread sampler([&](std::stop_token stop) {
        while (!stop.stop_requested()) {
            peak = std::max(peak, resident_bytes(pid));
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }
    });
    int status = 0;
    rusage usage{};
    pid_t done;
    do done = wait4(pid, &status, 0, &usage); while (done < 0 && errno == EINTR);
    const double elapsed = now_sec() - start;
    sampler.request_stop();
    sampler.join();
    check(done == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0,
          "Benchmark did not exit 0: " + log.filename().string());
#ifdef __APPLE__
    constexpr double unit = 1048576.;
#else
    constexpr double unit = 1024.;
#endif
    return {{"wall_sec", elapsed}, {"wait4_rss_mib", usage.ru_maxrss / unit},
            {"sampled_tree_rss_mib", peak ? json(peak / 1048576.) : json(nullptr)}};
}

void benchmark(const Fixture& fixture, int runs) {
    auto reference = fixture.dir / "reference";
    fixture.render_test(reference, false);
    auto video = reference / "final.mp4";
    json output{{"runs", runs}, {"project_sha256", sha256_file(fixture.project)}, {"video_sha256", sha256_file(video)},
                {"sample_period_ms", 5}, {"trials", json::array()}};
    for (int i = 0; i < runs; ++i) {
        for (int order = 0; order < 2; ++order) {
            const bool native = (i + order) % 2 != 0;
            const std::string engine = native ? "cpp" : "python";
            auto base = fixture.dir / (engine + "-" + std::to_string(i + 1));
            fs::create_directory(base);
            const std::string exe = native ? fixture.exe : (fixture.repo / "bin" / "vf").string();
            auto record = [&](const std::string& name, Strings cmd) {
                auto trial = measure(std::move(cmd), base / (name + ".log"));
                trial["engine"] = engine;
                trial["command"] = name;
                trial["trial"] = i + 1;
                if (name == "render") {
                    auto timing = read_json(base / "render" / "telemetry.json");
                    check(timing.at("verified_video_packets") == 90 && timing.at("encoder") == "libx264" &&
                          timing.at("workers") == 2, "Mismatched render parameters");
                    for (const auto* key : {"render_sec", "effective_fps", "mux_sec", "total_sec", "output_bytes"})
                        trial[key] = timing.at(key);
                } else if (name == "qa") {
                    auto report = read_json(base / "qa" / "qa_report.json");
                    check(report.at("status") == "PASS" && report.at("total_frames") == 90, "Benchmark QA");
                    trial["max_shimmer_pct"] = report.at("max_shimmer_pct");
                }
                output.at("trials").push_back(trial);
                std::cout << trial.dump() << std::endl;
            };
            record("render", fixture.render_cmd(base / "render", native, "libx264"));
            record("qa", {exe, "qa", "--video", video, "--out", base / "qa", "--project", fixture.project});
            record("cutsheet", {exe, "analyze", "cutsheet", video, "--out", base / "cuts", "--every", "0.5"});
            record("stutter", {exe, "analyze", "stutter", video, "--json"});
            record("motion", {exe, "analyze", "motion", video, "--mode", "luma", "--from", "0",
                              "--to", "90", "--fit", "--json"});
            check(read_json(base / "motion.log").at("frames").size() == 90 &&
                  read_json(base / "stutter.log").at("per_second").size() == 3,
                  "Mismatched analysis sample count");
            write_json(fixture.dir / "trials.json", output);
        }
    }
}

}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    try {
        const auto build = fs::canonical(argv[0]).parent_path().parent_path();
        fs::path repo = fs::current_path();
        int runs = 0;
        bool keep = false;
        for (int i = 1; i < argc; ++i) {
            std::string arg = argv[i];
            if (arg == "--keep") keep = true;
            else if (arg == "--repo" && i + 1 < argc) repo = fs::canonical(argv[++i]);
            else if (arg == "--benchmark" && i + 1 < argc) {
                runs = std::stoi(argv[++i]);
                check(runs >= 1 && runs <= 100, "Specify 1..100 benchmark trials");
            } else throw std::runtime_error("Expected [--repo DIR] [--benchmark N] [--keep]");
        }
        auto name = (build / "tests" / "fixture-XXXXXX").string();
        check(mkdtemp(name.data()) != nullptr, "Cannot create fixture");
        std::cout << "fixture=" << name << std::endl;
        Fixture fixture((build / "vf-core").string(), repo, name);
        if (!runs) {
            cutout_cases(fixture.exe, fixture.dir);
            analysis_cases(fixture.exe, fixture.dir);
            negative_qa(fixture.exe, fixture.dir);
            std::cout << "cutout, sheet, cuts, motion fit, stutter, QA defect/error: PASS" << std::endl;
        }
        fixture.setup(!runs);
        if (runs) {
            benchmark(fixture, runs);
        } else {
            const auto out = fixture.dir / "render";
            fixture.render_test(out, true);
            fixture.positive_qa(out / "final.mp4");
            fixture.twin_test();
            fixture.independent_probes();
            fixture.row_alignment();
            std::cout << "six registrations, trust rejection, render, QA, analysis, twin cache: PASS\n";
        }
        if (!keep) fs::remove_all(fixture.dir);
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "Integration failure: " << e.what() << '\n';
        return 1;
    }
}
