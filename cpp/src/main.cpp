#include "vf.hpp"
#include <csignal>
#include <set>
#include <sstream>

namespace vf {
#ifdef VF_BGM_BENCHMARK
int benchmark_bgm(const Args&);
#endif
namespace {
struct Command {
    int (*invoke)(const Args&);
    size_t operands;
    std::string_view syntax;
};

const std::map<std::string, Command> commands{
#ifdef VF_BGM_BENCHMARK
    {"benchmark-bgm", {benchmark_bgm, 0, "--project FILE --out FILE [--movie FILE]"}},
#endif
    {"render", {render, 0, "--project FILE --out DIR [--presets-dir DIR] [--fonts DIR] [--trust-preset NAME=SHA256 ...] [--encoder auto|h264_videotoolbox|h264_nvenc|libx264] [--workers N]"}},
    {"frames", {frames, 0, "--project FILE --frames N,N,... --out DIR [--roi X,Y,W,H] [--scale FACTOR] [--presets-dir DIR] [--fonts DIR] [--trust-preset NAME=SHA256 ...] [--workers N]"}},
    {"register-preset", {register_preset, 0, "--name NAME --part FILE --trust-sha256 SHA256 [--meta FILE] [--props FILE] [--presets-dir DIR]"}},
    {"qa", {qa, 0, "[VIDEO] [--video FILE] [--project FILE] --out DIR [--motion-strips N] [--motion-dir DIR] [--fonts DIR] [--fail-on CODE,CODE]"}},
    {"analyze cutsheet", {analyze, 2, "VIDEO --out DIR [--every SECONDS] [--threshold FRACTION] [--json]"}},
    {"analyze stutter", {analyze, 2, "VIDEO [--from SECONDS] [--to SECONDS] [--roi X,Y,W,H] [--json]"}},
    {"analyze motion", {analyze, 2, "VIDEO --from FRAME --to FRAME --mode luma|edge|color [--roi X,Y,W,H] [--rgb R,G,B] [--tol N] [--fit] [--json]"}},
    {"cutout diff", {cutout, 3, "WITH WITHOUT --out PNG [--threshold N] [--crop]"}},
    {"cutout key", {cutout, 2, "INPUT --out PNG [--color auto|#RRGGBB] [--tolerance N] [--feather N] [--crop]"}},
    {"twin", {twin, 1, "PROJECT --out DIR [--scale FACTOR] [--keyframes JPEG] [--cache-dir DIR] [--presets-dir DIR] [--fonts DIR] [--encoder auto|h264_videotoolbox|h264_nvenc|libx264] [--trust-preset NAME=SHA256 ...] [--workers N]"}},
    {"sheet", {sheet, 0, "--manifest FILE --out JPEG [--cols N]"}}
};

void usage(std::string_view prefix = {}) {
    for (const auto& [name, command] : commands) {
        if (prefix.empty() || name == prefix || name.starts_with(std::string(prefix) + " "))
            std::cout << "vf-core " << name << ' ' << command.syntax << '\n';
    }
    if (prefix == "qa")
        std::cout << "PASS covers technical validity and explicit expectations; editorial review remains pending.\n"
                     "--fail-on promotes named review findings: static_hold,repeated_holds,shimmer_flicker,flash,black_ratio,no_audio_stream\n";
}

Args parse(int argc, char** argv) {
    static const std::set<std::string> flags{"fit", "crop", "json", "help"};
    Args args;
    bool options = true;
    for (int i = 2; i < argc; ++i) {
        std::string token(argv[i]);
        if (options && token == "--") { options = false; continue; }
        if (options && token == "-h") token = "--help";
        if (!options || !token.starts_with("--")) {
            args.pos.push_back(std::move(token));
            continue;
        }
        auto equals = token.find('=');
        auto key = token.substr(2, equals == std::string::npos ? equals : equals - 2);
        if (key.empty() || (args.has(key) && key != "trust-preset"))
            throw std::invalid_argument("Invalid or duplicate option --" + key);
        std::string value;
        if (flags.contains(key)) {
            if (equals != std::string::npos) throw std::invalid_argument("Unexpected argument for --" + key);
            value = "true";
        } else if (equals != std::string::npos) {
            value = token.substr(equals + 1);
        } else {
            if (i + 1 == argc || std::string_view(argv[i + 1]).starts_with("--"))
                throw std::invalid_argument("Missing argument for --" + key);
            value = argv[++i];
        }
        if (value.empty() || key.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") != std::string::npos)
            throw std::invalid_argument("Invalid option --" + key);
        args.opts[key].push_back(std::move(value));
        while (key == "trust-preset" && i + 1 < argc) {
            const std::string_view next(argv[i + 1]);
            if (next.starts_with("--") || next.find('=') == next.npos) break;
            args.opts[key].emplace_back(argv[++i]);
        }
    }
    return args;
}

int dispatch(int argc, char** argv) {
    if (argc < 2 || std::string_view(argv[1]) == "-h" || std::string_view(argv[1]) == "--help") {
        usage();
        return argc < 2 ? 1 : 0;
    }
    auto args = parse(argc, argv);
    std::string verb(argv[1]);
    if ((verb == "analyze" || verb == "cutout") && !args.pos.empty()) verb += ' ' + args.pos.front();
    if (args.has("help") && (commands.contains(verb) || verb == "analyze" || verb == "cutout")) {
        usage(verb);
        return 0;
    }
    auto it = commands.find(verb);
    if (it == commands.end()) throw std::invalid_argument("Unknown or incomplete command: " + verb);
    const auto& cmd = it->second;
    // QA historically accepts either a positional input or --video.
    if (verb == "qa") {
        if (args.pos.size() > 1 || (args.pos.empty() && !args.has("video")))
            throw std::invalid_argument("Usage: vf-core " + verb + " " + std::string(cmd.syntax));
    } else if (args.pos.size() != cmd.operands) {
        throw std::invalid_argument("Usage: vf-core " + verb + " " + std::string(cmd.syntax));
    }
    for (auto& [key, values] : args.opts) {
        auto flag = "--" + key;
        auto i = cmd.syntax.find(flag);
        if (i == std::string_view::npos ||
            (i + flag.size() < cmd.syntax.size() &&
             cmd.syntax[i + flag.size()] != ' ' && cmd.syntax[i + flag.size()] != ']'))
            throw std::invalid_argument("Unsupported option for " + verb + ": " + flag);
    }
    return cmd.invoke(args);
}
}
}

int main(int argc, char** argv) {
    std::signal(SIGPIPE, SIG_IGN);
    try {
        return vf::dispatch(argc, argv);
    } catch (const std::exception& error) {
        std::cerr << "vf-core: " << error.what() << '\n';
    } catch (...) {
        std::cerr << "vf-core: unhandled native error\n";
    }
    return 1;
}
