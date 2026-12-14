#include "presets.hpp"
#include "vf_outputs.hpp"
#include "preset_art.hpp"
#include <algorithm>
#include <cerrno>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <fcntl.h>
#include <set>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

namespace vf {
namespace {
#ifdef __APPLE__
constexpr auto lib_name = "part.dylib";
constexpr auto compiler = "/usr/bin/clang++";
#else
constexpr auto lib_name = "part.so";
constexpr auto compiler = "clang++";
#endif

void require(bool test, const std::string& reason) {
    if (!test) throw std::runtime_error(reason);
}

void check_name(const std::string& name) {
    require(!name.empty() && name.size() <= 96 &&
            name.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == name.npos,
            "Invalid preset name");
}

void check_digest(const std::string& hash) {
    require(hash.size() == 64 && hash.find_first_not_of("0123456789abcdef") == hash.npos,
            "Expected lowercase SHA-256");
}

void safe_directory(const fs::path& requested) {
    fs::path path;
    for (const auto& piece : fs::absolute(requested)) {
        require(piece != "..", "No parent components in preset paths");
        path /= piece;
#ifdef __APPLE__
        if ((path == "/tmp" || path == "/var") && fs::canonical(path) == fs::path("/private") / path.filename())
            continue;
#endif
        require(!fs::is_symlink(path), "No symlinks in preset paths");
    }
}

struct Lock {
    int desc;
    explicit Lock(const fs::path& path)
        : desc(::open(path.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)) {
        if (desc < 0) throw std::system_error(errno, std::generic_category(), "Open registry");
        if (::flock(desc, LOCK_EX) < 0) {
            int error = errno;
            ::close(desc);
            throw std::system_error(error, std::generic_category(), "Lock registry");
        }
    }
    ~Lock() { ::close(desc); }
    Lock(const Lock&) = delete;
    Lock& operator=(const Lock&) = delete;
};

std::string read_source(const fs::path& path, const std::string& expected) {
    check_digest(expected);
    auto resolved = asset_path({}, path);
    require(fs::file_size(resolved) <= (16U << 20), "Oversize preset source");
    std::ifstream in(resolved, std::ios::binary);
    std::string data((std::istreambuf_iterator<char>(in)), {});
    require(!data.empty() && !in.bad() && sha256(data) == expected, "Preset source SHA-256 mismatch");
    return data;
}

void write_bytes(const fs::path& path, std::string_view bytes) {
    std::ofstream out;
    out.exceptions(std::ios::badbit | std::ios::failbit);
    out.open(path, std::ios::binary);
    out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
    out.close();
}

fs::path executable_dir() {
#ifdef __APPLE__
    uint32_t n = 0;
    _NSGetExecutablePath(nullptr, &n);
    std::string buf(n, '\0');
    require(_NSGetExecutablePath(buf.data(), &n) == 0, "Cannot locate executable");
    return fs::canonical(buf.c_str()).parent_path();
#else
    return fs::canonical("/proc/self/exe").parent_path();
#endif
}

fs::path private_cache() {
    auto path = fs::canonical(fs::temp_directory_path()) / ("vf-native-" + std::to_string(::geteuid()));
    if (::mkdir(path.c_str(), 0700) < 0 && errno != EEXIST)
        throw std::system_error(errno, std::generic_category(), "Create private preset cache");
    struct stat info{};
    require(::lstat(path.c_str(), &info) == 0 && S_ISDIR(info.st_mode) &&
            info.st_uid == ::geteuid() && !(info.st_mode & 0077), "Unsafe native cache permissions");
    return path;
}

struct Artifact {
    fs::path path;
    std::string digest;
    bool hit;
};

Artifact compile_verified(std::string_view source, const std::string& source_hash) {
    const auto bin = executable_dir();
    const auto include = fs::exists(bin / "include/vf_plugin.hpp") ? bin / "include" : bin.parent_path() / "include";
    const auto blend = bin / "_deps/blend2d-src";
    const auto header = include / "vf_plugin.hpp";
    const auto bl_header = blend / "blend2d/blend2d.h";
    require(fs::is_regular_file(header) && fs::is_regular_file(bl_header), "Missing native plugin SDK headers");
    const auto compiler_id = std::string(compiler) + "|plugin-v3|" + __VERSION__ + "|" + std::to_string(sizeof(void*));
    const auto cache = private_cache();
    const auto sdk = sha256(compiler_id + header.string() + sha256_file(header) + sha256_file(bl_header)
                          + std::to_string(static_cast<long long>(fs::last_write_time(header).time_since_epoch().count()))
                          + std::to_string(static_cast<long long>(fs::last_write_time(bl_header).time_since_epoch().count())));
    const auto key = sha256(sdk + source_hash);
    const auto lib = cache / (key + fs::path(lib_name).extension().string());
    const auto stamp = cache / (key + ".sha256");
    Lock lock(cache);
    if (!fs::is_symlink(lib) && !fs::is_symlink(stamp) && fs::is_regular_file(lib) &&
        fs::is_regular_file(stamp) && fs::file_size(stamp) == 64) {
        std::ifstream in(stamp);
        std::string old;
        in >> old;
        if (in && !old.empty() && sha256_file(lib) == old) return {lib, old, true};
    }
    outputs::Scratch tmp(cache);
    const auto part = tmp.path() / "part.cpp";
    const auto output = tmp.path() / lib_name;
    write_bytes(part, source);
    Strings flags{compiler, "-std=c++20", "-O2", "-fPIC", "-DBL_STATIC", "-I", include.string(), "-I", blend.string()};
    const auto built = include / "vf_plugin.pch";
    const auto pch = fs::is_regular_file(built) && !fs::is_symlink(built) ? built : cache / (sdk + ".pch");
    if (!fs::is_regular_file(pch) || fs::is_symlink(pch)) {
        auto pre = flags;
        const auto staged = tmp.path() / "abi.pch";
        pre.insert(pre.end(), {"-x", "c++-header", header.string(), "-o", staged.string()});
        if (run(pre) == 0) outputs::publish(staged, pch);
    }
    flags.push_back("-shared");
#ifdef __APPLE__
    flags.insert(flags.end(), {"-undefined", "dynamic_lookup", "-Wl,-install_name,@rpath/" + key + ".dylib"});
#endif
    flags.insert(flags.end(), {part.string(), "-o", output.string()});
    bool compiled = false;
    if (fs::is_regular_file(pch) && !fs::is_symlink(pch)) {
        auto fast = flags;
        fast.insert(fast.end(), {"-include-pch", pch.string()});
        compiled = run(fast) == 0;
    }
    if (!compiled) require(run(flags) == 0, "Preset compilation failed");
    const auto digest = sha256_file(output);
    write_bytes(tmp.path() / "receipt", digest);
    outputs::publish(output, lib);
    outputs::publish(tmp.path() / "receipt", stamp);
    return {lib, digest, false};
}

class Library {
    void* handle_ = nullptr;
    using Render = decltype(&vf_render_frame);
    Render fn_ = nullptr;
public:
    explicit Library(const Artifact& art) {
        require(!fs::is_symlink(art.path) && sha256_file(art.path) == art.digest,
                "Compiled preset changed before loading");
        handle_ = dlopen(art.path.c_str(), RTLD_NOW | RTLD_LOCAL);
        if (!handle_) throw std::runtime_error(std::string("Preset load failed: ") + dlerror());
        fn_ = reinterpret_cast<Render>(dlsym(handle_, "vf_render_frame"));
        if (!fn_) {
            dlclose(handle_);
            throw std::runtime_error("Missing exported vf_render_frame");
        }
    }
    Library(const Library&) = delete;
    Library& operator=(const Library&) = delete;
    ~Library() { dlclose(handle_); }

    void draw(BLContext& ctx, const json& props, int frame, int length, double fps, int width, int height,
              const std::string& job, const std::string& fonts) const {
        require(props.is_object() && width > 0 && height > 0 && length > 0 && fps > 0,
                "Invalid preset frame or properties");
        const auto encoded = props.dump();
        VfFrameCtx fc{width, height, frame, length, fps, frame / fps, double(frame) / std::max(1, length - 1),
                      std::min(width / 1920.0, height / 1080.0), job.c_str(), fonts.c_str(), &props,
                      art::number, art::string, art::color, art::quote, art::text, art::image, art::film,
                      art::image_tinted};
        art::ImageScope images;
        BLContextCookie cookie{};
        require(ctx.save(cookie) == BL_SUCCESS, "Preset context save failed");
        try {
            fn_(&ctx, &fc, encoded.c_str());
        } catch (...) {
            ctx.restore(cookie);
            throw;
        }
        require(ctx.restore(cookie) == BL_SUCCESS && !ctx.accumulated_error_flags(), "Preset draw failed");
    }
};

json render_probe(const Artifact& art, const json& meta, const json& props, const fs::path& base, bool reverse) {
    const int w = meta.value("width", 1280), h = meta.value("height", 720);
    const int count = meta.value("total_frames", 90);
    const double fps = meta.value("fps", 30.0);
    require(w > 0 && h > 0 && w <= 8192 && h <= 8192 && count >= 3 && fps > 0 && std::isfinite(fps),
            "Invalid preview geometry");
    const auto fonts = meta.value("fonts_dir", ""), job = meta.value("job_dir", "");
    Library lib(art);
    std::array<std::string, 3> hashes;
    Image sheet(1200, 225);
    std::string packed;
    for (int i = 0; i < 3; ++i) {
        const int slot = reverse ? 2 - i : i;
        const int frame = slot == 0 ? 0 : slot == 1 ? count / 2 : count - 1;
        BLImage image(w, h, BL_FORMAT_PRGB32);
        BLContext ctx(image);
        require(ctx.clear_all() == BL_SUCCESS, "Cannot initialize probe");
        lib.draw(ctx, props, frame, count, fps, w, h, job, fonts);
        require(ctx.end() == BL_SUCCESS, "Probe rasterization failed");
        BLImageData data;
        const auto row_bytes = w * 4;
        require(image.get_data(&data) == BL_SUCCESS && data.stride >= row_bytes, "Invalid pixel stride");
        auto* raw = static_cast<const char*>(data.pixel_data);
        if (data.stride != row_bytes) {
            packed.resize(size_t(row_bytes) * h);
            for (int y = 0; y < h; ++y)
                std::memcpy(packed.data() + size_t(y) * row_bytes, raw + y * data.stride, row_bytes);
            raw = packed.data();
        }
        hashes[slot] = sha256(std::string_view(raw, size_t(row_bytes) * h));
        if (reverse) continue;
        const double ratio = std::min(400.0 / w, 225.0 / h);
        const int tw = std::max(1, int(w * ratio)), th = std::max(1, int(h * ratio));
        BLImage thumb;
        require(BLImage::scale(thumb, image, BLSizeI(tw, th), BL_IMAGE_SCALE_FILTER_BILINEAR) == BL_SUCCESS &&
                thumb.get_data(&data) == BL_SUCCESS, "Preview resize failed");
        for (int y = 0; y < th; ++y) {
            const auto* row = static_cast<const uint8_t*>(data.pixel_data) + y * data.stride;
            auto* dst = &sheet.rgb[3 * ((y + (225 - th) / 2) * sheet.w + slot * 400 + (400 - tw) / 2)];
            for (int x = 0; x < tw; ++x) {
                const auto* p = row + x * 4;
                const int alpha = 255 - p[3];
                *dst++ = uint8_t(p[2] + alpha * 23 / 255);
                *dst++ = uint8_t(p[1] + alpha * 32 / 255);
                *dst++ = uint8_t(p[0] + alpha * 43 / 255);
            }
        }
    }
    if (!reverse) save_jpg(base / "preview.jpg", sheet, 92);
    return hashes;
}

json probe_child(const Artifact& art, const json& meta, const json& props, const fs::path& base, bool reverse) {
    const auto result = base / (reverse ? "reverse.json" : "forward.json");
    const auto pid = ::fork();
    if (pid < 0) throw std::system_error(errno, std::generic_category(), "Spawn preset probe");
    if (!pid) {
        ::alarm(60);
        std::srand(static_cast<unsigned>(::getpid()));
        try {
            write_json(result, render_probe(art, meta, props, base, reverse));
            ::_exit(0);
        } catch (const std::exception& e) {
            ::dprintf(STDERR_FILENO, "Preset probe: %s\n", e.what());
        } catch (...) {}
        ::_exit(1);
    }
    int status = 0;
    while (::waitpid(pid, &status, 0) < 0)
        if (errno != EINTR) throw std::system_error(errno, std::generic_category(), "Wait for preset probe");
    require(WIFEXITED(status) && WEXITSTATUS(status) == 0, "Preset probe failed");
    return read_json(result);
}

void registry_schema(const json& index) {
    require(index.is_object() && index.value("schema", "") == "vf-presets@1" &&
            index.value("runtime", "") == "cpp20" && index.contains("presets") && index["presets"].is_object(),
            "Use a dedicated native presets directory");
}
}

int register_preset(const Args& args) {
    const double start = now_sec();
    const auto name = args.require("name"), digest = args.require("trust-sha256");
    check_name(name);
    const auto source = read_source(args.require("part"), digest);
    const fs::path root(args.get("presets-dir", "presets/cpp"));
    const auto dest = root / name;
    safe_directory(dest);
    auto meta = args.has("meta") ? read_json(args.require("meta")) : json::object();
    require(meta.is_object(), "Expected metadata object");
    const auto props = args.has("props") ? read_json(args.require("props")) : meta.value("test_props", json::object());
    require(props.is_object(), "Expected props object");
    const auto index_file = root / "index.json";
    if (fs::exists(index_file)) registry_schema(read_json(index_file));
    const auto before = now_sec();
    const auto compiled = compile_verified(source, digest);
    const auto compile_time = now_sec() - before;
    outputs::Scratch tmp(private_cache());
    const auto first = probe_child(compiled, meta, props, tmp.path(), false);
    const auto second = probe_child(compiled, meta, props, tmp.path(), true);
    require(first == second, "Non-deterministic preset: independent frame SHA-256 mismatch");
    meta.update(json{{"name", name}, {"runtime", "cpp20"}, {"sha256", digest}, {"deterministic", true},
                     {"frame_hashes", first}, {"test_props", props}, {"pixel_format", "BGRA-premultiplied"},
                     {"binary_sha256", compiled.digest}, {"probe_count", 2}});
    write_bytes(tmp.path() / "part.cpp", source);
    fs::copy_file(compiled.path, tmp.path() / lib_name);
    require(sha256_file(tmp.path() / lib_name) == compiled.digest, "Preset changed during registration");
    fs::create_directories(dest);
    {
        Lock lock(root);
        json index = fs::exists(index_file) ? read_json(index_file) :
            json{{"schema", "vf-presets@1"}, {"runtime", "cpp20"}, {"presets", json::object()}};
        registry_schema(index);
        index["presets"][name] = {{"name", name}, {"sha256", digest}};
        for (const char* entry : {"part.cpp", lib_name, "preview.jpg", "meta.json"}) outputs::protect(dest / entry);
        if (!fs::exists(dest / "part.cpp") || sha256_file(dest / "part.cpp") != digest)
            outputs::publish(tmp.path() / "part.cpp", dest / "part.cpp");
        outputs::publish(tmp.path() / lib_name, dest / lib_name);
        outputs::publish(tmp.path() / "preview.jpg", dest / "preview.jpg");
        write_json(dest / "meta.json", meta);
        write_json(index_file, index);
    }
    meta.update(json{{"compile_sec", compile_time}, {"cache_hit", compiled.hit},
                     {"total_sec", now_sec() - start}});
    std::cout << meta.dump() << '\n';
    return 0;
}

struct PresetRegistry::Module {
    Library lib;
    explicit Module(const Artifact& artifact) : lib(artifact) {}
};

PresetRegistry::PresetRegistry(const Args& args, fs::path presets_dir, fs::path job_dir, fs::path fonts_dir)
    : root_(std::move(presets_dir)), job_(job_dir.string()), fonts_(fonts_dir.string()) {
    if (!args.has("presets-dir") && fs::is_regular_file(root_ / "cpp/index.json")) root_ /= "cpp";
    for (const auto& pin : args.all("trust-preset")) {
        const auto split = pin.find('=');
        require(split != pin.npos, "Expected --trust-preset NAME=SHA256");
        auto name = pin.substr(0, split), digest = pin.substr(split + 1);
        check_name(name);
        check_digest(digest);
        require(trust_.emplace(name, digest).first->second == digest, "Conflicting preset trust pins");
    }
}

std::string PresetRegistry::inspect(const json& shots, bool load) {
    std::set<std::string> required;
    auto add = [&](const json& item) {
        const auto name = item.at("preset_name").get<std::string>();
        check_name(name);
        require(trust_.contains(name), "Explicit --trust-preset required for " + name);
        require(!item.contains("props") || item.at("props").is_object(), "Expected preset props object");
        required.insert(name);
    };
    for (const auto& shot : shots) {
        if (shot.value("type", "") == "preset") add(shot);
        if (shot.contains("overlay_presets")) for (const auto& ov : shot.at("overlay_presets")) add(ov);
    }
    if (required.empty()) return sha256("");
    const auto index = read_json(root_ / "index.json");
    registry_schema(index);
    // A new unrelated preset must not invalidate already rendered shots.
    // Validate the registry, then fingerprint only the entries this draw uses.
    json signature{{"schema", index.at("schema")}, {"runtime", index.at("runtime")},
                   {"presets", json::object()}};
    std::map<std::string, std::string> sources;
    for (const auto& name : required) {
        const auto dir = root_ / name;
        const auto& digest = trust_.at(name);
        const auto meta = read_json(dir / "meta.json");
        const auto& entry = index.at("presets").at(name);
        require(entry.at("name") == name && entry.at("sha256") == digest && meta.at("name") == name &&
                meta.at("runtime") == "cpp20" && meta.at("sha256") == digest && meta.at("deterministic") == true &&
                meta.at("frame_hashes").is_array() && meta.at("frame_hashes").size() == 3,
                "Preset registry metadata mismatch: " + name);
        for (const auto& hash : meta.at("frame_hashes")) check_digest(hash.get<std::string>());
        if (fs::exists(dir / lib_name) || fs::is_symlink(dir / lib_name)) {
            require(sha256_file(asset_path(dir, lib_name)) == meta.at("binary_sha256").get<std::string>(),
                    "Registered preset binary changed: " + name);
        }
        sources[name] = read_source(dir / "part.cpp", digest);
        signature["presets"][name] = {{"entry", entry}, {"meta", meta}, {"source_sha256", digest}};
    }
    if (load) {
        std::map<std::string, std::shared_ptr<Module>> ready;
        for (const auto& [name, source] : sources)
            ready.emplace(name, std::make_shared<Module>(compile_verified(source, trust_.at(name))));
        modules_.swap(ready);
    }
    return sha256(signature.dump());
}

std::string PresetRegistry::validate(const json& shots) { return inspect(shots, false); }
void PresetRegistry::prepare(const json& shots) { inspect(shots, true); }

void PresetRegistry::draw(BLContext& ctx, const json& item, int frame, int length, double fps, int w, int h) const {
    const auto& name = item.at("preset_name").get_ref<const std::string&>();
    static const json empty = json::object();
    const auto& props = item.contains("props") ? item.at("props") : empty;
    modules_.at(name)->lib.draw(ctx, props, frame, length, fps, w, h, job_, fonts_);
}
}
