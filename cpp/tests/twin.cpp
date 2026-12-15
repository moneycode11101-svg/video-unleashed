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

void plate_cache_locality(const std::string& exe, const fs::path& base) {
    fs::create_directories(base);
    const auto project = base / "project.json", out = base / "out";
    auto plate = [&](const std::string& name, const std::string& color) {
        check(run({"ffmpeg", "-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i",
                   "color=c=" + color + ":s=64x48:r=12:d=1", "-c:v", "libx264", "-threads", "1",
                   "-pix_fmt", "yuv420p", (base / name).string()}) == 0, "Cannot create plate fixture");
    };
    plate("background.mp4", "0x183060");
    plate("grain.mp4", "0x204020");
    Image image(64, 48);
    std::fill(image.rgb.begin(), image.rgb.end(), uint8_t(48));
    save_png(base / "image.png", image);
    auto spec = json::parse(R"({
      "width":128,"height":96,"fps":12,
      "editorial":{"bg_video":"background.mp4","grain":"grain.mp4"},
      "shots":[
        {"type":"bg","bg":"#112233","start":0,"end":0.5},
        {"type":"bg","vignette":false,"start":0.5,"end":1},
        {"type":"blank","hold":true,"bg":"black","start":1,"end":1.5},
        {"type":"image","src":"image.png","bg_mode":"plain","grain_alpha":0.5,"start":1.5,"end":2},
        {"type":"blank","hold":true,"grain_alpha":0,"start":2,"end":2.5},
        {"type":"bg","bg_mode":"plain","start":2.5,"end":3}
      ]
    })");
    write_json(project, spec);
    auto command = [&] {
        return Strings{exe, "twin", project, "--out", out, "--scale", "1", "--encoder", "libx264", "--workers", "2"};
    };
    auto preview = [&] { return json::parse(capture(command())); };
    auto samples = [&](const std::string& label) {
        auto report = json::parse(capture({exe, "frames", "--project", project, "--out", base / label,
                                          "--frames", "2,8,14,20,26,32", "--workers", "2"}));
        Strings hashes;
        for (const auto& frame : report.at("frames")) hashes.push_back(frame.at("rgb_sha256"));
        return hashes;
    };
    auto changed = [&](const json& before, const json& after, const Strings& old_pixels,
                       const Strings& new_pixels, const std::vector<int>& expected) {
        check(after.at("re_rendered_shots") == json(expected) && after.at("audio_cache_hit") == true,
              "Plate edit invalidated the wrong shots or audio");
        for (size_t i = 0; i < 6; ++i) {
            const bool affected = std::find(expected.begin(), expected.end(), int(i + 1)) != expected.end();
            check((after.at("shot_keys").at(i) != before.at("shot_keys").at(i)) == affected &&
                  (old_pixels.at(i) != new_pixels.at(i)) == affected,
                  "Plate dependencies differ from independently rendered pixels");
        }
    };
    auto decoded = [&] {
        return capture({"ffmpeg", "-nostdin", "-v", "error", "-i", out / "final.mp4", "-map", "0:v:0",
                        "-an", "-f", "hash", "-hash", "sha256", "-"});
    };
    auto fresh_matches = [&](const std::string& label) {
        const auto cached_pixels = decoded();
        auto cmd = command();
        cmd.insert(cmd.end(), {"--cache-dir", (base / label).string()});
        const auto cold = json::parse(capture(cmd));
        check(cold.at("cache_misses") == 6 && decoded() == cached_pixels,
              "Reused preview differs from an independently rebuilt cache");
    };

    check(preview().at("cache_misses") == 6, "Expected six cold shots");
    const auto warm = preview();
    check(warm.at("cache_hits") == 6 && warm.at("audio_cache_hit") == true, "Plate fixture did not warm up");
    const auto original_pixels = samples("original");
    plate("background.mp4", "0x803020");
    const auto background = preview();
    const auto background_pixels = samples("background-edit");
    changed(warm, background, original_pixels, background_pixels, {2, 3});
    fresh_matches("fresh-background");
    plate("grain.mp4", "0x2040a0");
    const auto grain = preview();
    const auto grain_pixels = samples("grain-edit");
    changed(background, grain, background_pixels, grain_pixels, {4, 5});
    fresh_matches("fresh-grain");

    // Moving identical bytes from explicit paths to auto-discovered plates
    // keeps the pixels and content keys, including each dependent hold.
    fs::create_directories(base / "assets");
    fs::copy_file(base / "background.mp4", base / "assets/bg-black.mp4");
    fs::copy_file(base / "grain.mp4", base / "assets/paint-grain.mp4");
    spec.erase("editorial");
    write_json(project, spec);
    const auto fallback = preview();
    check(fallback.at("shot_keys") == grain.at("shot_keys") && fallback.at("cache_hits") == 6 &&
          samples("fallback") == grain_pixels, "Resolved plate fallbacks changed content keys or pixels");

    spec["shots"][1]["bg"] = "#556677";
    spec["shots"][3]["grain_alpha"] = 0;
    write_json(project, spec);
    const auto disabled = preview();
    const auto disabled_pixels = samples("disabled");
    plate("assets/bg-black.mp4", "0x705090");
    plate("assets/paint-grain.mp4", "0x90b040");
    const auto unused = preview();
    check(unused.at("shot_keys") == disabled.at("shot_keys") && unused.at("cache_hits") == 6 &&
          unused.at("audio_cache_hit") == true && samples("unused-edit") == disabled_pixels,
          "Changing disabled plates invalidated or changed unrelated shots");

    // Local cache dependencies must not weaken input validation or provenance.
    const auto final_hash = sha256_file(out / "final.mp4");
    spec["editorial"] = {{"bg_video", "missing.mp4"}};
    write_json(project, spec);
    check(run(command()) == 1 && sha256_file(out / "final.mp4") == final_hash,
          "Missing disabled plate bypassed validation or changed the last preview");
    spec.erase("editorial");
    spec["source_hashes"] = {{"assets/paint-grain.mp4", std::string(64, '0')}};
    write_json(project, spec);
    check(run(command()) == 1 && sha256_file(out / "final.mp4") == final_hash,
          "Local plate cache bypassed explicit source provenance");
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
        plate_cache_locality(exe, scratch.path() / "plates");
        scaled_keyframes(exe, scratch.path() / "keyframes");
        std::cout << "Twin regressions passed: preset/plate cache locality, hold dependencies, trust, scaled 4K keyframes\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Twin regression: " << error.what() << '\n';
        return 1;
    }
}
