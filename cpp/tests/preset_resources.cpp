#include "vf.hpp"
#include "vf_outputs.hpp"
#include "../src/preset_art.hpp"
#include <csignal>
#include <stb_image_write.h>

namespace {
using namespace vf;

void check(bool ok, const std::string& message) {
    if (!ok) throw std::runtime_error(message);
}

void scopes() {
    BLImage source(1, 1, BL_FORMAT_PRGB32);
    BLContext canvas(source);
    check(canvas.fill_all(BLRgba32(0xff112233u)) == BL_SUCCESS && canvas.end() == BL_SUCCESS,
          "Cannot prepare scope fixture");
    {
        art::ImageScope outer;
        const auto* retained = art::ImageScope::retain(source);
        source.reset();
        try {
            art::ImageScope inner;
            for (int i = 0; i < 80; ++i) art::ImageScope::retain(*retained);
            throw std::runtime_error("nested scope fixture");
        } catch (const std::runtime_error&) {}
        BLImageData data{};
        check(retained->get_data(&data) == BL_SUCCESS &&
              *static_cast<const uint32_t*>(data.pixel_data) == 0xff112233u,
              "Nested exceptional scope released an outer image");
        check(art::ImageScope::retain(*retained)->width() == 1,
              "Exceptional scope did not restore the outer draw");
    }
    bool rejected = false;
    try { art::ImageScope::retain(source); }
    catch (const std::runtime_error&) { rejected = true; }
    check(rejected, "Image scope leaked beyond its draw");
}

void retained_resources(const std::string& exe, const fs::path& base) {
    fs::create_directories(base / "images");
    std::array<uint8_t, 8 * 8 * 4> rgba{};
    for (int image = 0; image < 9; ++image) {
        for (size_t pixel = 0; pixel < 64; ++pixel) {
            rgba[4 * pixel] = uint8_t(20 + image * 17);
            rgba[4 * pixel + 1] = uint8_t(40 + image * 13);
            rgba[4 * pixel + 2] = uint8_t(60 + image * 9);
            rgba[4 * pixel + 3] = 255;
        }
        const auto path = base / "images" / (std::to_string(image) + ".png");
        check(stbi_write_png(path.c_str(), 8, 8, 4, rgba.data(), 32) != 0, "Cannot write image fixture");
    }
    rgba.fill(255);
    check(stbi_write_png((base / "mask.png").c_str(), 8, 8, 4, rgba.data(), 32) != 0,
          "Cannot write tint mask");
    // Match the film helper's sample size so this lifetime test does not depend
    // on FFmpeg's alpha rounding when enlarging a tiny RGBA source.
    std::vector<uint8_t> film_rgba(900 * 300 * 4, 255);
    for (size_t alpha = 3; alpha < film_rgba.size(); alpha += 4) film_rgba[alpha] = 128;
    Pipe movie({"ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-s", "900x300", "-pix_fmt", "rgba",
                "-r", "24", "-i", "pipe:0", "-frames:v", "3", "-c:v", "png", "-pix_fmt", "rgba",
                "-threads:v", "1", base / "mask.mov"}, "w");
    for (int frame = 0; frame < 3; ++frame) movie.write(film_rgba.data(), film_rgba.size());
    check(movie.close() == 0, "Cannot create film mask");
    const auto alpha = capture({"ffmpeg", "-nostdin", "-v", "error", "-i", base / "mask.mov",
        "-vf", "alphaextract", "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"});
    check(alpha.size() == 900 * 300 && std::all_of(alpha.begin(), alpha.end(), [](unsigned char value) {
        return value == 128;
    }), "Film fixture did not preserve its independent alpha oracle");

    const std::string code = R"cpp(#include "vf_plugin.hpp"
#include <array>
#include <stdexcept>
#include <string>
extern "C" void vf_render_frame(BLContext* ctx, const VfFrameCtx* f, const char*) {
    std::array<const BLImage*, 9> images;
    std::array<const BLImage*, 33> tints;
    std::array<const BLImage*, 3> films;
    for (size_t i = 0; i < images.size(); ++i) {
        const auto name = "images/" + std::to_string(i) + ".png";
        images[i] = f->image(f, name.c_str(), false);
        if (!images[i]) throw std::runtime_error("Missing test image");
    }
    for (size_t i = 0; i < tints.size(); ++i) {
        tints[i] = f->tinted("mask.png", 0xff000000u + uint32_t(i + 1) * 0x030507u);
        if (!tints[i]) throw std::runtime_error("Missing test tint");
    }
    const uint32_t colors[] = {0xffff0000u, 0xff00ff00u, 0xff0000ffu};
    for (size_t i = 0; i < films.size(); ++i) {
        films[i] = f->film(f, "mask.mov", .5, colors[i]);
        if (!films[i]) throw std::runtime_error("Missing test film");
    }
    if (f->num("fail", 0)) throw std::runtime_error("Retained resource failure fixture");
    ctx->fill_all(BLRgba32(0xff000000u));
    // Draw only after all three bounded caches have been forced to evict.
    for (size_t i = 0; i < images.size(); ++i)
        ctx->blit_image(BLPointI(int(i) * 8, 0), *images[i]);
    for (size_t i = 0; i < tints.size(); ++i)
        ctx->blit_image(BLPointI(int(i % 11) * 8, 8 + int(i / 11) * 8), *tints[i]);
    for (size_t i = 0; i < films.size(); ++i)
        ctx->blit_image(BLRect(double(i) * 8, 40, 8, 8), *films[i]);
}
)cpp";
    const auto source = base / "part.cpp", meta = base / "meta.json", registry = base / "registry";
    atomic_bytes(source, code.data(), code.size());
    write_json(meta, {{"width", 128}, {"height", 96}, {"fps", 12}, {"total_frames", 12},
                      {"job_dir", base.string()}});
    const auto hash = sha256(code);
    const auto registration = json::parse(capture({exe, "register-preset", "--name", "retained",
        "--part", source, "--meta", meta, "--trust-sha256", hash, "--presets-dir", registry}));
    check(registration.at("deterministic") == true, "Retained resources failed independent probes");

    const auto project = base / "project.json", out = base / "out";
    auto spec = json::parse(R"({
      "width":128,"height":96,"fps":12,
      "shots":[{"type":"preset","preset_name":"retained","bg":"black","start":0,"end":1}]
    })");
    write_json(project, spec);
    const Strings command{exe, "frames", "--project", project, "--frames", "0,1,11", "--out", out,
        "--workers", "2", "--presets-dir", registry, "--trust-preset", "retained=" + hash};
    const auto report = json::parse(capture(command));
    for (const auto& frame : report.at("frames")) {
        const auto image = load_rgb(out / frame.at("file").get<std::string>());
        auto tile = [&](int x0, int y0, const std::array<int, 3>& expected) {
            for (int y = y0; y < y0 + 8; ++y)
                for (int x = x0; x < x0 + 8; ++x)
                    for (size_t channel = 0; channel < 3; ++channel) {
                        const int actual = image.rgb[3 * (size_t(y) * image.w + x) + channel];
                        check(actual == expected[channel],
                              "Retained resource mismatch: frame=" + frame.at("frame").dump() +
                              ", pixel=" + std::to_string(x) + "," + std::to_string(y) +
                              ", channel=" + std::to_string(channel) +
                              ", expected=" + std::to_string(expected[channel]) +
                              ", actual=" + std::to_string(actual));
                    }
        };
        for (int i = 0; i < 9; ++i) tile(i * 8, 0, {20 + i * 17, 40 + i * 13, 60 + i * 9});
        for (int i = 0; i < 33; ++i) tile((i % 11) * 8, 8 + (i / 11) * 8, {(i + 1) * 3, (i + 1) * 5, (i + 1) * 7});
        tile(0, 40, {128, 0, 0});
        tile(8, 40, {0, 128, 0});
        tile(16, 40, {0, 0, 128});
    }
    const auto committed = sha256_file(out / "frames.json");
    spec["shots"][0]["props"] = {{"fail", true}};
    write_json(project, spec);
    check(run(command) == 1 && sha256_file(out / "frames.json") == committed,
          "Exceptional plugin changed a previously committed export");
}
}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    try {
        check(argc == 2, "Pass the native CLI path");
        scopes();
        outputs::Scratch scratch(fs::temp_directory_path());
        retained_resources(fs::absolute(argv[1]).string(), fs::canonical(scratch.path()));
        std::cout << "Preset resource regressions passed: nine images, 33 tints, three films, nested/exceptional scopes\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Preset resource regression: " << error.what() << '\n';
        return 1;
    }
}
