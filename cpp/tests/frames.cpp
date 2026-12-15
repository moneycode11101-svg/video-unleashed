#include "vf.hpp"
#include "vf_outputs.hpp"
#include <csignal>
#include <cstring>
#include <iomanip>
#include <sstream>

namespace {
using namespace vf;

void check(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

Strings command(const std::string& exe, const fs::path& project, const fs::path& out,
                const std::string& frames, const Strings& extra = {}) {
    Strings cmd{exe, "frames", "--project", project, "--frames", frames, "--out", out};
    cmd.insert(cmd.end(), extra.begin(), extra.end());
    return cmd;
}

struct Export {
    json report;
    std::vector<Image> images;
    std::vector<fs::path> paths;
};

Export extract(const std::string& exe, const fs::path& project, const fs::path& out,
               const std::string& frames, const Strings& extra = {}) {
    Export result;
    result.report = json::parse(capture(command(exe, project, out, frames, extra)));
    const auto& report = result.report;
    check(report == read_json(out / "frames.json"), "stdout differs from committed frames.json");
    check(report.at("schema") == "vf-frames@1" && report.at("pixel_format") == "rgb24" &&
          report.at("alpha") == "flattened_on_black", "Frame manifest pixel contract");
    check(report.at("total_sec").is_number() && report.at("total_sec").get<double>() >= 0,
          "Missing extraction timing");
    const auto roi = report.at("roi").get<std::array<int, 4>>();
    const double fps = report.at("fps");
    int previous = -1;
    fs::path batch;
    for (const auto& entry : report.at("frames")) {
        const int frame = entry.at("frame");
        check(frame > previous && frame < report.at("total_frames").get<int>(),
              "Frame manifest is not sorted or contains an invalid index");
        check(std::abs(entry.at("sec").get<double>() - frame / fps) < 1e-12,
              "Frame timestamp is not frame / fps");
        previous = frame;
        const fs::path relative = entry.at("file").get<std::string>();
        std::ostringstream filename;
        filename << "frame-" << std::setfill('0') << std::setw(10) << frame << ".png";
        check(!relative.is_absolute() && relative.filename() == filename.str() &&
              relative.parent_path().parent_path().empty() &&
              relative.parent_path().string().starts_with("frames-"), "Invalid exported frame path");
        if (batch.empty()) batch = relative.parent_path();
        check(relative.parent_path() == batch, "One manifest spans multiple export directories");
        const auto path = out / relative;
        std::array<uint8_t, 26> header{};
        std::ifstream png(path, std::ios::binary);
        png.read(reinterpret_cast<char*>(header.data()), header.size());
        const std::array<uint8_t, 8> signature{137, 80, 78, 71, 13, 10, 26, 10};
        check(png && std::equal(signature.begin(), signature.end(), header.begin()) &&
              !std::memcmp(header.data() + 12, "IHDR", 4) && header[24] == 8 && header[25] == 2,
              "Export is not an 8-bit RGB PNG");
        auto image = load_rgb(path);
        check(image.w == roi[2] && image.h == roi[3], "PNG dimensions differ from manifest ROI");
        check(entry.at("rgb_sha256") == sha256(std::string_view(
                  reinterpret_cast<const char*>(image.rgb.data()), image.rgb.size())),
              "Manifest RGB digest differs from decoded PNG bytes");
        result.paths.push_back(path);
        result.images.push_back(std::move(image));
    }
    check(!result.images.empty(), "Successful extraction contains no frames");
    return result;
}

void geometry(const Export& output, int width, int height, double fps, int total,
              const std::array<int, 4>& roi, int workers, double scale = 1.) {
    const auto& report = output.report;
    check(report.at("width") == width && report.at("height") == height &&
          report.at("fps") == fps && report.at("total_frames") == total &&
          report.at("roi") == json(roi) && report.at("workers") == workers &&
          report.at("scale") == scale, "Unexpected frame geometry or effective workers");
}

void indices(const Export& output, const std::vector<int>& expected) {
    std::vector<int> actual;
    for (const auto& entry : output.report.at("frames")) actual.push_back(entry.at("frame"));
    check(actual == expected, "Selected frames were dropped, duplicated, or reordered incorrectly");
}

void solid(const Image& image, const std::array<uint8_t, 3>& rgb) {
    for (size_t i = 0; i < image.rgb.size(); i += 3)
        check(std::equal(rgb.begin(), rgb.end(), image.rgb.begin() + i),
              "Known background RGB or black-matted alpha changed");
}

void crop(const Image& full, const Image& part, int x, int y) {
    check(x >= 0 && y >= 0 && x + part.w <= full.w && y + part.h <= full.h, "Invalid crop fixture");
    for (int row = 0; row < part.h; ++row) {
        const auto begin = part.rgb.begin() + size_t(row) * part.w * 3;
        const auto expected = full.rgb.begin() + (size_t(y + row) * full.w + x) * 3;
        check(std::equal(begin, begin + size_t(part.w) * 3, expected), "ROI differs from full-frame pixels");
    }
}

std::map<std::string, std::string> snapshot(const fs::path& dir) {
    std::map<std::string, std::string> result;
    for (const auto& item : fs::recursive_directory_iterator(dir)) {
        check(!item.is_symlink(), "Unexpected symlink in test output");
        result[item.path().lexically_relative(dir).string()] =
            item.is_directory() ? "directory" : sha256_file(item.path());
    }
    return result;
}

void colors_and_publication(const std::string& exe, const fs::path& base) {
    auto spec = json::parse(R"({
      "schema":"vf-project@1", "width":426, "height":240, "fps":23,
      "shots":[{"type":"bg","bg":"#aadc11","start":0,"end":0.26},
               {"type":"bg","bg":"#0000ff66","start":0.26,"end":1}]
    })");
    const auto project = base / "color project.json", out = base / "selected frames";
    write_json(project, spec);
    const auto first = extract(exe, project, out, "22,0,6,5", {"--workers", "4"});
    geometry(first, 426, 240, 23, 23, {0, 0, 426, 240}, 4);
    indices(first, {0, 5, 6, 22});
    solid(first.images[0], {170, 220, 17});
    solid(first.images[1], {170, 220, 17});
    solid(first.images[2], {0, 0, 102});
    solid(first.images[3], {0, 0, 102});
    const auto serial = extract(exe, project, base / "serial", "0,5,6,22", {"--workers", "1"});
    geometry(serial, 426, 240, 23, 23, {0, 0, 426, 240}, 1);
    for (size_t i = 0; i < first.images.size(); ++i)
        check(first.images[i].rgb == serial.images[i].rgb, "Worker count changes selected frame pixels");

    std::vector<std::string> old_hashes;
    for (const auto& path : first.paths) old_hashes.push_back(sha256_file(path));
    spec["shots"][0]["bg"] = "#112233";
    write_json(project, spec);
    const auto second = extract(exe, project, out, "0", {"--workers", "4"});
    geometry(second, 426, 240, 23, 23, {0, 0, 426, 240}, 1);
    indices(second, {0});
    solid(second.images[0], {17, 34, 51});
    check(first.paths[0].parent_path() != second.paths[0].parent_path(), "Re-export reused a prior batch");
    for (size_t i = 0; i < first.paths.size(); ++i)
        check(sha256_file(first.paths[i]) == old_hashes[i], "Re-export changed an older manifest's PNG");

    const auto before = snapshot(out);
    for (const char* selection : {"", "-1", "0,0", "23", "2147483648", "0,,2", "1,", "1x"}) {
        check(run(command(exe, project, out, selection)) == 1,
              "Invalid frame selection accepted: " + std::string(selection));
        check(snapshot(out) == before, "Rejected frame selection changed committed output");
    }
    for (const Strings& extra : std::vector<Strings>{
             {"--roi", "0,0,0,1"}, {"--roi", "0,0,1"}, {"--roi", "-1,0,1,1"},
             {"--roi", "425,0,2,1"}, {"--roi", "0,239,1,2"},
             {"--roi", "2147483647,0,2147483647,1"}, {"--scale", "0"},
             {"--workers", "0"}, {"--workers", "129"}}) {
        check(run(command(exe, project, out, "0", extra)) == 1, "Invalid extraction option accepted");
        check(snapshot(out) == before, "Rejected extraction option changed committed output");
    }
    const auto invalid = base / "invalid";
    check(run(command(exe, project, invalid, "23")) == 1 && !fs::exists(invalid),
          "Invalid frame index created an output directory");

    auto broken_spec = spec;
    broken_spec["shots"][1] = {{"type", "image"}, {"src", "broken.png"}, {"start", .26}, {"end", 1}};
    const auto broken_project = base / "late-failure" / "project.json";
    write_json(broken_project, broken_spec);
    const std::string corrupt = "This is not a PNG.\n";
    atomic_bytes(broken_project.parent_path() / "broken.png", corrupt.data(), corrupt.size());
    // With one worker, frame 0 is delivered while scheduling frame 1, before
    // the next shot's corrupt image is opened for frame 22.
    check(run(command(exe, broken_project, out, "0,1,22", {"--workers", "1"})) == 1,
          "Corrupt later-shot media unexpectedly rendered");
    check(snapshot(out) == before, "A late decode failure changed output or left a staged batch");

    const auto collision = base / "collision", source = collision / "frames.json";
    write_json(source, spec);
    const auto input_before = snapshot(collision);
    check(run(command(exe, source, collision, "0")) == 1, "Manifest overwrote its input project");
    check(snapshot(collision) == input_before, "Output collision changed an input or left a partial export");
}

void video_roi_and_scale(const std::string& exe, const fs::path& base) {
    fs::create_directories(base);
    const auto movie = base / "pattern.mov";
    Pipe encoder({"ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-s", "128x96",
                  "-pix_fmt", "rgb24", "-r", "12", "-i", "pipe:0", "-c:v", "png",
                  "-threads:v", "1", movie}, "w");
    Image pattern(128, 96);
    for (int frame = 0; frame < 12; ++frame) {
        for (int y = 0; y < pattern.h; ++y)
            for (int x = 0; x < pattern.w; ++x) {
                auto* pixel = pattern.rgb.data() + 3 * (size_t(y) * pattern.w + x);
                pixel[0] = uint8_t(7 * x + 5 * frame);
                pixel[1] = uint8_t(3 * y + 11 * frame);
                pixel[2] = uint8_t(x + 2 * y + 17 * frame);
            }
        encoder.write(pattern.rgb.data(), pattern.rgb.size());
    }
    check(encoder.close() == 0, "Cannot encode lossless video fixture");
    const auto project = base / "project.json";
    write_json(project, json::parse(R"({
      "width":128, "height":96, "fps":12,
      "shots":[{"type":"video","src":"pattern.mov","start":0,"end":1,
                "bg":"black","zoom":1,"grade":"none","grain_alpha":0,"vignette":false}]
    })"));
    const auto dense = extract(exe, project, base / "dense", "0,1,2,3,4,5,6,7,8,9,10,11", {"--workers", "3"});
    geometry(dense, 128, 96, 12, 12, {0, 0, 128, 96}, 3);
    indices(dense, {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11});
    check(dense.images.front().rgb != dense.images.back().rgb, "Video fixture lost temporal variation");
    const auto sparse = extract(exe, project, base / "sparse", "11,0,5", {"--workers", "2"});
    geometry(sparse, 128, 96, 12, 12, {0, 0, 128, 96}, 2);
    indices(sparse, {0, 5, 11});
    const std::array<size_t, 3> selected{0, 5, 11};
    for (size_t i = 0; i < selected.size(); ++i)
        check(sparse.images[i].rgb == dense.images[selected[i]].rgb, "Sparse video decoding differs from dense selection");
    const auto roi = extract(exe, project, base / "roi", "0,5,11",
                             {"--roi", "11,13,101,77", "--workers", "2"});
    geometry(roi, 128, 96, 12, 12, {11, 13, 101, 77}, 2);
    for (size_t i = 0; i < selected.size(); ++i) crop(sparse.images[i], roi.images[i], 11, 13);

    const auto scaled = extract(exe, project, base / "scaled", "5", {"--scale", ".5", "--workers", "2"});
    geometry(scaled, 64, 48, 12, 12, {0, 0, 64, 48}, 1, .5);
    const auto scaled_out = base / "scaled-roi";
    const auto scaled_roi = extract(exe, project, scaled_out, "5",
                                    {"--scale", ".5", "--roi", "3,5,31,29", "--workers", "2"});
    geometry(scaled_roi, 64, 48, 12, 12, {3, 5, 31, 29}, 1, .5);
    crop(scaled.images[0], scaled_roi.images[0], 3, 5);
    const auto before = snapshot(scaled_out);
    check(run(command(exe, project, scaled_out, "5", {"--scale", ".5", "--roi", "63,0,2,1"})) == 1,
          "ROI was validated against unscaled dimensions");
    check(snapshot(scaled_out) == before, "Invalid scaled ROI changed committed output");
}

void unused_plates(const std::string& exe, const fs::path& base) {
    // Optional plates are valid paths but cannot be decoded. They must remain
    // unused for an explicit background with grain disabled, including a hold.
    const std::string invalid = "decoder must not open an unused plate";
    for (const char* file : {"bg-black.mp4", "paint-grain.mp4"})
        atomic_bytes(base / "assets" / file, invalid.data(), invalid.size());
    const auto project = base / "project.json", out = base / "out";
    auto spec = json::parse(R"({
      "width":128,"height":96,"fps":12,"grain_alpha":0,
      "shots":[
        {"type":"bg","bg":"#123456","start":0,"end":0.5},
        {"type":"blank","hold":true,"grain_alpha":1,"start":0.5,"end":1}
      ]
    })");
    write_json(project, spec);
    const auto result = extract(exe, project, out, "0,5,6,11", {"--workers", "2"});
    for (const auto& image : result.images) solid(image, {18, 52, 86});
    const auto before = snapshot(out);

    spec["shots"][0].erase("bg");
    write_json(project, spec);
    check(run(command(exe, project, out, "0")) == 1 && snapshot(out) == before,
          "A used invalid backdrop was ignored or changed committed output");
    spec["shots"][0]["bg"] = "#123456";
    spec["shots"][0]["grain_alpha"] = 1;
    write_json(project, spec);
    check(run(command(exe, project, out, "0")) == 1 && snapshot(out) == before,
          "A used invalid grain plate was ignored or changed committed output");
}

void selected_workers(const std::string& exe, const fs::path& base) {
    const auto project = base / "project.json";
    write_json(project, json::parse(R"({
      "width":3840, "height":2160, "fps":240,
      "shots":[{"type":"bg","bg":"#123456","start":0,"end":1}]
    })"));
    const auto result = extract(exe, project, base / "out", "239", {"--workers", "128"});
    geometry(result, 3840, 2160, 240, 240, {0, 0, 3840, 2160}, 1);
    indices(result, {239});
    solid(result.images[0], {18, 52, 86});
}

void subtitle_defaults(const std::string& exe, const fs::path& base) {
    const auto project = base / "project.json";
    auto spec = json::parse(R"({
      "width":426,"height":240,"fps":12,"grain_alpha":0,
      "shots":[
        {"type":"bg","bg":"#123456","start":0,"end":1,"narration":"NARRATION"},
        {"type":"blank_center","bg":"#123456","start":1,"end":2,"text":"CENTER"},
        {"type":"head","bg":"#123456","start":2,"end":3,"text":"KEEP TITLE","narration":"TITLE CAPTION"}
      ]
    })");
    auto render = [&](const json& value, const std::string& name, const std::string& frames = "6,18,30") {
        write_json(project, value);
        return extract(exe, project, base / name, frames, {"--workers", "1"});
    };
    const auto enabled = render(spec, "default");
    auto disabled = spec;
    disabled["subtitles"] = false;
    const auto global_off = render(disabled, "global-off");
    auto per_shot = spec;
    for (auto& shot : per_shot["shots"]) shot["subtitles"] = false;
    const auto shot_off = render(per_shot, "shot-off");
    for (size_t i = 0; i < global_off.images.size(); ++i) {
        check(global_off.images[i].rgb == shot_off.images[i].rgb,
              "Project subtitles:false differs from explicit shot opt-outs");
        check(global_off.images[i].rgb != enabled.images[i].rgb,
              "Project subtitles:false left a narration, center or headline caption visible");
    }
    solid(global_off.images[0], {18, 52, 86});
    solid(global_off.images[1], {18, 52, 86});
    auto titleless = disabled;
    titleless["shots"][2]["text"] = "";
    check(global_off.images[2].rgb != render(titleless, "titleless", "30").images[0].rgb,
          "Disabling captions also removed the headline title");

    auto override = disabled;
    override["shots"][0]["subtitles"] = true;
    const auto reenabled = render(override, "reenabled");
    check(reenabled.images[0].rgb == enabled.images[0].rgb, "Shot subtitles:true did not override the project default");
    for (size_t i = 1; i < global_off.images.size(); ++i)
        check(reenabled.images[i].rgb == global_off.images[i].rgb, "One shot override enabled unrelated captions");
    override["shots"][0]["caption"] = false;
    check(render(override, "caption-off", "6").images[0].rgb == global_off.images[0].rgb,
          "An explicit caption:false was ignored");

    const auto cues = json::parse(R"([
      {"start":0,"end":1,"text":"TIMED CUE"},
      {"start":1,"end":2,"text":"OTHER CUE"},
      {"start":2,"end":3,"text":"TITLE CUE"}
    ])");
    auto array = spec;
    array["subtitles"] = cues;
    auto lines = spec;
    lines["lines"] = cues;
    const auto array_cues = render(array, "array-cues"), line_cues = render(lines, "line-cues");
    for (size_t i = 0; i < array_cues.images.size(); ++i)
        check(array_cues.images[i].rgb == line_cues.images[i].rgb, "The subtitles array stopped supplying timed cues");
    check(array_cues.images[0].rgb != enabled.images[0].rgb, "Timed cues fell through to narration");
    lines["subtitles"] = false;
    lines["shots"][0]["subtitles"] = true;
    const auto timed_override = render(lines, "timed-override");
    check(timed_override.images[0].rgb == array_cues.images[0].rgb, "Shot override lost the timed caption source");
    for (size_t i = 1; i < global_off.images.size(); ++i)
        check(timed_override.images[i].rgb == global_off.images[i].rgb, "Disabled timed captions remained visible");
}

void preset_trust(const std::string& exe, const fs::path& repo, const fs::path& base) {
    const auto registry = repo / "presets" / "cpp";
    const auto digest = sha256_file(registry / "headline_x" / "part.cpp");
    const auto project = base / "project.json", out = base / "out";
    write_json(project, json::parse(R"({
      "width":320, "height":180, "fps":12,
      "shots":[{"type":"preset","preset_name":"headline_x","start":0,"end":1,
                "bg":"#101820","props":{"headline":"FRAMES","x_at":0.25}}]
    })"));
    check(run(command(exe, project, out, "0", {"--presets-dir", registry})) == 1 && !fs::exists(out),
          "Frame extraction bypassed explicit preset trust");
    const auto trusted = extract(exe, project, out, "11,0,7",
        {"--presets-dir", registry, "--trust-preset", "headline_x=" + digest, "--workers", "2"});
    geometry(trusted, 320, 180, 12, 12, {0, 0, 320, 180}, 2);
    indices(trusted, {0, 7, 11});
    check(trusted.images.front().rgb != trusted.images.back().rgb, "Trusted preset was not drawn");
    auto wrong = digest;
    wrong.front() = wrong.front() == '0' ? '1' : '0';
    const auto before = snapshot(out);
    check(run(command(exe, project, out, "7",
        {"--presets-dir", registry, "--trust-preset", "headline_x=" + wrong})) == 1,
        "Warm extraction accepted the wrong preset pin");
    check(snapshot(out) == before, "Rejected preset pin changed a prior export");
}
}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    try {
        check(argc == 3, "Pass the native CLI path and repository root");
        const auto exe = fs::absolute(argv[1]).string();
        const auto repo = fs::canonical(argv[2]);
        outputs::Scratch scratch(fs::temp_directory_path());
        const auto base = fs::canonical(scratch.path());
        colors_and_publication(exe, base / "colors");
        video_roi_and_scale(exe, base / "video");
        unused_plates(exe, base / "plates");
        selected_workers(exe, base / "workers");
        subtitle_defaults(exe, base / "subtitles");
        preset_trust(exe, repo, base / "preset");
        std::cout << "Frame extraction regressions passed: RGB/alpha, ordering, hashes, immutable publication, "
                     "ROI/scale, sparse video, unused plates, worker limits, subtitle defaults, preset trust, rejection\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Frame extraction regression: " << error.what() << '\n';
        return 1;
    }
}
