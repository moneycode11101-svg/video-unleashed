#include "vf.hpp"
#include "vf_outputs.hpp"
#include <csignal>
#include <cstdlib>

namespace {
using namespace vf;

void check(bool value, const std::string& message) {
    if (!value) throw std::runtime_error(message);
}

void expect(const Strings& cmd, int code = 0) {
    const auto actual = run(cmd);
    if (actual != code) throw std::runtime_error("Expected exit " + std::to_string(code) +
                                                ", got " + std::to_string(actual));
}

bool has(const json& values, const std::string& code) {
    return std::find(values.begin(), values.end(), code) != values.end();
}

struct Environment {
    std::map<std::string, std::optional<std::string>> saved;
    void set(const std::string& key, const std::string& value) {
        if (!saved.contains(key)) {
            const auto* old = std::getenv(key.c_str());
            saved[key] = old ? std::optional<std::string>(old) : std::nullopt;
        }
        check(::setenv(key.c_str(), value.c_str(), 1) == 0, "Cannot set test environment");
    }
    ~Environment() {
        for (const auto& [key, value] : saved) {
            if (value) ::setenv(key.c_str(), value->c_str(), 1);
            else ::unsetenv(key.c_str());
        }
    }
};

fs::path find_program(const std::string& name) {
    const auto* environment = std::getenv("PATH");
    const std::string path = environment ? environment : "";
    size_t at = 0;
    for (;;) {
        const auto end = path.find(':', at);
        const auto candidate = fs::path(path.substr(at, end == std::string::npos ? end : end - at)) / name;
        if (fs::is_regular_file(candidate) && ::access(candidate.c_str(), X_OK) == 0) return fs::canonical(candidate);
        if (end == std::string::npos) break;
        at = end + 1;
    }
    throw std::runtime_error("Test executable unavailable: " + name);
}

json inspect(const std::string& exe, const fs::path& video, const fs::path& out,
             const Strings& extra = {}, int code = 0) {
    Strings command{exe, "qa", "--video", video, "--out", out};
    command.insert(command.end(), extra.begin(), extra.end());
    expect(command, code);
    const auto report = read_json(out / "qa_report.json");
    check(report.at("schema") == "vf-qa@1" && report.at("exit_code") == code &&
          report.at("status") == (code == 0 ? "PASS" : code == 1 ? "ERROR" : "DEFECT"),
          "QA status or exit contract changed");
    check(report.at("status_scope") == "technical_and_explicit_expectations" &&
          report.at("editorial_review").at("status") == "pending", "QA claimed an editorial verdict");
    if (code != 1) {
        const auto option = std::find(extra.begin(), extra.end(), "--project");
        const json project_hash = option == extra.end() ? json(nullptr) : json(sha256_file(*(option + 1)));
        check(report.at("inputs").at("video_sha256") == sha256_file(video) &&
              report.at("inputs").at("project_sha256") == project_hash, "QA report is not bound to its input bytes");
        const auto sheet = out / "cutsheet.jpg";
        const json sheet_hash = fs::is_regular_file(sheet) ? json(sha256_file(sheet)) : json(nullptr);
        check(report.at("artifacts").at("cutsheet_sha256") == sheet_hash,
              "QA report is not bound to its published inspection sheet");
        check(report.at("input_hash_sec").is_number() && report.at("input_hash_sec").get<double>() >= 0,
              "QA input verification cost is not recorded");
    }
    return report;
}

json project(double end = 2) {
    return {{"width", 160}, {"height", 96}, {"fps", 30},
            {"shots", {{{"type", "bg"}, {"start", 0}, {"end", end}}}}};
}

void same_evidence(const json& a, const json& b) {
    for (const auto* key : {"total_frames", "max_static_hold_sec", "static_holds", "max_shimmer_pct",
                           "motion_per_sec", "flashes", "black_ratio", "review_findings"})
        check(a.at(key) == b.at(key), std::string("Expectations changed detector evidence: ") + key);
}

void hold_and_audio(const std::string& exe, const fs::path& base) {
    const auto video = base / "hold.mp4", silent = base / "hold-no-audio.mp4", plan = base / "project.json";
    expect({"ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
            "color=c=gray:s=160x96:r=30:d=2,drawbox=x=24:y=24:w=32:h=32:color=red:t=fill",
            "-f", "lavfi", "-i", "sine=frequency=330:duration=2:sample_rate=48000",
            "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-crf", "0", "-threads", "1",
            "-pix_fmt", "yuv420p", "-c:a", "aac", video});
    expect({"ffmpeg", "-v", "error", "-nostdin", "-i", video, "-an", "-c:v", "copy", silent});
    write_json(plan, project());
    const auto normal = inspect(exe, video, base / "hold-default", {"--project", plan});
    check(normal.at("defects").empty() && has(normal.at("review_findings"), "static_hold") &&
          normal.at("max_static_hold_sec").get<double>() > 1.9, "Deliberate hold was hidden or rejected");
    const auto strict = inspect(exe, video, base / "hold-required",
                                {"--project", plan, "--fail-on", "static_hold"}, 2);
    check(strict.at("defects") == json::array({"static_hold"}) &&
          strict.at("expectations").at("fail_on") == json::array({"static_hold"}),
          "Explicit hold expectation not enforced or recorded");
    same_evidence(normal, strict);

    const auto no_audio = inspect(exe, silent, base / "optional-audio", {"--project", plan});
    check(no_audio.at("defects").empty() && has(no_audio.at("review_findings"), "no_audio_stream") &&
          no_audio.at("expectations").at("audio_required") == false, "Undeclared audio was required");
    const auto required = inspect(exe, silent, base / "required-audio",
                                  {"--project", plan, "--fail-on", "no_audio_stream"}, 2);
    check(required.at("defects") == json::array({"no_audio_stream"}) &&
          required.at("expectations").at("audio_basis") == json::array({"fail_on:no_audio_stream"}),
          "Explicit audio expectation not enforced or recorded");
    same_evidence(no_audio, required);

    for (const auto* key : {"voice_wav", "bgm", "sfx"}) {
        auto declared = project();
        declared[key] = key == std::string("voice_wav") ? json("declared.wav") :
                        json::array({{{"src", "declared.wav"}}});
        write_json(plan, declared);
        const auto result = inspect(exe, silent, base / (std::string("declared-") + key), {"--project", plan}, 2);
        check(has(result.at("defects"), "no_audio_stream") &&
              result.at("expectations").at("audio_basis") == json::array({std::string("project.") + key}),
              "Declared audio absence was not a technical failure");
    }
    auto optional = project();
    optional["voice_wav"] = nullptr;
    optional["bgm"] = optional["sfx"] = json::array();
    optional["shots"][0]["type"] = "video";
    optional["shots"][0]["src"] = "unavailable-original.mp4";
    optional["shots"][0]["mute"] = false;
    write_json(plan, optional);
    const auto unmuted = inspect(exe, silent, base / "unmuted-optional-source", {"--project", plan});
    check(unmuted.at("expectations").at("audio_required") == false,
          "An unmuted video with unknown audio was treated as a declared audio track");

    auto wrong = project();
    wrong["width"] = 162;
    wrong["fps"] = 60;
    write_json(plan, wrong);
    const auto invalid = inspect(exe, video, base / "project-mismatch", {"--project", plan}, 2);
    check(has(invalid.at("defects"), "project_resolution") && has(invalid.at("defects"), "project_cadence"),
          "Default review policy suppressed a technical project mismatch");

    for (const auto& codes : {"unknown", "static_hold,static_hold", "static_hold,"}) {
        const auto bad = inspect(exe, video, base / "bad-policy", {"--fail-on", codes}, 1);
        check(bad.at("error") == "qa_processing", "Invalid expectation list was accepted");
    }
}

void motion_findings(const std::string& exe, const fs::path& base) {
    const auto oscillation = base / "oscillation.mp4";
    expect({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
            "nullsrc=size=160x96:rate=30:duration=1,geq=lum='if(mod(N,2),180,60)':cb=128:cr=128",
            "-f", "lavfi", "-i", "sine=frequency=330:duration=1:sample_rate=48000",
            "-pix_fmt", "yuv420p", "-c:v", "libx264", "-threads", "1", "-c:a", "aac", oscillation});
    const auto review = inspect(exe, oscillation, base / "oscillation-review");
    check(has(review.at("review_findings"), "flash") && has(review.at("review_findings"), "shimmer_flicker") &&
          review.at("max_shimmer_pct").get<double>() >= 3.5 && !review.at("flashes").empty(),
          "Default QA hid flash or shimmer evidence");
    const auto strict = inspect(exe, oscillation, base / "oscillation-strict",
                                {"--fail-on", "flash,shimmer_flicker"}, 2);
    check(has(strict.at("defects"), "flash") && has(strict.at("defects"), "shimmer_flicker"),
          "Explicit motion expectations not enforced");
    same_evidence(review, strict);

    const auto stepped = base / "stepped.mp4", plan = base / "stepped.json";
    expect({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
            "testsrc2=s=160x96:r=15:d=2,fps=30",
            "-f", "lavfi", "-i", "sine=frequency=330:duration=2:sample_rate=48000",
            "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "0", "-threads", "1", "-c:a", "aac", stepped});
    auto declared = project();
    write_json(plan, declared);
    const auto ordinary = inspect(exe, stepped, base / "cadence-default", {"--project", plan});
    declared["bg_mode"] = "editorial";
    write_json(plan, declared);
    const auto editorial = inspect(exe, stepped, base / "cadence-editorial", {"--project", plan});
    check(has(ordinary.at("review_findings"), "repeated_holds") &&
          ordinary.at("review_findings") == editorial.at("review_findings"),
          "Cadence finding depends on a background style name");
    const auto cadence = inspect(exe, stepped, base / "cadence-required",
                                 {"--project", plan, "--fail-on", "repeated_holds"}, 2);
    check(cadence.at("defects") == json::array({"repeated_holds"}), "Declared cadence was not enforced");
    same_evidence(editorial, cadence);

    const auto black = base / "black.mp4";
    expect({"ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=black:s=160x96:r=30:d=0.5",
            "-f", "lavfi", "-i", "sine=frequency=330:duration=0.5:sample_rate=48000",
            "-pix_fmt", "yuv420p", "-c:v", "libx264", "-threads", "1", "-c:a", "aac", black});
    const auto darkness = inspect(exe, black, base / "black-review");
    check(has(darkness.at("review_findings"), "black_ratio") && darkness.at("black_ratio") == 1,
          "Default QA hid dark footage");
    const auto strict_darkness = inspect(exe, black, base / "black-required", {"--fail-on", "black_ratio"}, 2);
    check(strict_darkness.at("defects") == json::array({"black_ratio"}), "Declared black-ratio expectation ignored");
    same_evidence(darkness, strict_darkness);
}

void processing_failures(const std::string& exe, const fs::path& base) {
    const auto corrupt = base / "corrupt.mp4", audio = base / "audio-only.wav";
    std::ofstream(corrupt) << "not a movie";
    const auto error = inspect(exe, corrupt, base / "corrupt", {}, 1);
    check(error.at("error") == "qa_processing", "Undecodable media was not an error");
    expect({"ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
            "sine=frequency=330:duration=0.25:sample_rate=48000", "-c:a", "pcm_s16le", audio});
    const auto missing = inspect(exe, audio, base / "no-video", {}, 2);
    check(missing.at("defects") == json::array({"no_video_stream"}), "Missing video was not a technical defect");
}

void input_binding(const std::string& exe, const fs::path& self, const fs::path& base) {
    const auto video = base / "bound.mp4", plan = base / "bound.json";
    fs::copy_file(base / "hold.mp4", video);
    write_json(plan, project());
    const auto before = inspect(exe, video, base / "bound-before", {"--project", plan});
    const auto video_time = fs::last_write_time(video), plan_time = fs::last_write_time(plan);
    fs::copy_file(base / "hold-no-audio.mp4", video, fs::copy_options::overwrite_existing);
    fs::last_write_time(video, video_time);
    auto changed = project();
    changed["note"] = "Revised project with its earlier timestamp";
    write_json(plan, changed);
    fs::last_write_time(plan, plan_time);
    const auto after = inspect(exe, video, base / "bound-after", {"--project", plan});
    check(fs::last_write_time(video) == video_time && fs::last_write_time(plan) == plan_time &&
          before.at("inputs").at("video_sha256") != after.at("inputs").at("video_sha256") &&
          before.at("inputs").at("project_sha256") != after.at("inputs").at("project_sha256"),
          "Preserved timestamps obscured replacement input bytes");

    // Interpose a real subprocess boundary after QA's initial hashes/project
    // read. It changes only our temporary project and preserves its timestamp.
    const auto actual_probe = find_program("ffprobe"), bin = base / "probe-wrapper", out = base / "changed-during-qa";
    fs::create_directory(bin);
    fs::create_symlink(fs::canonical(self), bin / "ffprobe");
    fs::create_directory(out);
    const auto previous = out / "cutsheet.jpg";
    std::ofstream(previous) << "preserve previous evidence on failure";
    const auto preserved = sha256_file(previous), initial = sha256_file(plan);
    const auto* current = std::getenv("PATH");
    Environment env;
    env.set("PATH", bin.string() + ":" + (current ? current : ""));
    env.set("VF_QA_TEST_PROBE", actual_probe.string());
    env.set("VF_QA_TEST_MUTATE", plan.string());
    const auto error = inspect(exe, video, out, {"--project", plan}, 1);
    check(error.at("detail") == "QA input changed during processing" && !error.contains("inputs") &&
          sha256_file(previous) == preserved && sha256_file(plan) != initial &&
          fs::last_write_time(plan) == plan_time, "Changed QA input was published or hidden by its timestamp");
}
}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    try {
        if (fs::path(argv[0]).filename() == "ffprobe" && std::getenv("VF_QA_TEST_PROBE")) {
            const fs::path file = std::getenv("VF_QA_TEST_MUTATE");
            const auto timestamp = fs::last_write_time(file);
            { std::ofstream update(file, std::ios::app); update << " \n"; }
            fs::last_write_time(file, timestamp);
            Strings command{std::getenv("VF_QA_TEST_PROBE")};
            for (int i = 1; i < argc; ++i) command.emplace_back(argv[i]);
            std::cout << capture(command);
            return 0;
        }
        check(argc == 2, "Pass the native CLI path");
        const auto exe = fs::absolute(argv[1]).string();
        outputs::Scratch scratch(fs::temp_directory_path());
        hold_and_audio(exe, scratch.path());
        motion_findings(exe, scratch.path());
        processing_failures(exe, scratch.path());
        input_binding(exe, fs::absolute(argv[0]), scratch.path());
        std::cout << "QA regressions passed: context findings, explicit expectations, unchanged evidence, technical failures, input binding\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "QA regression: " << error.what() << '\n';
        return 1;
    }
}
