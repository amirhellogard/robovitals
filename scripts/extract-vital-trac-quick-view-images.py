from __future__ import annotations

import os
import sys

try:
    import fitz
    from PIL import Image, ImageEnhance, ImageFilter
except ImportError:
    print("Install dependencies: pip install pymupdf pillow", file=sys.stderr)
    sys.exit(1)

PDF_PATH = os.environ.get(
    "VITAL_TRAC_PDF",
    os.path.expanduser(r"~\OneDrive\Desktop\Vital-Trac User Instructions.pdf"),
)
OUT_DIR = os.path.join(
    os.path.dirname(__file__),
    "..",
    "src",
    "assets",
    "instructions",
    "vital-trac-quick-view",
    "steps",
)
SCALE = 6
TARGET_W = 1200

LAYOUT_12 = [(0, 0), (0, 1), (0, 2), (1, 0), (1, 1), (1, 2)]
PAGE3_PHONES = [(0.115, 0.385), (0.415, 0.615)]
PHOTO_CROP_DEFAULT = (0.18, 0.22, 0.76, 0.50)
PHOTO_CROP_STEP8 = (0.06, 0.22, 0.80, 0.48)


def render_page(page_idx: int) -> Image.Image:
    page = fitz.open(PDF_PATH).load_page(page_idx)
    pix = page.get_pixmap(matrix=fitz.Matrix(SCALE, SCALE), alpha=False)
    return Image.frombytes("RGB", [pix.width, pix.height], pix.samples)


def extract_phone(page_img: Image.Image, left: float, right: float) -> Image.Image:
    w, h = page_img.size
    return page_img.crop((int(w * left), int(h * 0.20), int(w * right), int(h * 0.86)))


def extract_phone_col(page_img: Image.Image, col_idx: int) -> Image.Image:
    w, h = page_img.size
    col_w = w / 3
    return page_img.crop(
        (
            int(col_idx * col_w + col_w * 0.10),
            int(h * 0.20),
            int((col_idx + 1) * col_w - col_w * 0.10),
            int(h * 0.86),
        )
    )


def sharpen(image: Image.Image) -> Image.Image:
    enhanced = ImageEnhance.Contrast(image).enhance(1.04)
    enhanced = ImageEnhance.Sharpness(enhanced).enhance(1.15)
    return enhanced.filter(ImageFilter.UnsharpMask(radius=1.2, percent=130, threshold=2))


def crop_photo(phone: Image.Image, box: tuple[float, float, float, float]) -> Image.Image:
    pw, ph = phone.size
    left, top, right, bottom = box
    photo = phone.crop((int(pw * left), int(ph * top), int(pw * right), int(ph * bottom)))
    ratio = TARGET_W / photo.width
    resized = photo.resize((TARGET_W, int(photo.height * ratio)), Image.Resampling.LANCZOS)
    return sharpen(resized)


def save_step(image: Image.Image, step_num: int) -> None:
    out = os.path.join(OUT_DIR, f"step-{step_num:02d}.png")
    image.save(out, format="PNG", optimize=True)
    print("wrote", out, image.size)


def main() -> None:
    if not os.path.isfile(PDF_PATH):
        print(f"PDF not found: {PDF_PATH}", file=sys.stderr)
        sys.exit(1)

    os.makedirs(OUT_DIR, exist_ok=True)

    page0 = render_page(0)
    page1 = render_page(1)

    for step_num, (page_idx, col_idx) in enumerate(LAYOUT_12, 1):
        page_img = page0 if page_idx == 0 else page1
        phone = extract_phone_col(page_img, col_idx)
        save_step(crop_photo(phone, PHOTO_CROP_DEFAULT), step_num)

    page2 = render_page(2)
    save_step(crop_photo(extract_phone(page2, *PAGE3_PHONES[0]), PHOTO_CROP_DEFAULT), 7)
    save_step(crop_photo(extract_phone(page2, *PAGE3_PHONES[1]), PHOTO_CROP_STEP8), 8)


if __name__ == "__main__":
    main()
