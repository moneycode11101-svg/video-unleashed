#include "vf.hpp"
#include <csignal>
#include <cstdlib>
#include <unistd.h>

namespace {
using namespace vf;

void check(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

struct Scratch {
    fs::path path;

    Scratch() {
        auto pattern = (fs::canonical(fs::temp_directory_path()) / "vf-analysis-XXXXXX").string();
        if (!::mkdtemp(pattern.data())) throw std::runtime_error("Cannot create test directory");
        path = pattern;
    }
    ~Scratch() {
        std::error_code ec;
        fs::remove_all(path, ec);
    }
};

void curves(const std::string& exe, const fs::path& dir) {
    for (bool overshoot : {false, true}) {
        auto file = dir / (overshoot ? "overshoot.mov" : "exponential fade.mov");
        Pipe output({"ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-s", "64x48",
                     "-pix_fmt", "rgb24", "-r", "30", "-i", "pipe:0", "-c:v", "png", "-threads:v", "1", file}, "w");
        Image frame(64, 48);
        for (int i = 0; i <= 30; ++i) {
            double y = std::expm1(-(i / 30.0) / .15) / std::expm1(-1.0 / .15);
            int level = overshoot && i == 28 ? 0 : int(std::round(210 - 200 * y));
            std::fill(frame.rgb.begin(), frame.rgb.end(), uint8_t(level));
            output.write(frame.rgb.data(), frame.rgb.size());
        }
        check(output.close() == 0, "Cannot encode exponential fixture");
        auto result = json::parse(capture({exe, "analyze", "motion", file, "--mode", "luma",
            "--from", "0", "--to", "31", "--fit", "--json"}));
        const auto& fit = result.at("fit");
        check(result.at("frames").size() == 31 && fit.at("model") == "exponential",
              "Exponential motion model");
        check(std::abs(fit.at("tau").get<double>() - .15) < .002, "Exponential time constant");
        check(fit.at("r2").get<double>() > (overshoot ? .998 : .999), "Exponential fit accuracy");
        check(std::abs(fit.at("overshoot_ratio").get<double>() - (overshoot ? .05 : 0)) < 1e-6,
              "Normalized overshoot for decreasing signal");
    }

    auto file = dir / "overshoot.mov";
    auto missing = json::parse(capture({exe, "analyze", "motion", file, "--mode", "color",
        "--from", "2", "--to", "10", "--fit", "--json"}));
    check(missing.at("fit").is_null() && missing.at("fits").at("x").is_null(), "Missing target fit");
    for (const auto& row : missing.at("frames"))
        check(row.at("x").is_null() && row.at("y").is_null(), "Missing color must not track origin");
    auto uniform = json::parse(capture({exe, "analyze", "motion", file, "--mode", "edge",
        "--from", "2", "--to", "10", "--roi", "1,1,1,1", "--fit", "--json"}));
    check(uniform.at("fit").is_null() && uniform.at("frames").at(0).at("frame") == 2,
          "Static single-pixel fit and trimmed frame offset");
    for (const auto& row : uniform.at("frames"))
        check(row.at("width") == 0 && row.at("height") == 0, "Empty edge extent");

    for (const auto& args : std::vector<Strings>{
        {"cutsheet", file, "--every", "0", "--out", dir},
        {"cutsheet", file, "--threshold", "1.5", "--out", dir},
        {"stutter", file, "--from", ".9", "--to", ".5"},
        {"motion", file, "--mode", "luma", "--from", "45", "--to", "60"},
        {"motion", file, "--mode", "color", "--from", "0", "--to", "5", "--rgb", "256,0,0"},
        {"motion", file, "--mode", "edge", "--from", "0", "--to", "4", "--roi", "1,0,64,48"}}) {
        Strings cmd{exe, "analyze"};
        cmd.insert(cmd.end(), args.begin(), args.end());
        check(run(cmd) == 1, "Invalid analysis options accepted");
    }
}

void cadence(const std::string& exe, const fs::path& dir) {
    for (int source : {24, 30}) {
        auto file = dir / (std::to_string(source) + ".mp4");
        check(run({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
                   "testsrc2=s=160x90:r=" + std::to_string(source) + ":d=2", "-vf", "fps=60",
                   "-c:v", "libx264", file}) == 0, "Cannot encode repeated frames");
        auto report = json::parse(capture({exe, "analyze", "stutter", file, "--json"}));
        check(report.at("per_second").size() == 2, "Cadence seconds");
        for (const auto& bin : report.at("per_second")) {
            check(bin.at("frames") == 60, "Cadence frame count");
            check(std::abs(bin.at("effective_fps").get<double>() - source) <= 1, "Lossy frame repetition");
        }
    }
    auto tiny = dir / "tiny.mp4";
    check(run({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=black:s=16x16:r=100:d=12",
               "-c:v", "libx264", tiny}) == 0, "Cannot encode micro ROI fixture");
    auto report = json::parse(capture({exe, "analyze", "stutter", tiny, "--roi", "0,0,1,1", "--json"}));
    const auto& bins = report.at("per_second");
    check(bins.size() == 12, "Truncated high frame rate input");
    for (size_t i = 0; i < bins.size(); ++i)
        check(bins[i].at("frames") == 100 && bins[i].at("unique_frames") == (i == 0 ? 1 : 0),
              "Repeated micro ROI frame counts");
}

void timestamps(const std::string& exe, const fs::path& dir) {
    auto file = dir / "variable.mp4";
    check(run({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=60:d=3",
               "-vf", "select='if(lt(n,60),not(mod(n,5)),not(mod(n,2)))'", "-fps_mode", "vfr",
               "-c:v", "libx264", file}) == 0, "Cannot encode variable timestamps");
    auto points = json::parse(capture({exe, "analyze", "motion", file, "--mode", "luma",
        "--from", "0", "--to", "100", "--json"})).at("frames");
    auto original = json::parse(capture({"ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", file})).at("frames");
    check(points.size() == 72 && points.size() == original.size(), "Unexpected VFR frame count");
    for (size_t i = 0; i < points.size(); ++i) {
        double t = std::stod(original[i].at("best_effort_timestamp_time").get<std::string>());
        check(std::abs(points[i].at("time").get<double>() - t) < 1.1e-6, "VFR timestamp drift");
    }
    auto bins = json::parse(capture({exe, "analyze", "stutter", file, "--json"})).at("per_second");
    check(bins.size() == 3 && bins[0].at("frames") == 12 && bins[1].at("frames") == 30 &&
          bins[2].at("frames") == 30, "VFR cadence buckets");
    auto subset = json::parse(capture({exe, "analyze", "stutter", file, "--from", ".25", "--to", "1.5",
        "--json"})).at("per_second");
    check(subset.size() == 2 && subset[0].at("frames") == 17 && subset[1].at("frames") == 7,
          "Fractional VFR range");
    auto rotated = dir / "rotated.mp4";
    check(run({"ffmpeg", "-nostdin", "-v", "error", "-display_rotation", "90", "-i", file,
               "-c:v", "copy", rotated}) == 0, "Cannot attach rotation metadata");
    auto area = json::parse(capture({exe, "analyze", "motion", rotated, "--from", "3", "--to", "8",
        "--roi", "0,120,90,10", "--mode", "luma", "--json"}));
    check(area.at("frames").size() == 5 && area.at("frames").front().at("frame") == 3,
          "Rotated ROI or exclusive trim");
}

}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    try {
        check(argc == 2, "Pass the path to the native CLI");
        Scratch scratch;
        curves(argv[1], scratch.path);
        cadence(argv[1], scratch.path);
        timestamps(argv[1], scratch.path);
        std::cout << "Analysis regressions passed: exponential/overshoot, missing target, cadence, VFR, ROI, rejection\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Analysis regression: " << error.what() << '\n';
        return 1;
    }
}
