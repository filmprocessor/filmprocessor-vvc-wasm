/* License: BSD 3-Clause Clear (same as VVdeC) */

#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <stdbool.h>
#include "vvdec/vvdec.h"

typedef struct {
    vvdecDecoder    *decoder;
    vvdecAccessUnit *au;
    vvdecFrame      *lastFrame;
    int              width;
    int              height;
    int              bitDepth;
    int              frameCount;
} VVdecWasmContext;

VVdecWasmContext* vvdec_wasm_create(int threads) {
    printf("[VVdeC] Creating decoder (threads=%d)...\n", threads);

    VVdecWasmContext *ctx = (VVdecWasmContext *)calloc(1, sizeof(VVdecWasmContext));
    if (!ctx) {
        printf("[VVdeC] Failed to allocate context\n");
        return NULL;
    }

    vvdecParams params;
    vvdec_params_default(&params);
    params.threads    = threads > 0 ? threads : 0;
    params.parseDelay = -1;
    params.logLevel   = VVDEC_INFO;
    params.removePadding = true;

    ctx->decoder = vvdec_decoder_open(&params);
    if (!ctx->decoder) {
        printf("[VVdeC] vvdec_decoder_open failed\n");
        free(ctx);
        return NULL;
    }

    ctx->au = vvdec_accessUnit_alloc();
    if (!ctx->au) {
        printf("[VVdeC] Failed to allocate access unit\n");
        vvdec_decoder_close(ctx->decoder);
        free(ctx);
        return NULL;
    }
    vvdec_accessUnit_default(ctx->au);
    vvdec_accessUnit_alloc_payload(ctx->au, 4 * 1024 * 1024);
    if (!ctx->au->payload) {
        vvdec_accessUnit_free(ctx->au);
        vvdec_decoder_close(ctx->decoder);
        free(ctx);
        return NULL;
    }

    ctx->lastFrame  = NULL;
    ctx->width      = 0;
    ctx->height     = 0;
    ctx->bitDepth   = 0;
    ctx->frameCount = 0;

    printf("[VVdeC] Decoder created successfully (version: %s)\n", vvdec_get_version());
    return ctx;
}

int vvdec_wasm_decode_au(VVdecWasmContext *ctx, unsigned char *au_ptr, int au_size) {
    if (!ctx || !ctx->decoder || !au_ptr || au_size <= 0) return -1;

    if (ctx->lastFrame) {
        vvdec_frame_unref(ctx->decoder, ctx->lastFrame);
        ctx->lastFrame = NULL;
    }

    if (au_size > ctx->au->payloadSize) {
        vvdec_accessUnit_free_payload(ctx->au);
        vvdec_accessUnit_alloc_payload(ctx->au, au_size + 1024);
    }

    if (!ctx->au->payload || ctx->au->payloadSize < au_size) return -1;

    memcpy(ctx->au->payload, au_ptr, au_size);
    ctx->au->payloadUsedSize = au_size;
    ctx->au->cts             = ctx->frameCount;
    ctx->au->ctsValid        = true;
    ctx->au->dts             = ctx->frameCount;
    ctx->au->dtsValid        = true;

    vvdecFrame *frame = NULL;
    int ret = vvdec_decode(ctx->decoder, ctx->au, &frame);

    if (ret == VVDEC_OK || ret == VVDEC_TRY_AGAIN) {
        if (frame) {
            ctx->lastFrame = frame;
            ctx->width     = frame->width;
            ctx->height    = frame->height;
            ctx->bitDepth  = frame->bitDepth;
            ctx->frameCount++;
            return 1;
        }
        return 0;
    }

    if (ret == VVDEC_EOF) {
        return 0;
    }

    printf("[VVdeC] decode error (ret=%d): %s\n", ret,
           vvdec_get_last_error(ctx->decoder));
    return -2;
}

int vvdec_wasm_flush(VVdecWasmContext *ctx) {
    if (!ctx || !ctx->decoder) return -1;

    if (ctx->lastFrame) {
        vvdec_frame_unref(ctx->decoder, ctx->lastFrame);
        ctx->lastFrame = NULL;
    }

    vvdecFrame *frame = NULL;
    int ret = vvdec_flush(ctx->decoder, &frame);

    if (frame) {
        ctx->lastFrame = frame;
        ctx->width     = frame->width;
        ctx->height    = frame->height;
        ctx->bitDepth  = frame->bitDepth;
        ctx->frameCount++;
        return 0;
    }

    if (ret == VVDEC_EOF || ret == VVDEC_OK) {
        return 1;
    }

    printf("[VVdeC] flush error (ret=%d): %s\n", ret,
           vvdec_get_last_error(ctx->decoder));
    return -2;
}

unsigned char* vvdec_wasm_get_frame_data(VVdecWasmContext *ctx, int plane) {
    if (!ctx || !ctx->lastFrame) return NULL;
    if (plane < 0 || plane >= (int)ctx->lastFrame->numPlanes) return NULL;
    return ctx->lastFrame->planes[plane].ptr;
}

int vvdec_wasm_get_frame_width(VVdecWasmContext *ctx) {
    return ctx && ctx->lastFrame ? (int)ctx->lastFrame->width : 0;
}

int vvdec_wasm_get_frame_height(VVdecWasmContext *ctx) {
    return ctx && ctx->lastFrame ? (int)ctx->lastFrame->height : 0;
}

int vvdec_wasm_get_frame_bitdepth(VVdecWasmContext *ctx) {
    return ctx && ctx->lastFrame ? (int)ctx->lastFrame->bitDepth : 0;
}

int vvdec_wasm_get_frame_stride(VVdecWasmContext *ctx, int plane) {
    if (!ctx || !ctx->lastFrame) return 0;
    if (plane < 0 || plane >= (int)ctx->lastFrame->numPlanes) return 0;
    return (int)ctx->lastFrame->planes[plane].stride;
}

int vvdec_wasm_get_frame_colorformat(VVdecWasmContext *ctx) {
    return ctx && ctx->lastFrame ? (int)ctx->lastFrame->colorFormat : -1;
}

int vvdec_wasm_get_frame_bytes_per_sample(VVdecWasmContext *ctx, int plane) {
    if (!ctx || !ctx->lastFrame) return 0;
    if (plane < 0 || plane >= (int)ctx->lastFrame->numPlanes) return 0;
    return (int)ctx->lastFrame->planes[plane].bytesPerSample;
}

void vvdec_wasm_destroy(VVdecWasmContext *ctx) {
    if (!ctx) return;

    if (ctx->lastFrame && ctx->decoder) {
        vvdec_frame_unref(ctx->decoder, ctx->lastFrame);
        ctx->lastFrame = NULL;
    }

    if (ctx->au) {
        vvdec_accessUnit_free(ctx->au);
        ctx->au = NULL;
    }

    if (ctx->decoder) {
        vvdec_decoder_close(ctx->decoder);
        ctx->decoder = NULL;
    }

    free(ctx);
    printf("[VVdeC] Decoder destroyed\n");
}

int vvdec_wasm_ping(void) {
    return 42;
}

const char* vvdec_wasm_get_version(void) {
    return vvdec_get_version();
}
