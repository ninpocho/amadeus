#!/usr/bin/env python
"""公式密集 PDF → Markdown（用本机 Qwen3-VL 逐页转写，公式出 LaTeX）。

为什么不用文字层：PDF 里的公式常常被拆成散落的字形（上下标各占一个 text run，
∑/∫ 变成图片或私有字形），抽出来是 "n2 = (u, v) 2 E" 这种不可读的东西。
渲染成图再让视觉模型读，能同时拿到版式、表格和公式结构。

用法（Windows，用 DSH 自带 Python）：
  python formula.py "论文.pdf" --pages 1-5
  python formula.py "论文.pdf" --all --out out.md
  python formula.py "论文.pdf" --pages 3-3 --dpi 240 --vlm http://127.0.0.1:8080/v1

前置：本机 llama-server 已在跑 Qwen3-VL（SurfCore 的 VLM，默认 8080）。
没有的话启动 F:\\llm\\start-vlm.ps1。
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
import urllib.error
import urllib.request

PROMPT = (
    "把这一页学术论文原样转成 Markdown。要求：\n"
    "1. 所有数学公式用 LaTeX：行内 $...$，独立公式 $$...$$；上下标、希腊字母、求和/积分都要准确。\n"
    "2. 保留标题层级、段落顺序、列表、表格（Markdown 表格）。\n"
    "3. 图不要描述，只保留图题（Figure N: ...）。\n"
    "4. 不要翻译、不要总结、不要加任何解释，只输出转换结果。"
)


def utf8_stdout() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass


def parse_pages(spec: str, total: int) -> tuple[int, int]:
    spec = (spec or "").strip()
    if not spec:
        return 1, min(2, total)
    if "-" in spec:
        left, _, right = spec.partition("-")
        start = int(left) if left.strip().isdigit() else 1
        end = int(right) if right.strip().isdigit() else total
    else:
        start = end = int(spec)
    start = max(1, min(start, total))
    end = max(start, min(end, total))
    return start, end


def pick_model(base_url: str) -> str:
    with urllib.request.urlopen(base_url.rstrip("/") + "/models", timeout=10) as response:
        data = json.loads(response.read().decode("utf-8"))
    items = data.get("data") or []
    if not items:
        raise RuntimeError("本地 VLM 没有返回任何模型")
    return items[0].get("id", "")


def transcribe(base_url: str, model: str, png: bytes, timeout: int) -> str:
    payload = {
        "model": model,
        "temperature": 0,
        "max_tokens": 3000,
        "messages": [{
            "role": "user",
            "content": [
                {"type": "text", "text": PROMPT},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(png).decode("ascii")}},
            ],
        }],
    }
    request = urllib.request.Request(
        base_url.rstrip("/") + "/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        data = json.loads(response.read().decode("utf-8"))
    return (data.get("choices") or [{}])[0].get("message", {}).get("content", "")


def main() -> int:
    utf8_stdout()
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("path")
    ap.add_argument("--pages", default="", help="页范围，如 1-5；默认前 2 页")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--dpi", type=int, default=200, help="渲染 DPI（公式小字建议 200-260）")
    ap.add_argument("--vlm", default="http://127.0.0.1:8080/v1", help="本地 VLM 的 OpenAI 兼容 base URL")
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--out", default="", help="写到文件而不是只打印")
    args = ap.parse_args()

    try:
        import pymupdf
    except ImportError:
        print("缺少 pymupdf：python -m pip install pymupdf", file=sys.stderr)
        return 2

    try:
        model = pick_model(args.vlm)
    except Exception as error:  # noqa: BLE001
        print(f"连不上本地 VLM（{args.vlm}）：{error}\n请先运行 F:\\llm\\start-vlm.ps1", file=sys.stderr)
        return 3
    print(f"VLM: {model}", file=sys.stderr)

    doc = pymupdf.open(args.path)
    total = doc.page_count
    start, end = (1, total) if args.all else parse_pages(args.pages, total)
    chunks: list[str] = []
    for number in range(start - 1, end):
        png = doc[number].get_pixmap(dpi=args.dpi).tobytes("png")
        print(f"（转写第 {number + 1}/{total} 页…）", file=sys.stderr)
        try:
            text = transcribe(args.vlm, model, png, args.timeout)
        except Exception as error:  # noqa: BLE001
            print(f"（第 {number + 1} 页失败：{error}）", file=sys.stderr)
            continue
        chunks.append(f"\n\n<!-- page {number + 1} -->\n\n{text.strip()}")

    output = "".join(chunks).strip()
    if args.out:
        with open(args.out, "w", encoding="utf-8") as handle:
            handle.write(output)
        print(f"已写入 {args.out}（{len(output)} 字）", file=sys.stderr)
    else:
        print(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
