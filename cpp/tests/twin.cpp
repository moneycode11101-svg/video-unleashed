#include "vf.hpp"
#include "vf_outputs.hpp"
#include <csignal>

namespace {
using namespace vf;

void check(bool ok, const std::string& message) {
    if (!ok) throw std::runtime_error(message);
}

std::string register_part(const std::string& exe, const fs::path& base, const fs::path& registry,
                          const std::string& name, const std::string& color) {
    const auto source = base / (name + ".cpp");
    const std::string code = "#include \"vf_plugin.hpp\"\n"
        "extern \"C\" void vf_render_frame(BLContext* ctx, const VfFrameCtx*, const char*) {\n"
        "    ctx->fill_all(BLRgba32(" + color + "));\n}\n";
    atomic_bytes(source, code.data(), code.size());
    const auto meta = base / "meta.json";
    write_json(meta, {{"width", 64}, {"height", 48}, {"fps", 12}, {"total_frames", 12}});
    const auto digest = sha256(code);
    const auto result = json::parse(capture({exe, "register-preset", "--name", name, "--part", source,
        "--meta", meta, "--trust-sha256", digest, "--presets-dir", registry}));
    check(result.at("sha256") == digest && result.at("deterministic") == true, "Preset registration failed");
    return name + "=" + digest;
}

void cache_locality(const std::string& exe, const fs::path& base) {
    const auto project = base / "project.json", registry = base / "presets", out = base / "out";
    auto first = register_part(exe, base, registry, "first", "0xff112233u");
    const auto second = register_part(exe, base, registry, "second", "0xff334455u");
    write_json(project, json::parse(R"({
      "width":128,"height":96,"fps":12,
      "shots":[
        {"type":"preset","preset_name":"first","bg":"black","start":0,"end":0.25},
        {"type":"blank","hold":true,"start":0.25,"end":0.5},
        {"type":"preset","preset_name":"second","bg":"black","start":0.5,"end":0.75},
        {"type":"bg","bg":"#556677","start":0.75,"end":1}
      ]
    })"));
    auto command = [&] {
        return Strings{exe, "twin", project, "--out", out, "--scale", "1", "--encoder", "libx264",
            "--workers", "2", "--presets-dir", registry, "--trust-preset", first, "--trust-preset", second};
    };
    const auto cold = json::parse(capture(command()));
    check(cold.at("cache_misses") == 4 && cold.at("cache_hits") == 0 &&
          cold.at("verified_video_packets") == 12, "Unexpected initial preview cache");
    const auto warm = json::parse(capture(command()));
    check(warm.at("cache_hits") == 4 && warm.at("cache_misses") == 0 &&
          warm.at("audio_cache_hit") == true, "Preview did not reuse unchanged shots and audio");

    register_part(exe, base, registry, "unused", "0xff778899u");
    const auto unrelated = json::parse(capture(command()));
    check(unrelated.at("shot_keys") == warm.at("shot_keys") && unrelated.at("cache_hits") == 4 &&
          unrelated.at("cache_misses") == 0 && unrelated.at("audio_cache_hit") == true,
          "Registering an unrelated preset invalidated unchanged shots");

    const auto old_pin = first;
    first = register_part(exe, base, registry, "first", "0xffaa3355u");
    const auto edited = json::parse(capture(command()));
    check(edited.at("cache_hits") == 2 && edited.at("cache_misses") == 2 &&
          edited.at("re_rendered_shots") == json::array({1, 2}) && edited.at("audio_cache_hit") == true,
          "Editing a used preset did not invalidate exactly its shot and dependent hold");
    for (size_t i = 0; i < 4; ++i)
        check((edited.at("shot_keys").at(i) != warm.at("shot_keys").at(i)) == (i < 2),
              "Preset cache dependency changed the wrong shot key");

    const auto final_hash = sha256_file(out / "final.mp4");
    first = old_pin;
    check(run(command()) == 1 && sha256_file(out / "final.mp4") == final_hash,
          "Cache locality bypassed source trust or changed output on failure");
}

void scaled_keyframes(const std::string& exe, const fs::path& base) {
    const auto project = base / "project.json";
    write_json(project, json::parse(R"({
      "width":3840,"height":2160,"fps":24,
      "shots":[
        {"type":"bg","bg":"#ff0000","start":0,"end":0.25},
        {"type":"bg","bg":"#00ff00","start":0.25,"end":0.5},
        {"type":"bg","bg":"#0000ff","start":0.5,"end":0.75},
        {"type":"bg","bg":"#404040","start":0.75,"end":1}
      ]
    })"));
    const std::array<std::array<int, 3>, 4> colors{{{255, 0, 0}, {0, 255, 0}, {0, 0, 255}, {64, 64, 64}}};
    auto sheet = [&](const std::string& name, const Strings& options, int w, int h) {
        const auto out = base / name, image = out / "sheet.jpg";
        Strings cmd{exe, "twin", project, "--out", out, "--keyframes", image, "--workers", "2"};
        cmd.insert(cmd.end(), options.begin(), options.end());
        const auto report = json::parse(capture(cmd));
        check(report.at("width") == w && report.at("height") == h && report.at("columns") == 2 &&
              report.at("rows") == 2 && report.at("sheet_width") == 2 * w && report.at("sheet_height") == 2 * h &&
              report.at("keyframes") == json::array({3, 9, 15, 21}), "Keyframe scale or frame selection changed");
        const auto decoded = load_rgb(image);
        check(decoded.w == 2 * w && decoded.h == 2 * h, "Keyframe JPEG ignored --scale");
        for (size_t i = 0; i < colors.size(); ++i) {
            const int x = int(i % 2) * w + w / 2, y = int(i / 2) * h + h / 2;
            for (size_t channel = 0; channel < 3; ++channel)
                check(std::abs(int(decoded.rgb[3 * (size_t(y) * decoded.w + x) + channel]) - colors[i][channel]) <= 3,
                      "Scaled keyframe sheet has the wrong shot order or pixels");
        }
        check(!fs::exists(out / "final.mp4"), "Sheet-only command unexpectedly rendered a movie");
    };
    sheet("quarter", {"--scale", ".25"}, 960, 540);
    // The default produces an even 1278x720 canvas, not exactly one third of both dimensions.
    sheet("default", {}, 1278, 720);
}
}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    try {
        check(argc == 2, "Pass the native CLI path");
        const auto exe = fs::absolute(argv[1]).string();
        outputs::Scratch scratch(fs::temp_directory_path());
        cache_locality(exe, scratch.path() / "cache");
        scaled_keyframes(exe, scratch.path() / "keyframes");
        std::cout << "Twin regressions passed: preset cache locality, hold dependencies, trust, scaled 4K keyframes\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Twin regression: " << error.what() << '\n';
        return 1;
    }
}
