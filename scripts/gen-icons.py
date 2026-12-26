#!/usr/bin/env python3
"""Generates the CRM's favicon/app-icon set from vector shapes (cairo),
then inlines them as data: URIs into public/index.html (favicon + the
apple touch icon) and public/site.webmanifest (the 192/512 manifest
icons) — nothing under public/ is a separate binary image file, so the
whole app stays servable/editable as plain text.

Run manually when the mark needs to change, then re-paste the printed
data: URIs into index.html / site.webmanifest by hand (this script
doesn't rewrite those files itself, to avoid clobbering unrelated edits
made to them since the mark was last generated).
"""
import base64
import json
import math
import cairocffi as cairo

INK = (0x0C / 255, 0x0F / 255, 0x0D / 255)       # --brand-ink
YELLOW = (1.0, 1.0, 0.0)                          # --yellow
YELLOW_DEEP = (0xD8 / 255, 0xBE / 255, 0x00 / 255)  # --yellow-deep


def draw_icon(size, out_path, corner_ratio=0.22):
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    ctx = cairo.Context(surface)

    # Rounded-square ink background.
    r = size * corner_ratio
    ctx.new_path()
    ctx.arc(size - r, r, r, -math.pi / 2, 0)
    ctx.arc(size - r, size - r, r, 0, math.pi / 2)
    ctx.arc(r, size - r, r, math.pi / 2, math.pi)
    ctx.arc(r, r, r, math.pi, 3 * math.pi / 2)
    ctx.close_path()
    ctx.set_source_rgb(*INK)
    ctx.fill_preserve()
    ctx.clip()

    # Diagonal yellow hazard stripe across the top, echoing .rail-stripe.
    stripe_h = size * 0.16
    ctx.save()
    ctx.rectangle(0, 0, size, stripe_h)
    ctx.clip()
    band = size * 0.09
    ctx.set_source_rgb(*YELLOW)
    x = -stripe_h
    while x < size + stripe_h:
        ctx.move_to(x, 0)
        ctx.line_to(x + band, 0)
        ctx.line_to(x + band - stripe_h, stripe_h)
        ctx.line_to(x - stripe_h, stripe_h)
        ctx.close_path()
        ctx.fill()
        x += band * 2.4
    ctx.restore()

    # Bold "YJ" mark, centered in the remaining space.
    ctx.select_font_face("DejaVu Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    font_size = size * 0.48
    ctx.set_font_size(font_size)
    text = "YJ"
    x_bearing, y_bearing, t_width, t_height, _, _ = ctx.text_extents(text)
    tx = size / 2 - (t_width / 2 + x_bearing)
    ty = size / 2 + stripe_h * 0.35 - (t_height / 2 + y_bearing)
    ctx.set_source_rgb(*YELLOW_DEEP)
    ctx.move_to(tx, ty)
    ctx.show_text(text)

    surface.write_to_png(out_path)


def data_uri(path):
    with open(path, "rb") as f:
        return "data:image/png;base64," + base64.b64encode(f.read()).decode("ascii")


if __name__ == "__main__":
    import tempfile, os
    with tempfile.TemporaryDirectory() as tmp:
        favicon_path = os.path.join(tmp, "favicon-32.png")
        apple_path = os.path.join(tmp, "apple-touch-icon.png")
        icon192_path = os.path.join(tmp, "icon-192.png")
        icon512_path = os.path.join(tmp, "icon-512.png")
        draw_icon(32, favicon_path)
        draw_icon(180, apple_path, corner_ratio=0.0)
        draw_icon(192, icon192_path)
        draw_icon(512, icon512_path)

        print("--- paste into index.html's <link rel=\"icon\"> ---")
        print(data_uri(favicon_path))
        print("\n--- paste into index.html's <link rel=\"apple-touch-icon\"> ---")
        print(data_uri(apple_path))
        print("\n--- paste into site.webmanifest's 192x192 icon entry ---")
        print(data_uri(icon192_path))
        print("\n--- paste into site.webmanifest's 512x512 icon entry ---")
        print(data_uri(icon512_path))
