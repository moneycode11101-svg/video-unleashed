#pragma once
#include "vf.hpp"
#include <cstdlib>
#include <unistd.h>
#include <cerrno>
#include <system_error>

namespace vf::outputs {
inline fs::path directory(const fs::path& requested) {
    fs::path path = requested.empty() ? fs::current_path() : fs::absolute(requested);
    check_path(path);
    fs::create_directories(path);
    return fs::canonical(path);
}

class Scratch {
    fs::path dir_;
public:
    explicit Scratch(const fs::path& base) {
        auto name = (base / ".vf-XXXXXX").string();
        if (!::mkdtemp(name.data())) throw std::system_error(errno, std::generic_category(), "Cannot allocate temporary output");
        dir_ = name;
    }
    Scratch(const Scratch&) = delete;
    Scratch& operator=(const Scratch&) = delete;
    ~Scratch() {
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }
    const fs::path& path() const { return dir_; }
};

inline void protect(const fs::path& dest, const std::vector<fs::path>& inputs = {}) {
    check_path(dest);
    if (!fs::exists(dest)) return;
    if (!fs::is_regular_file(dest)) throw std::runtime_error("Expected a regular output file");
    for (const auto& input : inputs)
        if (!input.empty() && fs::exists(input) && fs::equivalent(input, dest))
            throw std::runtime_error("Output would overwrite an input");
}

inline void publish(const fs::path& src, const fs::path& dest) {
    protect(dest);
    std::error_code ec;
    fs::rename(src, dest, ec);
    if (!ec) return;
    if (ec != std::errc::cross_device_link) throw std::system_error(ec, "Cannot publish output");
    Scratch local(dest.parent_path());
    const auto copy = local.path() / dest.filename();
    fs::copy_file(src, copy);
    fs::rename(copy, dest);
}

inline std::string lower_ext(const fs::path& path) {
    std::string ext = path.extension().string();
    for (char& c : ext) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return ext;
}

inline void check_jpeg(const fs::path& path) {
    const auto ext = lower_ext(path);
    if (ext != ".jpg" && ext != ".jpeg") throw std::runtime_error("Use a JPEG filename");
}
}
