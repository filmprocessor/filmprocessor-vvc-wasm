#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BUILD_BASE="${REPO_DIR}/build"
VVDEC_VERSION="v2.3.0"
VVDEC_COMMIT="edd47ab839a73e47d672b1f1ad071725eb955f93"
VVDEC_DIR="${BUILD_BASE}/vvdec"
OUTPUT_DIR="${REPO_DIR}/dist"
EMSDK_DIR="${EMSDK_DIR:-}"
mkdir -p "${OUTPUT_DIR}"
PATH_MAP_FLAGS=(
    "-ffile-prefix-map=${BUILD_BASE}=/build/vvdec"
    "-fdebug-prefix-map=${BUILD_BASE}=/build/vvdec"
    "-fmacro-prefix-map=${BUILD_BASE}=/build/vvdec"
    "-ffile-prefix-map=${SCRIPT_DIR}=/src/vvdec-wasm"
    "-fdebug-prefix-map=${SCRIPT_DIR}=/src/vvdec-wasm"
    "-fmacro-prefix-map=${SCRIPT_DIR}=/src/vvdec-wasm"
)

BUILD_TYPE="Release"
CLEAN=false
for arg in "$@"; do
    case $arg in
        --debug) BUILD_TYPE="Debug" ;;
        --clean) CLEAN=true ;;
    esac
done

VVDEC_BUILD="${VVDEC_DIR}/build-wasm-${BUILD_TYPE}"

if ! command -v emcc &> /dev/null; then
    if [ -f "${EMSDK_DIR}/emsdk_env.sh" ]; then
        echo "Activating emsdk from ${EMSDK_DIR}..."
        source "${EMSDK_DIR}/emsdk_env.sh"
    else
        echo "Error: Emscripten (emcc) not found in PATH"
        echo "Set EMSDK_DIR or install emsdk:"
        echo "  git clone https://github.com/emscripten-core/emsdk.git"
        echo "  cd emsdk && ./emsdk install latest && ./emsdk activate latest"
        exit 1
    fi
fi

if ! command -v emcc &> /dev/null; then
    echo "Error: emcc still not found after activating emsdk"
    exit 1
fi

echo "=== VVdeC Wasm Build ==="
echo "Emscripten: $(emcc --version | head -1)"
echo "Build type: ${BUILD_TYPE}"
echo "Build dir:  ${BUILD_BASE}"
echo ""

if [ "$CLEAN" = true ]; then
    echo "[1/4] Cleaning previous build..."
    rm -rf "$VVDEC_BUILD"
fi

mkdir -p "$BUILD_BASE"
if [ ! -d "$VVDEC_DIR" ]; then
    echo "[1/4] Cloning VVdeC ${VVDEC_VERSION}..."
    git clone --depth 1 --branch "$VVDEC_VERSION" \
        https://github.com/fraunhoferhhi/vvdec.git "$VVDEC_DIR"
else
    echo "[1/4] VVdeC source already present (${VVDEC_VERSION})"
fi

if [ "$(git -C "$VVDEC_DIR" rev-parse HEAD)" != "$VVDEC_COMMIT" ]; then
    echo "Error: cached VVdeC checkout does not match the pinned commit" >&2
    exit 1
fi

CMAKELISTS="${VVDEC_DIR}/CMakeLists.txt"
if grep -q "USE_PTHREADS" "$CMAKELISTS" 2>/dev/null; then
    echo "Patching CMakeLists.txt to disable pthreads for single-threaded Wasm build..."
    sed -i '' 's/^  add_compile_options( -pthread )$/  # add_compile_options( -pthread )  # PATCHED: removed for single-threaded Wasm/' "$CMAKELISTS" 2>/dev/null || \
    sed -i 's/^  add_compile_options( -pthread )$/  # add_compile_options( -pthread )  # PATCHED: removed for single-threaded Wasm/' "$CMAKELISTS"

    sed -i '' 's/^    -sUSE_PTHREADS$/    # -sUSE_PTHREADS  # PATCHED: removed/' "$CMAKELISTS" 2>/dev/null || \
    sed -i 's/^    -sUSE_PTHREADS$/    # -sUSE_PTHREADS  # PATCHED: removed/' "$CMAKELISTS"
fi

WASM_BINDINGS="${VVDEC_DIR}/source/Lib/vvdec/wasm_bindings.cpp"
if [ -f "$WASM_BINDINGS" ]; then
    echo "Removing wasm_bindings.cpp (we use our own C glue API instead)..."
    mv "$WASM_BINDINGS" "${WASM_BINDINGS}.bak"
fi
WASM_BINDINGS_H="${VVDEC_DIR}/source/Lib/vvdec/wasm_bindings.h"
if [ -f "$WASM_BINDINGS_H" ]; then
    mv "$WASM_BINDINGS_H" "${WASM_BINDINGS_H}.bak"
fi

RGBA_JS_FILE="${VVDEC_DIR}/source/Lib/vvdec/vvdec_rgba.cpp"
if [ -f "$RGBA_JS_FILE" ]; then
    mv "$RGBA_JS_FILE" "${RGBA_JS_FILE}.bak"
fi

echo "[2/4] Building VVdeC static library with Emscripten..."
cd "$VVDEC_DIR"

emcmake cmake -B "$VVDEC_BUILD" \
    -DCMAKE_BUILD_TYPE="$BUILD_TYPE" \
    -DVVDEC_ENABLE_X86_SIMD=ON \
    -DVVDEC_ENABLE_ARM_SIMD=OFF \
    -DBUILD_SHARED_LIBS=OFF \
    -DVVDEC_ENABLE_TRACING=OFF \
    -DVVDEC_ENABLE_LINK_TIME_OPT=OFF \
    -DVVDEC_ENABLE_WARNINGS_AS_WERROR=OFF \
    -DCMAKE_CXX_FLAGS="-Wno-error -Wno-deprecated-literal-operator ${PATH_MAP_FLAGS[*]}" \
    -DCMAKE_C_FLAGS="-Wno-error ${PATH_MAP_FLAGS[*]}"

cmake --build "$VVDEC_BUILD" --target vvdec -j"${BUILD_JOBS:-4}"

if [ "$BUILD_TYPE" = "Debug" ]; then
    VVDEC_LIB="${VVDEC_DIR}/lib/debug-static/libvvdec.a"
else
    VVDEC_LIB="${VVDEC_DIR}/lib/release-static/libvvdec.a"
fi
if [ ! -f "$VVDEC_LIB" ]; then
    echo "Error: configured VVdeC static library is missing" >&2
    exit 1
fi

echo "[3/4] Compiling C glue and linking Wasm module..."
cd "$REPO_DIR"

EMCC_FLAGS=(
    "${PATH_MAP_FLAGS[@]}"
    -I "${VVDEC_DIR}/include"
    -L "$(dirname "$VVDEC_LIB")"
    -lvvdec
    -O3
    -msimd128
    -s WASM=1
    -s MODULARIZE=1
    -s EXPORT_NAME="VVdecModule"
    -s EXPORT_ES6=1
    -s EXPORTED_FUNCTIONS='["_vvdec_wasm_create","_vvdec_wasm_decode_au","_vvdec_wasm_flush","_vvdec_wasm_destroy","_vvdec_wasm_get_frame_data","_vvdec_wasm_get_frame_width","_vvdec_wasm_get_frame_height","_vvdec_wasm_get_frame_bitdepth","_vvdec_wasm_get_frame_stride","_vvdec_wasm_get_frame_colorformat","_vvdec_wasm_get_frame_bytes_per_sample","_vvdec_wasm_ping","_vvdec_wasm_get_version","_malloc","_free"]'
    -s EXPORTED_RUNTIME_METHODS='["ccall","cwrap","HEAPU8","HEAPU16","getValue"]'
    -s ALLOW_MEMORY_GROWTH=1
    -s INITIAL_MEMORY=134217728
    -s MAXIMUM_MEMORY=2147483648
    -s STACK_SIZE=2097152
    -s NO_EXIT_RUNTIME=1
    -s ENVIRONMENT=web,worker,node
)

if [ "$BUILD_TYPE" = "Debug" ]; then
    EMCC_FLAGS+=(-g -s ASSERTIONS=2 -s SAFE_HEAP=1)
fi

emcc "${REPO_DIR}/src/vvdec-api.c" "${EMCC_FLAGS[@]}" -o "${OUTPUT_DIR}/vvdec.js"

cp "${REPO_DIR}/licenses/VVdeC.txt" "${OUTPUT_DIR}/VVdeC-LICENSE.txt"
cp "${REPO_DIR}/licenses/SIMDe.txt" "${OUTPUT_DIR}/SIMDe-LICENSE.txt"

WASM_FILE="${OUTPUT_DIR}/vvdec.wasm"
JS_FILE="${OUTPUT_DIR}/vvdec.js"

if [ ! -f "$WASM_FILE" ] || [ ! -f "$JS_FILE" ]; then
    echo "Error: Build failed — output files not found"
    exit 1
fi

WASM_SIZE=$(du -h "$WASM_FILE" | cut -f1)
JS_SIZE=$(du -h "$JS_FILE" | cut -f1)

echo "[4/4] Build complete"
echo ""
echo "  Output files:"
echo "    ${JS_FILE} (${JS_SIZE})"
echo "    ${WASM_FILE} (${WASM_SIZE})"
echo ""
echo "  Build artifacts: ${BUILD_BASE}"
echo "  To use: see examples/preview.html"
echo "  Keep the loader and binary from the same build together"
