<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img alt="Video Unleashed logo" src="assets/logo-light.svg" width="148">
</picture>

# VIDEO UNLEASHED

### AI 네이티브 영상 제작 엔진

**더 강력한 도구. 더 적은 지시. 더 뛰어난 지능.**

조사 · 연출 · 렌더링 · 평가 · 반복 개선

[![C++20](https://img.shields.io/badge/C%2B%2B-20-00599C?style=flat-square&logo=cplusplus)](cpp/)
[![Blend2D](https://img.shields.io/badge/Renderer-Blend2D-222222?style=flat-square)](https://blend2d.com/)
[![Node 24](https://img.shields.io/badge/Node.js-24-339933?style=flat-square&logo=nodedotjs)](ts/)
[![npm dependencies](https://img.shields.io/badge/npm%20dependencies-0-2ea44f?style=flat-square)](package.json)
[![MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[English](README.md) · **한국어**

[빠른 시작](#빠른-시작) · [청사진](BLUEPRINT.md) · [철학·구현 점검](MODEL_LIBERATION_AUDIT.md) · [아키텍처](#아키텍처) · [벤치마크](#벤치마크) · [에이전트 스킬](skill/SKILL.md) · [평가](#하네스-평가)

</div>

<table>
<tr>
<td align="center" width="50%"><img src="skill/references/fewshots/good_boxless_subs.png" alt="박스 없는 자막과 명확한 시각적 초점" width="100%"/><br/><sub>에디토리얼 오프닝 · 하나의 시각적 초점</sub></td>
<td align="center" width="50%"><img src="skill/references/fewshots/good_editorial_bars.png" alt="막대와 픽토그램을 활용한 데이터 비교" width="100%"/><br/><sub>데이터 스토리텔링 · 직관적인 시각적 비교</sub></td>
</tr>
</table>

<div align="center">
<sub>맥락 기반 Good/Bad 레퍼런스 라이브러리의 영상 연출 예시.</sub>
</div>

## 모델에게 영상 편집을 가르치지 마라. 엔진을 쥐여줘라.

에이전트 기반 영상 제작의 상당 부분은 **렌더링 전후**에 이루어집니다. 적절한 영상 소스를 찾고, 레퍼런스를 분석하고, 내레이션에 모션을 맞추고, 초안을 검토하고, 결함을 발견해 다시 수정해야 합니다.

**video-unleashed**는 이러한 제작 루프를 중심으로 설계된 오픈소스 툴킷입니다. 멀티모달 코딩 에이전트에게 네이티브 영상 도구, 프로그래밍 가능한 VFX 엔진, 맥락이 담긴 시각적 사례, 측정 가능한 피드백을 제공합니다.

우리는 이 접근을 **Model Liberation(모델 해방)**이라고 부릅니다. 수백 줄의 지시로 모델을 가두는 대신, 능력은 도구에, 미감은 사례에, 검증은 하네스에 담습니다.

[에이전트 스킬](skill/SKILL.md)의 핵심 지침은 단 **5줄**입니다.

| **3.13배** | **6.68배** | **250.3 fps** | **npm 의존성 0개** |
| :---: | :---: | :---: | :---: |
| 전체 렌더링 속도 향상 | 모션 피팅 속도 향상 | 네이티브 순수 렌더링 처리량 | 네이티브 TypeScript 제어 계층 |

<sub>Apple M1 Pro, 720p30 환경에서 이 프로젝트의 기존 Python 엔진과 비교한 수치입니다. [상세 측정 방법](cpp/BENCHMARK.md)을 참고하세요.</sub>

## 무엇이 다른가?

| 핵심 기능 | 에이전트가 할 수 있는 일 |
| --- | --- |
| **레퍼런스 기반 연출** | 유튜브 클립을 살펴보고 컷, 프레임 끊김, 움직임의 궤적과 이징 곡선을 측정합니다. 감으로 효과를 추측하지 않아도 됩니다. |
| **프로그래밍 가능한 네이티브 VFX** | 새로운 C++20 효과를 직접 작성하고, 네이티브 플러그인으로 컴파일·검증·재사용합니다. 기본 프리셋 6종은 한계가 아니라 출발점입니다. |
| **빠른 반복 개선** | 타임라인을 시뮬레이션하고 저해상도 초안과 키프레임 시트를 생성하며, 프리뷰 캐시로 변경되지 않은 컷을 재사용합니다. |
| **보고 듣는 능력** | 시간축을 맞춘 음성과 프레임 시트를 검토하고, 정지·깜빡임·플래시·검은 구간을 측정해 기술적 실패와 맥락에 따라 판단할 항목을 구분합니다. |
| **맥락 기반 시각적 판단** | 내레이션, 장면 상황, 디자인 근거가 함께 기록된 좋은 사례와 나쁜 사례를 찾아 연출에 활용합니다. |
| **측정 가능한 개선** | 스킬 적용 전후 성공률, 실행 시간, 토큰, 도구 호출, shimmer, 블라인드 시각적 A/B 평가를 비교합니다. |

## 아키텍처

~~~mermaid
flowchart TD
    A["멀티모달 에이전트"] --> B["조사 · 소스 탐색 · 레퍼런스 측정"]
    B --> C["내레이션 · 영상 연출 · 타임라인"]
    C --> D["Plan · sim · twin"]
    D --> E["C++20 / Blend2D 렌더링"]
    E --> F["FFmpeg · MP4"]
    E --> K["무손실 프레임 · ROI"]
    F --> G["QA · 프레임 시트 · 음성 검토"]
    K --> G
    G -->|수정 및 재렌더링| C
    H["맥락 기반 Good / Bad 사례"] --> C
    I["C++20 네이티브 VFX 플러그인"] --> E
    G --> J["평가 · 벤치마크 · 블라인드 A/B"]
~~~

렌더링 경로에는 브라우저가 필요하지 않습니다. 제어 계층도 가볍게 유지합니다.

| 계층 | 구현 | 역할 |
| --- | --- | --- |
| 네이티브 코어 | [C++20 + Blend2D](cpp/) | SIMD/JIT 래스터화, 렌더링, 모션 분석, QA, 누끼, 시트, 캐시 프리뷰 및 FFmpeg 하드웨어/소프트웨어 인코딩 |
| 제어 계층 | [Node 24 TypeScript](ts/) | CLI, 리서치, 소스 탐색, 미디어 준비, 내레이션, 타임라인 계획, 시뮬레이션, 평가. npm 패키지와 TypeScript 빌드 단계 없음 |
| 선택적 ML | [Python 어댑터](py_adapters/) | faster-whisper 음성 인식과 rembg 신경망 기반 매팅. 네이티브 렌더링·QA·분석 경로에는 Python이 필요하지 않음 |

[청사진](BLUEPRINT.md)은 창작, 관찰·수정, 평가의 세 루프를 연결합니다. 출력 규격은 제작 의도에 맞추고, 축소 프리뷰로 반복 비용을 낮춥니다. `vf sim` 점수는 기술적 사전 점검을 나타내며, 장면 구성과 선언된 효과음 시간은 중립적인 측정값으로 제공합니다. 장면 길이·종류·무음에 미감 점수를 부과하지 않습니다.

## 네이티브 VFX — 필요한 효과를 직접 만들어라

기존에 없는 효과가 필요하면 모델이 맞춤형 `part.cpp`를 직접 작성할 수 있습니다. 툴킷이 소스를 컴파일하고 해시를 확인한 뒤, 독립적인 정방향·역방향 실행으로 프레임을 검증하고 재사용할 수 있도록 등록합니다.

| 방송 오프닝 | 헤드라인 | 픽토그램 |
| :---: | :---: | :---: |
| ![방송 오프닝](presets/cpp/tv_open/preview.jpg) | ![헤드라인](presets/cpp/headline_x/preview.jpg) | ![픽토그램](presets/cpp/picto/preview.jpg) |
| **레드 라벨** | **인용문 라인** | **브러시 타이틀** |
| ![레드 라벨](presets/cpp/red_label/preview.jpg) | ![인용문 라인](presets/cpp/quote_line/preview.jpg) | ![브러시 타이틀](presets/cpp/brush_title/preview.jpg) |

기본 프리셋 6종 측정 결과:

- **0.077~0.123초** — 신규 컴파일.
- **0.028~0.032초** — 캐시가 있는 상태에서 재등록.
- **0.442~0.499초** — 해당 콜드 캐시 측정에서 검증 및 레지스트리 반영까지 포함한 최초 등록.

[플러그인 ABI](cpp/include/vf_plugin.hpp), [기본 프리셋](presets/cpp/index.json), [등록 구현](cpp/src/presets.cpp)을 참고하세요.

> 네이티브 플러그인은 실행 가능한 코드이며 샌드박스가 아닙니다. SHA-256 핀을 신뢰하기 전에 소스를 검토하세요. 결정론 검사는 일부 프레임을 표본으로 검사하며 모든 입력에 대한 동작을 보장하지 않습니다.

## 벤치마크

**동일 입력. 동일 머신. 네이티브 C++20 vs 기존 Python.**

| 작업 | Python | C++20 | 속도 향상 | 최대 RSS 절감 |
| --- | ---: | ---: | ---: | ---: |
| 렌더링 (3초, 720p30) | 1.875초 | **0.599초** | **3.13배** | 61.4% |
| 품질 검사(QA) | 0.586초 | **0.154초** | **3.81배** | 71.0% |
| 컷시트 분석 | 0.503초 | **0.120초** | **4.18배** | 44.6% |
| 프레임 끊김 분석 | 0.553초 | **0.133초** | **4.17배** | 47.1% |
| 모션 피팅 | 1.392초 | **0.209초** | **6.68배** | 39.8% |

~~~text
모션 피팅   ████████████████████  6.68×
컷시트      █████████████         4.18×
끊김 분석   ████████████          4.17×
품질 검사   ███████████           3.81×
렌더링      █████████             3.13×
~~~

Apple M1 Pro / 16 GiB / macOS arm64 · 작업별 6회 쌍체 측정(총 60회 실행) · 프로세스 시작부터 종료까지 걸린 시간의 중앙값.

순수 렌더링 처리량은 **76.1fps에서 250.3fps로 증가**했고, 전체 렌더링의 최대 RSS는 532.7MiB에서 205.5MiB로 감소했습니다.

[**전체 벤치마크, 측정 원본, 검증 테스트 및 재현 명령 보기 →**](cpp/BENCHMARK.md)

<sub>짧은 합성 워크로드의 측정값이며 장편 영상 처리량을 예측하는 수치가 아닙니다. Remotion, HyperFrames 등 외부 엔진이 아니라 이 프로젝트의 기존 Python 코어와 비교했습니다. 동일 프로젝트 입력을 사용했더라도 래스터라이저 간 픽셀 단위 동일성이 보장되지는 않습니다.</sub>

## 빠른 시작

**필수 환경:** Node.js 24+, C++20 컴파일러, CMake, libx264를 지원하는 FFmpeg/ffprobe, 네이티브 플러그인 컴파일용 clang++. 로컬 TTS 데모에는 macOS의 `say` 또는 Linux의 `espeak-ng`/`espeak`가 필요합니다.

npm install은 필요하지 않습니다. 로컬 워크플로에는 필수 API 키가 없습니다. 첫 빌드 시 CMake가 네이티브 의존성을 가져옵니다.

~~~bash
git clone https://github.com/moneycode11101-svg/video-unleashed.git
cd video-unleashed
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release
cmake --build cpp/build -j
./bin/vf doctor
~~~

### 에이전트에게 툴킷 제공하기

로컬 도구를 실행할 수 있는 멀티모달 코딩 에이전트에게 [`skill/SKILL.md`](skill/SKILL.md)와 대본 또는 `voice.wav`를 제공하세요. 예를 들면:

> skill/SKILL.md를 읽어. 내 대본으로 내레이션이 들어간 에디토리얼 설명 영상을 제작해줘. 적절한 시각 자료를 탐색하고 필요한 경우 레퍼런스 모션을 측정해. 타임라인 미리보기를 확인하고 렌더링한 뒤, 음성과 프레임 및 QA 관찰 결과를 함께 검토하고 납품 요구 사항에 어긋난 부분을 수정해서 전달해줘.

### 로컬에서 영상 제작 전체 과정 실행하기

~~~bash
mkdir -p job
printf 'Watch the shapes move.\nFollow the colors.\n' > job/script.txt
./bin/vf tts job/script.txt --engine local --out job
ffmpeg -v error -f lavfi -i 'testsrc2=s=1280x720:r=30:d=6' -c:v libx264 job/motion.mp4
printf 'start\ttype\tsrc\tproject\n0\tvideo\tmotion.mp4\t{"bg_mode":"editorial"}\n' > job/shots.tsv

./bin/vf plan job
./bin/vf sim job/project.json
./bin/vf twin job/project.json --out job/preview --scale 0.333
./bin/vf twin job/project.json --out job/preview --scale 0.333 --keyframes job/preview.jpg
./bin/vf render --project job/project.json --out job/out --workers 2
./bin/vf qa --video job/out/final.mp4 --project job/project.json --out job/out/qa
./bin/vf inspect job/out/final.mp4 --out job/review-01 --levels
~~~

`job/preview/final.mp4`, `job/preview.jpg`, `job/out/final.mp4`, QA 출력과 `job/review-01/INDEX.md`를 확인하세요. `twin --keyframes`는 지정한 축척의 시트를 만들며, 별도 호출이 프리뷰 영상을 만듭니다. 선택적 외부 서비스 설정은 [`.env.example`](.env.example)를 참고하세요.

### 원하는 프레임과 영역 검사하기

`vf frames`는 렌더링과 같은 합성기로 영상 인코딩 전의 RGB 픽셀을 무손실 PNG로 저장하며, 오디오는 믹싱하지 않습니다. 투명도는 검은 배경에 합성됩니다(`pixel_format: rgb24`, `alpha: flattened_on_black`).

~~~bash
./bin/vf frames --project job/project.json --frames 0,30,89 \
  --roi 100,120,640,360 --out job/inspect
~~~

프레임 번호는 0부터 시작합니다. 중복 없이 최대 4096개를 쉼표로 구분하면 프레임 순서대로 결과를 저장합니다. `--roi`를 생략하면 전체 프레임을 추출하고, `(0, 1]` 범위의 `--scale`로 캔버스를 줄일 수 있습니다. ROI 좌표는 축소된 캔버스를 기준으로 합니다. 프리셋에는 `render`와 같은 `--presets-dir`, `--trust-preset NAME=SHA256` 옵션을 사용합니다.

`job/inspect/frames.json`(`vf-frames@1`)에 기록된 PNG 경로를 여세요. 캔버스 크기, ROI, 타임스탬프, 픽셀 해시 `rgb_sha256`도 기록됩니다. 실행마다 별도의 `frames-<unique>` 디렉터리를 만들고, 추출에 성공하면 매니페스트를 원자적으로 교체합니다. 이전 결과는 그대로 남습니다. ROI는 전체 프레임을 합성한 후 잘라내며, 소스 영상의 중간 프레임을 디코딩할 수도 있습니다.

### 리서치부터 관찰까지 하나의 CLI

```bash
./bin/vf research collect "주제와 1차 출처" --out job/research --read 2
./bin/vf inspect job/out/final.mp4 --from 3 --to 8 --out job/review-02 --levels
```

`research`는 검색 응답과 명시적으로 요청한 원문을 URL·해시와 함께 보존합니다. `inspect`는 실제 디코딩 시각을 기록한 프레임·시트, 선택적 WAV, 정량 음량 측정을 한 폴더에 만듭니다. 현재 모델이 이 근거를 직접 보고 다음 편집을 결정합니다. 소재 선택부터 음성·타임라인·관찰까지의 연결과 의존성은 [통합 툴킷 안내](TOOLKIT.md)에 정리했습니다.

## 전체 도구 목록

| 제작 단계 | CLI / 도구 | 결과물 및 검증 자료 |
| --- | --- | --- |
| 리서치 | `vf research web\|read\|collect\|yt-transcript\|yt-clip\|yt-frames` | 검색 발췌, 보존한 원문, 시간 정보가 있는 자막, 클립, 프레임 시트 |
| 소스 탐색 및 준비 | `vf scout`, `vf library` | 번호가 매겨진 콘택트 시트, 출처, SHA-256으로 관리되는 에셋 |
| 레퍼런스 측정 | `vf analyze cutsheet\|stutter\|motion` | 컷 경계, 실효 fps, 모션 궤적, 이징 피팅 |
| 음성 및 타이밍 | `vf tts`, `vf transcribe` | 내레이션 WAV, 단어 및 문장 타임스탬프 |
| 에셋 가공 | `vf cutout diff\|key\|rembg\|generate` | 투명 이미지, 크로마키, 선택적 신경망 매팅 및 이미지 생성 |
| 계획 및 프리뷰 | `vf plan`, `vf sim`, `vf twin` | 시간 정보가 있는 프로젝트 JSON, 경고, 캐시된 초안 및 키프레임 |
| 제작 및 렌더링 | `vf register-preset`, `vf render` | 검증된 네이티브 플러그인, 프레임 렌더링, 인코딩된 MP4 |
| 픽셀 검사 | `vf frames` | 무손실 RGB PNG, ROI 추출, 타임스탬프, 픽셀 해시 |
| 관찰 및 검수 | `vf inspect`, `vf qa` | 실제 시각이 기록된 프레임·음성, 선택적 음량 측정, 기술적 결함 리포트 |
| 환경 점검 | `vf doctor` | 작업별 로컬 의존성; 외부 서비스 호출 없음 |
| 사례 활용 | [Few-shot 카탈로그](skill/references/fewshots/catalog.json) | 맥락이 담긴 Good/Bad 사례 |
| 평가 | [Runner](skill/scripts/runner.ts), [Grader](skill/scripts/grade_run.ts), [Benchmark](skill/scripts/benchmark.ts) | 실행 시간, 토큰 사용량, 성공률, 블라인드 A/B 리뷰 |

## 시각적 판단은 규칙의 벽이 아니라 맥락에서 배운다

스크린샷 하나만으로는 연출 의도를 알기 어렵습니다. [Few-shot 카탈로그](skill/references/fewshots/catalog.json)는 이미지마다 상황·참고할 판단·해석의 한계를 연결합니다. [사례 안내](skill/references/fewshots/GUIDE.md)는 초점 대비, 정량 정보의 배치, 질감 진단이라는 세 경우와 각 판단이 적용되지 않는 조건을 설명합니다. 정지 그림에 적힌 수치는 설명용 표기이며, 벤치마크 결과나 실제 시간축 측정값이 아닙니다.

| GOOD · 하나의 시각적 메시지 | BAD · 시선을 분산시키는 패널 |
| :---: | :---: |
| ![좋은 에디토리얼 오프닝](skill/references/fewshots/good_boxless_subs.png) | ![복잡한 대시보드 스타일](skill/references/fewshots/bad_saas_slop.png) |
| **배치 참고 · 막대와 픽토그램** | **진단용 그림 · GOOD / BAD 영역 구분** |
| ![설명용 막대와 픽토그램 배치](skill/references/fewshots/good_editorial_bars.png) | ![좋은 영역과 나쁜 영역을 함께 표시한 정지 질감 진단 그림](skill/references/fewshots/bad_shimmer_boil.png) |

에이전트는 현재 장면과 관련된 사례를 찾아 장단점을 이해하고 연출을 결정합니다. 기술적 QA는 시각적 판단을 보완하는 도구이지, 이를 대체하지는 않습니다.

## 하네스 평가

Anthropic의 [skill-creator](https://github.com/anthropics/skills/tree/main/skills/skill-creator)에서 영감을 받은 평가 하네스를 통해 스킬 개선 효과를 측정할 수 있습니다.

- [**Evals**](skill/evals/evals.json): 독립적으로 실행할 수 있는 영상 제작 과제와 검증 가능한 기대 조건.
- [**Runner**](skill/scripts/runner.ts): 실행 시간, 토큰 및 도구 호출 기록(`--timing-out` 사용).
- [**Grader**](skill/scripts/grade_run.ts): `grading.json`에 기대 조건별 검증 근거 기록.
- [**Benchmark**](skill/scripts/benchmark.ts): `benchmark.json`과 `benchmark.md`에 결과 집계 및 별도 검토용 무작위 순서의 시각적 비교 시트 생성.

스킬 적용 및 미적용 실행 결과를 모두 준비한 후:

~~~bash
root=runs/iteration-1
for run in "$root"/eval-1/{with_skill,without_skill}/run-*; do
  node skill/scripts/grade_run.ts --run-dir "$run" --eval-id 1 || [ "$?" = 2 ] || exit 1
done

node skill/scripts/benchmark.ts aggregate "$root"
node skill/scripts/benchmark.ts blind "$root"/eval-1/{with_skill,without_skill}/run-1/out/final.mp4 --out "$root/blind"
~~~

자동 채점은 기술적 요구 사항을 측정합니다. 영상 연출 자체의 품질은 별도의 블라인드 리뷰로 판단하도록 설계했습니다. 이 저장소는 평가 도구를 제공하며, 외부 리더보드 결과나 실측된 모델 품질 향상 수치를 공개한 것은 아닙니다.

기본 QA는 정지 화면·반복 프레임·깜빡임·플래시·검은 구간·오디오 없음 등을 `review_findings`에 남깁니다. 엄격한 납품 조건은 `--fail-on`으로 지정하며, 프로젝트에 음성·BGM·효과음이 선언되어 있으면 오디오가 필요합니다. `PASS`는 기술적 조건과 명시한 요구 사항의 통과를 뜻하고, 연출 평가는 미평가 상태로 남습니다. 입력 영상·프로젝트와 대표 컷 시트의 해시를 확인하므로, 파일 날짜만으로 예전 결과나 바꿔 끼운 이미지를 채점에 사용할 수 없습니다.

벤치마크는 모든 실행의 기술 통계를 보존하되, 같은 과제·실행 번호의 짝에서 모델·effort·출력 규격·검사 항목·실효 QA 정책이 일치할 때만 차이를 계산합니다. 지표마다 양쪽에 측정값이 있는 짝의 수와 제외 이유를 표시합니다. 동일한 프롬프트·소재·예산 및 실제 창작 품질 개선은 별도 통제 실험이 필요합니다. [철학·구현 점검 보고서](MODEL_LIBERATION_AUDIT.md)에 이번 수정, 실측 범위, 남은 최적화와 아직 입증되지 않은 가설을 정리했습니다.

채점 결과에는 목표 규격과 그 출처를 기록합니다. 명시한 옵션, 고정된 평가 과제의 목표, 일반 실행의 프로젝트 선언 순서로 적용합니다. 네이티브 프리셋 조건은 코드를 실행하지 않고 `part.cpp`와 등록 기록의 샘플 검증·해시 근거를 확인합니다. 기록된 샘플 검증이 모든 입력의 결정성을 증명하지는 않습니다. 과제별 창작 평가 항목은 실제 검토 근거가 들어오기 전까지 미평가 상태로 남습니다.

블라인드 비교는 각 영상의 전체 길이에 걸쳐 제한된 수의 프레임을 뽑고, 샘플 시간과 빈 판정란이 있는 익명 `review.json`을 만듭니다. 검토자에게는 `review.json`과 두 후보 폴더를 제공하고, 판단을 기록할 때까지 `blind_key.json`을 숨겨두세요. 시트와 함께 전체 영상·음성을 검토하세요.

## 테스트 및 선택적 연동

~~~bash
ctest --test-dir cpp/build --output-on-failure
npm test
~~~

- Wikimedia Commons(사진), Openverse(효과음), Iconify(아이콘)는 API 키 없이 사용할 수 있습니다. 사용 목적에 맞는 에셋 라이선스를 확인하세요.
- 선택적 Python 어댑터: 음성 인식용 `faster-whisper`, 신경망 매팅용 `rembg`.
- `vf doctor`는 작업별 로컬 도구 환경을 점검하며, [`.env.example`](.env.example)는 선택적 서비스 설정을 안내합니다.

---

<div align="center">

**Model Liberation · 모델 해방**

도구는 더 강력하게. 피드백은 더 명확하게. 모델에게는 생각할 자유를.

[MIT 라이선스](LICENSE) · [에이전트 스킬](skill/SKILL.md) · [벤치마크 방법론](cpp/BENCHMARK.md)

</div>
