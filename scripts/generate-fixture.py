from pathlib import Path
import sys
output = Path(sys.argv[1] if len(sys.argv) > 1 else "build/gradient.yuv")
output.parent.mkdir(parents=True, exist_ok=True)
with output.open("wb") as stream:
    for frame in range(4):
        stream.write(bytes(32 + (x + y + frame * 16) % 192 for y in range(64) for x in range(64)))
        stream.write(bytes([128]) * (64 * 64 // 2))
