cmake_minimum_required(VERSION 3.24)
project(vf_core LANGUAGES C CXX)

include(FetchContent)
find_package(Threads REQUIRED)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

function(vf_fetch name archive digest)
  set(url "https://codeload.github.com/${archive}")
  if(EXISTS "${CMAKE_CURRENT_BINARY_DIR}/${name}.tar.gz")
    set(url "${CMAKE_CURRENT_BINARY_DIR}/${name}.tar.gz")
  endif()
  FetchContent_Declare(${name}
    URL "${url}"
    URL_HASH "SHA256=${digest}"
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    ${ARGN})
endfunction()

vf_fetch(asmjit asmjit/asmjit/tar.gz/c5e044a02494a0f01c2399940b7cd50e59880d67
  8d170bc40b5c8808ef3ebfa404e15b15f94c454f1ee4f25e4c8d9e2d9ac0fea2 SOURCE_SUBDIR vf_headers_only)
vf_fetch(blend2d blend2d/blend2d/tar.gz/58ca9460b4138af6e793184682e9324e0a8053b2
  b7887f581dc1340ce4c7198a4ccc96c79fd832fe099367db065c3b9ff5dfffd8)
vf_fetch(stb nothings/stb/tar.gz/21866938dc8288aec83f31bb02e655a0d3847cd7
  53acae7521c3456309e5ca44a738819040e2c458b1a8e808d2950abbea5e146c SOURCE_SUBDIR vf_headers_only)
vf_fetch(json nlohmann/json/tar.gz/refs/tags/v3.12.0
  4b92eb0c06d10683f7447ce9406cb97cd4b453be18d7279320f7b2f025c10187 SOURCE_SUBDIR vf_headers_only)

FetchContent_MakeAvailable(asmjit stb json)
set(ASMJIT_DIR "${asmjit_SOURCE_DIR}")
set(BLEND2D_STATIC ON)
set(BLEND2D_NO_INSTALL ON)
set(BLEND2D_NO_JIT_LOGGING ON)
FetchContent_MakeAvailable(blend2d)
set_target_properties(blend2d PROPERTIES CXX_VISIBILITY_PRESET default)

configure_file(include/vf_plugin.hpp include/vf_plugin.hpp COPYONLY)

add_library(vf-common OBJECT src/common.cpp src/hash.cpp src/images.cpp)
target_compile_features(vf-common PUBLIC cxx_std_20)
target_include_directories(vf-common PUBLIC include)
target_include_directories(vf-common SYSTEM PUBLIC
  "${stb_SOURCE_DIR}" "${json_SOURCE_DIR}/single_include" "${blend2d_SOURCE_DIR}")
target_compile_definitions(vf-common PRIVATE BL_STATIC)
set_target_properties(vf-common PROPERTIES CXX_EXTENSIONS OFF)

add_executable(vf-core
  src/main.cpp src/render.cpp src/editorial.cpp src/fonts.cpp src/presets.cpp
  src/qa.cpp src/twin.cpp src/sheet.cpp src/analyze.cpp src/cutout.cpp)
set_target_properties(vf-core PROPERTIES CXX_EXTENSIONS OFF ENABLE_EXPORTS ON)
if(APPLE)
  set(VF_PLUGIN_HEADER "${CMAKE_CURRENT_BINARY_DIR}/include/vf_plugin.hpp")
  set(VF_PLUGIN_PCH "${CMAKE_CURRENT_BINARY_DIR}/include/vf_plugin.pch")
  add_custom_command(OUTPUT "${VF_PLUGIN_PCH}"
    COMMAND /usr/bin/clang++ -std=c++20 -O2 -fPIC -DBL_STATIC
      -I "${CMAKE_CURRENT_BINARY_DIR}/include" -I "${blend2d_SOURCE_DIR}"
      -x c++-header "${VF_PLUGIN_HEADER}" -o "${VF_PLUGIN_PCH}"
    DEPENDS "${VF_PLUGIN_HEADER}" "${blend2d_SOURCE_DIR}/blend2d/blend2d.h"
    VERBATIM)
  add_custom_target(vf-plugin-sdk DEPENDS "${VF_PLUGIN_PCH}")
  add_dependencies(vf-core vf-plugin-sdk)
  target_link_options(vf-core PRIVATE "LINKER:-export_dynamic")
endif()
target_link_libraries(vf-core PRIVATE vf-common "$<LINK_LIBRARY:WHOLE_ARCHIVE,blend2d>" Threads::Threads ${CMAKE_DL_LIBS})

include(CTest)
if(BUILD_TESTING)
  target_compile_definitions(vf-core PRIVATE VF_BGM_BENCHMARK)
  add_subdirectory(tests)
endif()
