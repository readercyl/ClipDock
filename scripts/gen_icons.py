#!/usr/bin/env python3
"""Generate crisp RGBA PNG icons for ClipDock using Python stdlib only."""
import math
import pathlib
import struct
import zlib


def write_png(path: pathlib.Path, size: int, pixels: bytearray) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)
        raw.extend(pixels[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), 9)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(png)


def sdf_round_rect(px: float, py: float, cx: float, cy: float, hw: float, hh: float, r: float) -> float:
    dx = abs(px - cx) - (hw - r)
    dy = abs(py - cy) - (hh - r)
    qx = max(dx, 0.0)
    qy = max(dy, 0.0)
    return math.hypot(qx, qy) + min(max(dx, dy), 0.0) - r


def blend(dst: tuple[float, float, float, float], src: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    sr, sg, sb, sa = src
    dr, dg, db, da = dst
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    return (
        (sr * sa + dr * da * (1.0 - sa)) / out_a,
        (sg * sa + dg * da * (1.0 - sa)) / out_a,
        (sb * sa + db * da * (1.0 - sa)) / out_a,
        out_a,
    )


def render_icon(size: int) -> bytearray:
    buf = bytearray(size * size * 4)
    c = size / 2.0
    pad = size * 0.055
    hw = c - pad
    radius = size * 0.24
    aa = 0.42 if size <= 32 else 0.85
    sub = 6 if size <= 32 else 4
    inv_sub2 = 1.0 / (sub * sub)

    bw = 0.365
    bh = 0.535
    notch_y = 0.165
    slope = (bh - notch_y) / bw
    norm_v = math.hypot(1.0, slope)
    plus_arm = 0.175
    plus_thick = 0.062 if size <= 32 else 0.052
    plus_r = plus_thick * 0.45
    rim_w = 1.15 if size <= 32 else 2.0

    for y in range(size):
        for x in range(size):
            r_acc = g_acc = b_acc = a_acc = 0.0
            for sy in range(sub):
                py = y + (sy + 0.5) / sub
                ny = (py - c) / hw
                t = max(0.0, min(1.0, (py + (x + 0.5) * 0.35) / (size * 1.35)))
                # Douyin obsidian black base gradient (#242736 -> #0F1016)
                r_bg = (36 * (1.0 - t) + 15 * t) / 255.0
                g_bg = (39 * (1.0 - t) + 16 * t) / 255.0
                b_bg = (54 * (1.0 - t) + 22 * t) / 255.0
                # Xiaohongshu red bookmark gradient (#FF3352 -> #D81634)
                t_m = max(0.0, min(1.0, (ny + bh) / (2.0 * bh)))
                r_mk = (255 * (1.0 - t_m) + 216 * t_m) / 255.0
                g_mk = (51 * (1.0 - t_m) + 22 * t_m) / 255.0
                b_mk = (82 * (1.0 - t_m) + 52 * t_m) / 255.0
                for sx in range(sub):
                    px = x + (sx + 0.5) / sub
                    nx = (px - c) / hw

                    d_bg = sdf_round_rect(px, py, c, c, hw, hw, radius)
                    a_bg = max(0.0, min(1.0, 0.5 - d_bg / aa))
                    # Subtle crimson ambient glow at bottom-right inside squircle
                    glow_d = math.hypot(nx - 0.55, ny - 0.65)
                    glow = max(0.0, 1.0 - glow_d / 1.45) ** 2 * 0.20
                    col = (
                        r_bg + (1.0 - r_bg) * glow,
                        g_bg + (0.14 - g_bg) * glow,
                        b_bg + (0.26 - b_bg) * glow,
                        a_bg,
                    )

                    # Crisp thin red-tinted inner rim so icon pops on dark toolbars too
                    if a_bg > 0.0 and d_bg > -rim_w - aa:
                        a_rim = max(0.0, min(1.0, 1.0 - abs(d_bg + rim_w * 0.6) / (rim_w * 0.6 + aa * 0.5)))
                        if a_rim > 0.0:
                            col = blend(col, (1.0, 0.14, 0.26, a_rim * 0.38 * a_bg))

                    d_box = sdf_round_rect(nx, ny, 0.0, 0.0, bw, bh, 0.105)
                    v_y = notch_y + slope * abs(nx)
                    d_above_v = (ny - v_y) / norm_v
                    d_mark = max(d_box, d_above_v)

                    d_h = sdf_round_rect(nx, ny, 0.0, -0.115, plus_arm, plus_thick, plus_r)
                    d_v = sdf_round_rect(nx, ny, 0.0, -0.115, plus_thick, plus_arm, plus_r)
                    d_plus = min(d_h, d_v)
                    d_final = max(d_mark, -d_plus)

                    a_mark = max(0.0, min(1.0, 0.5 - (d_final * hw) / aa))
                    if a_mark > 0.0 and a_bg > 0.0:
                        col = blend(col, (r_mk, g_mk, b_mk, a_mark * 0.995 * a_bg))

                    a_acc += col[3]
                    r_acc += col[0] * col[3]
                    g_acc += col[1] * col[3]
                    b_acc += col[2] * col[3]

            out_a = a_acc * inv_sub2
            idx = (y * size + x) * 4
            if out_a > 1e-6:
                buf[idx] = int(round(max(0.0, min(1.0, (r_acc * inv_sub2) / out_a)) * 255))
                buf[idx + 1] = int(round(max(0.0, min(1.0, (g_acc * inv_sub2) / out_a)) * 255))
                buf[idx + 2] = int(round(max(0.0, min(1.0, (b_acc * inv_sub2) / out_a)) * 255))
                buf[idx + 3] = int(round(max(0.0, min(1.0, out_a)) * 255))
            else:
                buf[idx] = buf[idx + 1] = buf[idx + 2] = buf[idx + 3] = 0
    return buf


def main() -> None:
    out_dir = pathlib.Path(__file__).resolve().parents[1] / "static" / "icons"
    for sz in (16, 32, 48, 128):
        write_png(out_dir / f"icon-{sz}.png", sz, render_icon(sz))
    print(f"Generated icons in {out_dir}")


if __name__ == "__main__":
    main()
