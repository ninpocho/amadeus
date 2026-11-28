#!/usr/bin/env python
"""文档取文（PDF / EPUB / MOBI / FB2 / CBZ / XPS 通吃，给女仆用的通用入口）。

用法（Windows，用 DSH 自带 Python）：
  python pdftext.py "书.pdf"
  python pdftext.py "书.epub" --all
  python pdftext.py "扫描件.pdf" --ocr              # 强制 OCR（图片型 PDF）
  python pdftext.py "书.pdf" --pages 1-8
  python pdftext.py "书.pdf" --info
  python pdftext.py "书.pdf" --md                   # PDF → Markdown（pymupdf4llm，表格/标题更规整）

为什么有这个脚本：DSH 自带 Python 默认没有文档库。2026-11-27 装了 pymupdf /
pymupdf4llm / rapidocr-onnxruntime，这里包一层，避免每次现场拼 python -c。

能力边界：
  · PDF/EPUB/MOBI/FB2/CBZ/XPS 由 PyMuPDF 统一打开（EPUB 会被排版成"页"，目录也在前几页）；
  · 图片型 PDF（扫描件）没有文字层 → 自动回退 OCR（RapidOCR，中英混合，单页约 5-10 秒）；
  · 公式密集的 PDF：文字层常被拆成碎片。用 tools/formula.py 让本地视觉模型按页转 LaTeX/Markdown。
"""

from __future__ import annotations

import argparse
import sys

PAGE_CHAR_LIMIT = 6000
OCR_MIN_CHARS = 40          # 文字层少于这个字数，就当"没有文字层"去 OCR
OCR_DPI = 200

_ocr_engine = None


def utf8_stdout() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass


def parse_pages(spec: str, total: int) -> tuple[int, int]:
    spec = (spec or "").strip()
    if not spec:
        return 1, min(3, total)
    if "-" in spec:
        left, _, right = spec.partition("-")
        start = int(left) if left.strip().isdigit() else 1
        end = int(right) if right.strip().isdigit() else total
    else:
        start = end = int(spec)
    start = max(1, min(start, total))
    end = max(start, min(end, total))
    return start, end


def ocr_page(page) -> str:
    global _ocr_engine
    if _ocr_engine is None:
        from rapidocr_onnxruntime import RapidOCR

        _ocr_engine = RapidOCR()
    png = page.get_pixmap(dpi=OCR_DPI).tobytes("png")
    result, _ = _ocr_engine(png)
    if not result:
        return ""
    # 按行归并：同一 y 附近的块拼一起，避免把一行拆成好几段。
    rows: list[tuple[float, list[str]]] = []
    for box, text, _score in result:
        y = min(point[1] for point in box)
        for row_y, parts in rows:
            if abs(row_y - y) < 12:
                parts.append(text)
                break
        else:
            rows.append((y, [text]))
    rows.sort(key=lambda item: item[0])
    return "\n".join(" ".join(parts) for _, parts in rows)


def main() -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("path")
    ap.add_argument("--pages", default="", help="页范围，如 1-8；默认前 3 页")
    ap.add_argument("--all", action="store_true", help="全部页")
    ap.add_argument("--info", action="store_true", help="只看页数/元信息")
    ap.add_argument("--md", action="store_true", help="PDF → Markdown（pymupdf4llm）")
    ap.add_argument("--ocr", action="store_true", help="强制 OCR（图片型 PDF）")
    ap.add_argument("--no-ocr", action="store_true", help="关闭自动 OCR 回退")
    args = ap.parse_args()

    try:
        import pymupdf
    except ImportError:
        print("缺少 pymupdf：python -m pip install pymupdf", file=sys.stderr)
        return 2

    doc = pymupdf.open(args.path)
    total = doc.page_count
    meta = doc.metadata or {}
    fmt = (meta.get("format") or args.path.rsplit(".", 1)[-1]).upper()
    print(f"# {args.path}")
    print(f"格式：{fmt}｜页数：{total}｜标题：{meta.get('title') or '（无）'}｜作者：{meta.get('author') or '（无）'}")
    if args.info:
        return 0

    if args.md:
        try:
            import pymupdf4llm

            text = pymupdf4llm.to_markdown(args.path, pages=list(range(total)))
            print(text[: PAGE_CHAR_LIMIT * 4])
            return 0
        except Exception as error:  # noqa: BLE001
            print(f"（--md 不可用，退回纯文本：{error}）", file=sys.stderr)

    start, end = (1, total) if args.all else parse_pages(args.pages, total)
    empty_pages: list[int] = []
    for number in range(start - 1, end):
        page = doc[number]
        text = (page.get_text() or "").strip()
        if args.ocr or (not args.no_ocr and len(text) < OCR_MIN_CHARS):
            try:
                ocr_text = ocr_page(page).strip()
            except Exception as error:  # noqa: BLE001
                print(f"\n（第 {number + 1} 页 OCR 失败：{error}）", file=sys.stderr)
                ocr_text = ""
            if len(ocr_text) > len(text):
                text = ocr_text
                print(f"\n（第 {number + 1} 页使用 OCR）", file=sys.stderr)
        if not text:
            empty_pages.append(number + 1)
            continue
        body = text if len(text) <= PAGE_CHAR_LIMIT else text[:PAGE_CHAR_LIMIT] + f"\n…（本页还有 {len(text) - PAGE_CHAR_LIMIT} 字，用 --pages 单独读）"
        print(f"\n===== 第 {number + 1} 页 =====")
        print(body)

    if empty_pages:
        print(f"\n（第 {', '.join(map(str, empty_pages))} 页取不到任何文字——扫描件且 OCR 失败，或纯图片页）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
