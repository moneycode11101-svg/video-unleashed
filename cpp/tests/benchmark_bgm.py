#!/usr/bin/env python3
"""Duration scaling of the production BGM path; fixture/validation outside timer."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import statistics
import subprocess
import time
import wave

import numpy as np
import psutil

RATE = 48000
BLOCK = 65536
DURATIONS = (3, 60, 300, 737)
MAX_ERROR = 2e-6  # absolute full-scale float PCM error, no AAC involved


def lround(x):
    return math.floor(x + .5) if x >= 0 else math.ceil(x - .5)


def signal(first, count):
    # Nonzero, distinct, deterministic signed PCM16 channels. No resampling.
    i = np.arange(first, first + count, dtype=np.int64)
    return np.stack(((i * 137 % 25001) - 12500,
                     (i * 241 % 23003) - 11501), axis=1).astype('<i2')


def make_wav(path, frames):
    with wave.open(str(path), 'wb') as f:
        f.setnchannels(2)
        f.setsampwidth(2)
        f.setframerate(RATE)
        for start in range(0, frames, BLOCK):
            f.writeframesraw(signal(start, min(BLOCK, frames - start)).tobytes())


def make_case(root, duration, name, **overrides):
    root.mkdir(parents=True, exist_ok=False)
    total = duration * RATE
    spec = dict(src='music.wav', volume=.2, src_in=.125, loop=True,
                loop_crossfade=30., outro_fade_sec=.5,
                duck_fade_down_sec=.06, duck_fade_up_sec=.12)
    spec.update(overrides.pop('spec', {}))
    offset = lround(spec['src_in'] * RATE)
    source_frames = overrides.pop('source_frames',
                                  total if name == 'long-source' else 114000)
    assert not overrides
    make_wav(root / 'music.wav', source_frames + offset)
    # 30 fps aligned contiguous shots; repeated duck triggers, overlap of
    # adjacent ramps, cut through 65536-frame blocks, and clipped end ramp.
    cuts = (0, 8, 17, 39, 41, 43, 60, 87, 90)
    kinds = ({}, {'tag': 'pause'}, {}, {'duck_db': -26.},
             {'duck': True}, {'beat': 'twist'}, {}, {'duck_db': -3.})
    shots = []
    for base in range(0, duration * 30, 90):
        for a, b, kind in zip(cuts, cuts[1:], kinds):
            a, b = base + a, min(base + b, duration * 30)
            if a < b:
                shots.append(dict(type='blank', start=a / 30, end=b / 30, **kind))
    project = dict(schema='vf-project@1', width=1280, height=720, fps=30,
                   voice_wav=None, bgm=spec, shots=shots)
    (root / 'project.json').write_text(json.dumps(project), encoding='utf-8')
    return project, source_frames


def geometry(project, source_frames):
    spec = project['bgm']
    end = project['shots'][-1]['end']
    at = max(0., spec.get('start', spec.get('at', 0.)))
    length = lround(RATE * min(spec.get('end', end) - at,
                              spec.get('duration', end), end - at))
    frames = min(source_frames, length)
    overlap = min(lround(RATE * spec['loop_crossfade'] / 30.), frames // 2)
    written = length if spec['loop'] else frames
    return at, length, frames, overlap, written


def segments(project, at, length):
    spec = project['bgm']
    gain = np.float32(spec['volume'])
    down = lround(RATE * spec['duck_fade_down_sec'])
    up = lround(RATE * spec['duck_fade_up_sec'])
    result = []
    for s in project['shots']:
        if not (s.get('duck') or 'duck_db' in s or
                s.get('tag', s.get('beat')) in ('pause', 'twist')):
            continue
        a, b = (max(0, min(length, lround((s[key] - at) * RATE)))
                for key in ('start', 'end'))
        if a >= b:
            continue
        low = min(gain, np.float32(10 ** (s['duck_db'] / 20)
                                  if 'duck_db' in s else .001))
        result.extend(((max(0, a - down), a, gain, low),
                       (a, b, low, low),
                       (b, min(length, b + up), low, gain)))
    return gain, result


def reference_blocks(project, source_frames):
    """Independent global-index oracle; no invocation of candidate code."""
    spec = project['bgm']
    at, length, frames, overlap, written = geometry(project, source_frames)
    assert frames > 0 and length > 0
    offset = lround(spec['src_in'] * RATE)
    period = frames - overlap
    gain, segs = segments(project, at, length)
    outro = min(written, lround(spec['outro_fade_sec'] * RATE))
    for first in range(0, length, BLOCK):
        last = min(first + BLOCK, length)
        idx = np.arange(first, last, dtype=np.int64)
        # Map the output index to source index, including final partial repeat.
        def read(indices):
            i = indices + offset
            return (np.stack(((i * 137 % 25001) - 12500,
                              (i * 241 % 23003) - 11501), axis=1)
                    .astype(np.float32) / np.float32(32768))
        if spec['loop'] and frames < length:
            cycle, pos = np.divmod(idx, period)
            # A seam exists only if the previous copy ended strictly before N.
            seam = (cycle > 0) & (pos < overlap) & (cycle * period + overlap < length)
            # Last non-repeated tail may map to period+pos, not head.
            tail = (cycle > 0) & (pos < overlap) & ~seam
            music = read(np.where(tail, period + pos, pos))
            if np.any(seam):
                j = pos[seam]
                theta = (.5 * np.pi * j / (overlap - 1)
                         if overlap > 1 else np.zeros(len(j)))
                music[seam] = (read(period + j) * np.cos(theta).astype('f4')[:, None]
                               + read(j) * np.sin(theta).astype('f4')[:, None])
        else:
            music = read(idx)
            music[idx >= written] = 0
        env = np.full(last - first, gain, dtype=np.float32)
        for a, b, v0, v1 in segs:
            lo, hi = max(a, first), min(b, last)
            if hi <= lo:
                continue
            if v0 == v1:
                curve = v0
            else:
                j = np.arange(lo - a, hi - a, dtype=np.float64)
                theta = np.pi * j / (b - a - 1) if b - a > 1 else np.pi
                curve = v0 + (v1 - v0) * np.asarray(.5 - .5 * np.cos(theta), dtype='f4')
            dest = env[lo-first:hi-first]
            np.minimum(dest, curve, out=dest)
        if outro:
            base = written - outro
            lo, hi = max(first, base), min(last, written)
            if hi > lo:
                j = np.arange(lo - base, hi - base, dtype=np.float64)
                theta = .5 * np.pi * j / (outro - 1) if outro > 1 else np.full(len(j), .5 * np.pi)
                fade = np.cos(theta).astype('f4')
                fade[j == outro - 1] = 0
                env[lo-first:hi-first] *= fade
        yield music * env[:, None]


def compare_pcm(path, project, source_frames):
    _, length, _, _, _ = geometry(project, source_frames)
    if path.stat().st_size != length * 8:
        raise ValueError(f'PCM size {path.stat().st_size} != {length * 8}')
    maxerr = err2 = ref2 = 0.
    peak = 0.
    digest = hashlib.sha256()
    with path.open('rb') as f:
        for expected in reference_blocks(project, source_frames):
            data = f.read(expected.size * 4)
            digest.update(data)
            actual = np.frombuffer(data, '<f4').reshape(expected.shape)
            if not np.isfinite(actual).all():
                raise ValueError('Nonfinite PCM')
            diff = actual.astype('f8') - expected
            maxerr = max(maxerr, float(np.max(np.abs(diff))))
            err2 += float(np.sum(diff * diff))
            ref2 += float(np.sum(expected.astype('f8') ** 2))
            peak = max(peak, float(np.max(np.abs(actual))))
    return dict(frames=length, sha256=digest.hexdigest(), max_abs_error=maxerr,
                rmse=math.sqrt(err2 / (length * 2)), peak_abs=peak,
                snr_db=10 * math.log10(ref2 / err2) if err2 and ref2 else None,
                exact_oracle=err2 == 0, passed=maxerr <= MAX_ERROR)


def measure(cmd, log, interval):
    peak_tree = peak_host = 0
    samples = 0
    start = time.perf_counter()
    with log.open('wb') as stdout, log.with_suffix('.stderr').open('wb') as stderr:
        child = subprocess.Popen(cmd, stdout=stdout, stderr=stderr)
        proc = psutil.Process(child.pid)
        while True:
            try:
                family = [proc, *proc.children(recursive=True)]
                rss = 0
                for p in family:
                    try:
                        value = p.memory_info().rss
                        rss += value
                        if p.pid == child.pid:
                            peak_host = max(peak_host, value)
                    except psutil.NoSuchProcess:
                        pass
                peak_tree = max(peak_tree, rss)
                samples += 1
            except psutil.NoSuchProcess:
                pass
            code = child.poll()
            if code is not None:
                break
            # wait with timeout avoids adding a fixed 5 ms tail to short trials
            try:
                code = child.wait(timeout=interval)
                break
            except subprocess.TimeoutExpired:
                pass
    wall = time.perf_counter() - start
    result = dict(exit_code=code, wall_sec=wall, samples=samples,
                  sampled_peak_tree_mib=peak_tree / 2**20,
                  sampled_peak_host_mib=peak_host / 2**20)
    if code == 0:
        result.update(json.loads(log.read_text().strip().splitlines()[-1]))
    return result


def run_checked(cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)


def verify_movie(path, duration):
    probe = json.loads(subprocess.check_output(['ffprobe', '-v', 'error',
        '-show_streams', '-show_format', '-of', 'json', str(path)]))
    a = next(s for s in probe['streams'] if s['codec_type'] == 'audio')
    v = next(s for s in probe['streams'] if s['codec_type'] == 'video')
    ok = (a['codec_name'] == 'aac' and a['channels'] == 2 and
          int(a['sample_rate']) == RATE and v['codec_name'] == 'h264' and
          abs(float(a['duration']) - duration) <= 1024 / RATE and
          abs(float(v['duration']) - duration) <= 1 / 30 + 1e-6)
    # AAC comparison is separate from the lossless oracle. Includes loudnorm.
    decoded = path.with_suffix('.decoded.f32')
    run_checked(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', str(path),
                 '-map', '0:a:0', '-f', 'f32le', '-ac', '2', '-ar', str(RATE), str(decoded)])
    with decoded.open('rb') as f:
        digest = hashlib.file_digest(f, 'sha256').hexdigest()
    n = decoded.stat().st_size // 8
    ok = ok and abs(n - duration * RATE) <= 1024
    return dict(passed=ok, sha256=digest, decoded_frames=n,
                audio_sec=float(a['duration']), video_sec=float(v['duration'])), decoded


def compare_decoded(a, b):
    if a.stat().st_size != b.stat().st_size:
        return dict(same_length=False, passed=False)
    maximum = sq = power = 0.
    n = a.stat().st_size // 4
    with a.open('rb') as fa, b.open('rb') as fb:
        while data := fa.read(BLOCK * 8):
            x = np.frombuffer(data, '<f4').astype('f8')
            y = np.frombuffer(fb.read(len(data)), '<f4').astype('f8')
            if not np.isfinite(x).all() or not np.isfinite(y).all():
                return dict(same_length=True, passed=False)
            d = x - y
            maximum = max(maximum, float(np.max(np.abs(d))))
            sq += float(np.sum(d*d))
            power += float(np.sum(x*x))
    return dict(same_length=True, max_abs_error=maximum, rmse=math.sqrt(sq/n),
                snr_db=10*math.log10(power/sq) if sq and power else None,
                passed=maximum <= 1e-4)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--engine', action='append', required=True, metavar='LABEL=VF_CORE')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--runs', type=int, default=6)
    parser.add_argument('--duration', type=int, nargs='+', choices=DURATIONS, default=DURATIONS)
    parser.add_argument('--interval-ms', type=float, default=5.)
    parser.add_argument('--mux', action='store_true', help='also benchmark actual mux with cached silent video')
    parser.add_argument('--render', action='store_true', help='also benchmark full 720p render (slow)')
    parser.add_argument('--fonts', type=Path, help='optional font directory for --render')
    parser.add_argument('--skip-edges', action='store_true')
    parser.add_argument('--require-bitwise', action='store_true')
    args = parser.parse_args()
    if args.runs < 1 or args.interval_ms <= 0:
        parser.error('positive runs and interval required')
    engines = {}
    for item in args.engine:
        label, sep, value = item.partition('=')
        if not sep or not label or label in engines or not label.replace('-', '').replace('_', '').isalnum():
            parser.error('unique alphanumeric engine labels required')
        binary = Path(value).resolve(strict=True)
        if not binary.is_file() or not os.access(binary, os.X_OK):
            parser.error(f'not executable: {binary}')
        engines[label] = binary
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    labels = list(engines)
    trials, summary = [], []
    metadata = dict(platform=platform.platform(), cpu=platform.processor(),
                    logical_cpus=psutil.cpu_count(), memory_bytes=psutil.virtual_memory().total,
                    python=platform.python_version(), numpy=np.__version__, psutil=psutil.__version__,
                    ffmpeg=subprocess.check_output(['ffmpeg','-version'], text=True).splitlines()[0],
                    engines={k: str(v) for k,v in engines.items()}, interval_ms=args.interval_ms,
                    warmups=1, repetitions=args.runs, durations=list(args.duration),
                    max_pcm_abs_error=MAX_ERROR, command_line=os.sys.argv)
    def save():
        (out / 'trials.json').write_text(json.dumps(dict(metadata=metadata, trials=trials, summary=summary), indent=2, allow_nan=False))
    cases = [(d, name, {}) for d in args.duration for name in ('short-loop', 'long-source')]
    if not args.skip_edges:
        cases += [(3, 'no-loop', {'spec': {'loop': False}}),
                  (3, 'zero-overlap', {'spec': {'loop_crossfade': 0.}}),
                  (3, 'one-frame-overlap', {'spec': {'loop_crossfade': 30/RATE}}),
                  (3, 'capped-overlap', {'spec': {'loop_crossfade': 300.}}),
                  (3, 'exact-eof', {'source_frames': 144000}),
                  (3, 'one-past-eof', {'source_frames': 143999}),
                  (3, 'offset-and-clipped', {'spec': {'start': .3, 'duration': 2.6,
                                                     'duck_fade_down_sec': .5, 'duck_fade_up_sec': .5}}),
                  (3, 'zero-gain', {'spec': {'volume': 0.}}),
                  (3, 'one-frame-outro', {'spec': {'outro_fade_sec': 1/RATE}})]
    failed = False
    for duration, name, overrides in cases:
        case = out / f'{duration}s-{name}'
        project, frames = make_case(case, duration, name, **overrides)
        movie = case / 'silent.mp4'
        stages = ['pcm']
        if name in ('short-loop', 'long-source'):
            if args.mux:
                run_checked(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
                             'color=c=black:s=1280x720:r=30', '-t', str(duration), '-an',
                             '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', str(movie)])
                stages.append('mux')
            if args.render:
                stages.append('render')
        for stage in stages:
            reference_hash = None
            ref_decoded = None
            stage_trials = []
            for rep in range(args.runs + 1):
                # rep=0 warm-up, then reverse ordering every measured pair.
                order = labels if rep % 2 else labels[::-1]
                for label in order:
                    stem = f'{stage}-{label}-{rep}'
                    dest = case / (stem + ('.f32' if stage == 'pcm' else '.mp4'))
                    if stage == 'render':
                        renderdir = case / stem
                        cmd = [str(engines[label]), 'render', '--project', str(case/'project.json'),
                               '--out', str(renderdir), '--encoder', 'libx264', '--workers', '2']
                        if args.fonts:
                            cmd.extend(['--fonts', str(args.fonts.resolve())])
                        dest = renderdir / 'final.mp4'
                    else:
                        cmd = [str(engines[label]), 'benchmark-bgm', '--project', str(case/'project.json'), '--out', str(dest)]
                        if stage == 'mux':
                            cmd.extend(['--movie', str(movie)])
                    r = dict(duration=duration, case=name, stage=stage, engine=label, repetition=rep,
                             warmup=rep == 0, command=cmd)
                    try:
                        r.update(measure(cmd, case/(stem+'.log'), args.interval_ms/1000))
                        r['rtf'] = r['wall_sec'] / duration
                        r['realtime_multiple'] = duration / r['wall_sec']
                        if r['exit_code']:
                            raise RuntimeError(f"exit {r['exit_code']}; see {stem}.stderr")
                        if stage == 'pcm':
                            accuracy = compare_pcm(dest, project, frames)
                        else:
                            accuracy, decoded = verify_movie(dest, duration)
                            if ref_decoded is None:
                                ref_decoded = case/(stage+'-reference.f32')
                                decoded.rename(ref_decoded)
                            else:
                                accuracy['vs_reference'] = compare_decoded(ref_decoded, decoded)
                                accuracy['passed'] &= accuracy['vs_reference']['passed']
                                decoded.unlink()
                        if reference_hash is None:
                            reference_hash = accuracy['sha256']
                        accuracy['bitwise_vs_first'] = accuracy['sha256'] == reference_hash
                        if args.require_bitwise:
                            accuracy['passed'] &= accuracy['bitwise_vs_first']
                        r['accuracy'] = accuracy
                        if not accuracy['passed']:
                            failed = True
                        dest.unlink()
                    except Exception as e:
                        r['error'] = repr(e)
                        failed = True
                    trials.append(r)
                    stage_trials.append(r)
                    save()
                    print(f'{duration:3}s {name} {stage} {label} rep={rep}: '
                          f"{r.get('wall_sec', 'ERROR')} s, {r.get('sampled_peak_tree_mib', 'NA')} MiB, "
                          f"pass={r.get('accuracy', {}).get('passed', False)}", flush=True)
            for label in labels:
                rows = [r for r in stage_trials if r['engine'] == label and not r['warmup']]
                good = [r for r in rows if r.get('accuracy', {}).get('passed')]
                keys = ('wall_sec', 'rtf', 'realtime_multiple', 'sampled_peak_tree_mib',
                        'sampled_peak_host_mib', 'host_peak_mib', 'peak_rss_mb', 'stage_sec', 'mux_sec', 'render_sec')
                entry = dict(duration=duration, case=name, stage=stage, engine=label,
                             successful=len(good), expected=args.runs, complete=len(good)==args.runs)
                if entry['complete']:
                    for key in keys:
                        if all(key in r for r in good):
                            entry[key+'_median'] = statistics.median(r[key] for r in good)
                            entry[key+'_max'] = max(r[key] for r in good)
                    entry['all_bitwise_vs_first'] = all(r['accuracy']['bitwise_vs_first'] for r in good)
                    if stage == 'pcm':
                        entry['max_abs_error'] = max(r['accuracy']['max_abs_error'] for r in good)
                        entry['max_rmse'] = max(r['accuracy']['rmse'] for r in good)
                summary.append(entry)
            if ref_decoded:
                ref_decoded.unlink()
            save()
        # Keep project and logs; remove large fixtures only when explicitly
        # rerun in a new output directory. Keeping sources makes reproductions easy.
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
