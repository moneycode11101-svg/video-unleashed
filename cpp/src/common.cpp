#include "vf.hpp"
#include <cerrno>
#include <charconv>
#include <cstring>
#include <fcntl.h>
#include <mutex>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

namespace vf {

bool Args::has(const std::string& key) const {
    return opts.contains(key);
}

std::string Args::get(const std::string& key, std::string fallback) const {
    auto it = opts.find(key);
    return it == opts.end() || it->second.empty() ? fallback : it->second.back();
}

std::string Args::require(const std::string& key) const {
    const auto value = get(key);
    if (value.empty()) throw std::invalid_argument("Missing --" + key);
    return value;
}

Strings Args::all(const std::string& key) const {
    auto it = opts.find(key);
    return it == opts.end() ? Strings{} : it->second;
}

int Args::integer(const std::string& key, int fallback) const {
    if (!has(key)) return fallback;
    const auto value = require(key);
    int result = 0;
    const auto end = value.data() + value.size();
    const auto status = std::from_chars(value.data(), end, result);
    if (status.ec != std::errc{} || status.ptr != end)
        throw std::invalid_argument("Invalid integer for --" + key);
    return result;
}

double Args::number(const std::string& key, double fallback) const {
    if (!has(key)) return fallback;
    const auto value = require(key);
    size_t n = 0;
    const double result = std::stod(value, &n);
    if (n != value.size() || !std::isfinite(result))
        throw std::invalid_argument("Invalid number for --" + key);
    return result;
}

double now_sec() {
    using namespace std::chrono;
    return duration<double>(steady_clock::now().time_since_epoch()).count();
}

void check_path(const fs::path& path) {
    if (path.empty() || path.native().find('\0') != std::string::npos)
        throw std::invalid_argument("Invalid file path");
    fs::path current;
    for (const auto& part : fs::absolute(path)) {
        if (part == "..") throw std::invalid_argument("Parent components not permitted");
        current /= part;
        if (!fs::is_symlink(current)) continue;
#ifdef __APPLE__
        if (current == "/tmp" || current == "/var") {
            auto expected = fs::path("/private") / current.filename();
            if (fs::canonical(current) == expected) continue;
        }
#endif
        throw std::invalid_argument("Symlink not permitted: " + current.filename().string());
    }
}

fs::path asset_path(const fs::path& base, const fs::path& src) {
    fs::path file = base / src;
    check_path(file);
    if (!fs::is_regular_file(file) || !fs::file_size(file))
        throw std::invalid_argument("Missing or empty asset: " + src.filename().string());
    return fs::absolute(file).lexically_normal();
}

json read_json(const fs::path& path) {
    std::ifstream in(asset_path({}, path), std::ios::binary);
    if (!in) throw std::runtime_error("Cannot read " + path.filename().string());
    return json::parse(in);
}

static void write_all(int fd, const void* source, size_t n) {
    const auto* data = static_cast<const char*>(source);
    while (n) {
        const auto done = ::write(fd, data, n);
        if (done < 0 && errno == EINTR) continue;
        if (done <= 0) throw std::system_error(errno, std::generic_category(), "write");
        data += done;
        n -= done;
    }
}

void atomic_bytes(const fs::path& path, const void* data, size_t len) {
    check_path(path);
    if (path.has_parent_path()) fs::create_directories(path.parent_path());
    auto pattern = (path.parent_path() / ".vf-XXXXXX").string();
    int fd = ::mkstemp(pattern.data());
    if (fd < 0) throw std::system_error(errno, std::generic_category(), "mkstemp");
    try {
        write_all(fd, data, len);
        const int status = ::close(fd);
        fd = -1;
        if (status < 0) throw std::system_error(errno, std::generic_category(), "close");
        fs::rename(pattern, path);
    } catch (...) {
        if (fd >= 0) ::close(fd);
        ::unlink(pattern.c_str());
        throw;
    }
}

void write_json(const fs::path& path, const json& obj) {
    const auto data = obj.dump(2) + "\n";
    atomic_bytes(path, data.data(), data.size());
}

namespace {
struct SpawnActions {
    posix_spawn_file_actions_t actions{};
    static void check(int result) {
        if (result) throw std::system_error(result, std::generic_category(), "spawn file action");
    }
    SpawnActions() { check(posix_spawn_file_actions_init(&actions)); }
    ~SpawnActions() { posix_spawn_file_actions_destroy(&actions); }
    void dup(int from, int to) {
        check(posix_spawn_file_actions_adddup2(&actions, from, to));
    }
    void devnull(int to, int flags) {
        check(posix_spawn_file_actions_addopen(&actions, to, "/dev/null", flags, 0));
    }
};

int spawn_program(const Strings& cmd, SpawnActions& actions) {
    if (cmd.empty() || cmd.front().empty()) throw std::invalid_argument("Empty command");
    std::vector<char*> args;
    args.reserve(cmd.size() + 1);
    for (auto& arg : cmd) {
        if (arg.find('\0') != std::string::npos)
            throw std::invalid_argument("Invalid character in argument");
        args.push_back(const_cast<char*>(arg.c_str()));
    }
    args.push_back(nullptr);
    pid_t pid = -1;
    int result = posix_spawnp(&pid, args[0], &actions.actions, nullptr, args.data(), environ);
    if (result) throw std::system_error(result, std::generic_category(), cmd[0]);
    return pid;
}

int join_process(pid_t pid) {
    int status = 0;
    while (::waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -1;
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : -1;
}

std::mutex spawn_mutex;
}

Pipe::Pipe(const Strings& cmd, const std::string& mode) {
    const bool reading = mode == "r";
    if (!reading && mode != "w") throw std::invalid_argument("Expected pipe mode r or w");
    std::lock_guard lock(spawn_mutex);
    int fds[2];
    if (::pipe(fds) != 0) throw std::system_error(errno, std::generic_category(), "pipe");
    try {
        for (auto& fd : fds) {
            if (fd <= STDERR_FILENO) {
                int moved = ::fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
                if (moved < 0) throw std::system_error(errno, std::generic_category(), "dup");
                ::close(fd);
                fd = moved;
            }
            if (::fcntl(fd, F_SETFD, FD_CLOEXEC) < 0)
                throw std::system_error(errno, std::generic_category(), "fcntl");
        }
        SpawnActions actions;
        if (reading) {
            actions.dup(fds[1], STDOUT_FILENO);
            actions.devnull(STDIN_FILENO, O_RDONLY);
        } else {
            actions.dup(fds[0], STDIN_FILENO);
            actions.devnull(STDOUT_FILENO, O_WRONLY);
        }
        pid_ = spawn_program(cmd, actions);
        fd_ = fds[reading ? 0 : 1];
        ::close(fds[reading ? 1 : 0]);
    } catch (...) {
        ::close(fds[0]);
        ::close(fds[1]);
        throw;
    }
}

Pipe::~Pipe() { close(); }

size_t Pipe::read(void* data, size_t size) {
    size_t total = 0;
    while (total < size) {
        const auto got = ::read(fd_, static_cast<char*>(data) + total, size - total);
        if (got < 0 && errno == EINTR) continue;
        if (got < 0) throw std::system_error(errno, std::generic_category(), "read");
        if (!got) break;
        total += got;
    }
    return total;
}

void Pipe::write(const void* data, size_t size) { write_all(fd_, data, size); }

int Pipe::close() {
    if (fd_ != -1) {
        ::close(fd_);
        fd_ = -1;
    }
    if (pid_ > 0) {
        status_ = join_process(pid_);
        pid_ = -1;
    }
    return status_;
}

int run(const Strings& cmd) {
    pid_t pid;
    {
        std::lock_guard lock(spawn_mutex);
        SpawnActions actions;
        actions.devnull(STDIN_FILENO, O_RDONLY);
        actions.devnull(STDOUT_FILENO, O_WRONLY);
        pid = spawn_program(cmd, actions);
    }
    return join_process(pid);
}

std::string capture(const Strings& cmd) {
    Pipe pipe(cmd, "r");
    std::string result;
    std::array<char, 65536> buf;
    while (size_t n = pipe.read(buf.data(), buf.size())) {
        result.append(buf.data(), n);
        if (result.size() > (256ull << 20))
            throw std::runtime_error("Child output exceeds limit");
    }
    if (int code = pipe.close())
        throw std::runtime_error(cmd.front() + " exit " + std::to_string(code));
    return result;
}

static double media_number(const json& value, std::string_view field) {
    auto it = value.find(field);
    if (it == value.end()) return 0;
    if (it->is_number()) return it->get<double>();
    if (!it->is_string()) return 0;
    const auto& s = it->get_ref<const std::string&>();
    if (s == "N/A" || s.empty()) return 0;
    auto split = s.find('/');
    auto numerator = std::stod(s.substr(0, split));
    auto denominator = split == std::string::npos ? 1 : std::stod(s.substr(split + 1));
    if (denominator == 0) return 0;
    auto result = numerator / denominator;
    return std::isfinite(result) ? result : 0;
}

VideoInfo probe(const fs::path& video) {
    const auto path = asset_path({}, video);
    auto data = json::parse(capture({"ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries",
        "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration,nb_frames:stream_side_data=rotation:format=duration",
        "-of", "json", path.string()}));
    VideoInfo v;
    for (const auto& stream : data.at("streams")) {
        auto type = stream.value("codec_type", "");
        if (type == "audio" && !v.audio) {
            v.audio = true;
            v.audio_duration = media_number(stream, "duration");
        }
        if (type != "video" || v.width) continue;
        v.width = stream.at("width");
        v.height = stream.at("height");
        for (const auto& side : stream.value("side_data_list", json::array())) {
            if (std::abs(side.value("rotation", 0) % 180) == 90)
                std::swap(v.width, v.height);
        }
        if (int64_t(v.width) * v.height > 268435456 || v.width <= 0 || v.height <= 0)
            throw std::invalid_argument("Invalid video dimensions");
        v.fps = media_number(stream, "avg_frame_rate");
        if (v.fps <= 0) v.fps = media_number(stream, "r_frame_rate");
        v.duration = media_number(stream, "duration");
        v.frames = static_cast<int64_t>(media_number(stream, "nb_frames"));
    }
    if (!v.width) throw std::invalid_argument("Expected video stream");
    if (v.duration <= 0) v.duration = media_number(data.value("format", json::object()), "duration");
    return v;
}
}
