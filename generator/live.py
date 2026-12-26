# -*- coding: utf-8 -*-
"""直播 M3U / TXT 生成器

从 live 表读取已测速择优的频道，按 央视/卫视/地方/港澳台 分组输出。
同频道多线路以「国内视角可达性档位 + 实测吞吐」排序（与 generate_movies_json
的 JSON 链路同一套排序），播放器内可切换。
"""
from typing import Dict, List
from urllib.parse import urlparse

import config
from collector.live import channel_sort_key


def _rank_lines(lines: List[dict]) -> List[dict]:
    """国内视角线路排序，复用 generate_movies_json 的排序实现：
    运营商源(0) > 实测可播国内(1) > 国内段未测(2) > 实测可播境外(3)
    > 未测境外(4) > 实测不可达(5)；档内按实测吞吐细分（快>未测/超时>中>慢>死）。
    可达≠流畅：清单秒开但稳态 ~100KB/s 的慢源不再霸占首线路。
    导入/数据缺失时保持原序（不阻塞生成）。"""
    try:
        import generate_movies_json as gmj
    except Exception:
        return list(lines)
    op_netloc = ""
    op_host = getattr(config, "CCTV_OPERATOR_HOST", "") or ""
    if op_host:
        if "//" not in op_host:
            op_host = "http://" + op_host
        op_netloc = urlparse(op_host).netloc.lower()
    probe = gmj._load_live_probe()

    def key(ln):
        u = ln.get("url") or ""
        netloc = urlparse(u).netloc.lower()
        sub, neg = gmj._live_speed_sub(u)
        if op_netloc and netloc == op_netloc:
            # 运营商源不搞终身档0：实测中/慢降档到国内档同位，实测快源可越位
            if sub in (0, 1):
                return (0, sub, neg)
            if sub in (2, 3):
                return (1, sub, neg)
            return (5, 4, 0.0)
        cn = gmj._netloc_is_cn(u)
        p = probe.get(u)
        # 吞吐实测覆盖旧可达结论（与 generate_movies_json._lrank 同逻辑）
        if sub in (0, 2, 3):
            p = True
        elif sub == 4:
            p = False
        if p is True:
            tier = 1 if cn else 3
        elif cn:
            tier = 2
        elif p is False:
            tier = 5
        else:
            tier = 4
        return (tier, sub, neg)

    return sorted(lines, key=key)


def _load_channels() -> Dict[str, List[dict]]:
    """按分类 -> 频道（聚合多线路）读取"""
    from collector.live import list_live

    rows = list_live()
    order = {c: i for i, c in enumerate(config.LIVE_CATEGORY_ORDER)}
    official = getattr(config, "CCTV_OFFICIAL", {}) or {}
    # 频道聚合（list_live 已按延迟排序，同频道线路自然延迟升序）
    cats: Dict[str, Dict[str, List[dict]]] = {}
    for r in rows:
        cat = r["category"]
        ch = cats.setdefault(cat, {}).setdefault(r["name"], [])
        ch.append(r)
    # 分类内频道排序
    result: Dict[str, List[dict]] = {}
    for cat in sorted(cats, key=lambda c: order.get(c, 99)):
        chans = []
        for name, lines in cats[cat].items():
            # 央视官方源兜底注入（config.CCTV_OFFICIAL，与 generate_movies_json 同源）：
            # 采集策略限定 CCTV 只入库运营商线（防串台），蓝天 CDN 等快源在这里补齐，
            # 随后按实测吞吐统一排序（快源自动排到运营商慢源之前）。
            have = {ln.get("url") for ln in lines}
            for u in official.get(name, []):
                if u not in have:
                    lines.append({"url": u, "logo": ""})
            chans.append({"name": name, "lines": _rank_lines(lines)})
        chans.sort(key=lambda c: channel_sort_key(cat, c["name"]))
        result[cat] = chans
    return result


def generate_live_m3u(output_dir=None) -> "object":
    """生成 live.m3u"""
    from pathlib import Path

    out = (output_dir or config.OUTPUT_DIR) / config.LIVE_M3U_OUTPUT
    out.parent.mkdir(parents=True, exist_ok=True)
    cats = _load_channels()
    total = 0
    lines = ["#EXTM3U"]
    for cat, chans in cats.items():
        label = config.LIVE_CATEGORIES.get(cat, cat)
        for ch in chans:
            for ln in ch["lines"]:
                logo = f' tvg-logo="{ln["logo"]}"' if ln["logo"] else ""
                lines.append(
                    f'#EXTINF:-1{logo} group-title="{label}",{ch["name"]}')
                lines.append(ln["url"])
                total += 1
    out.write_text("\n".join(lines) + "\n", encoding=config.M3U_ENCODING)
    print(f"[OK] 已生成 {out}（{total} 条线路）")
    return out


def generate_live_txt(output_dir=None):
    """生成 live.txt（途播等纯文本源格式）"""
    from pathlib import Path

    out = (output_dir or config.OUTPUT_DIR) / config.LIVE_TXT_OUTPUT
    out.parent.mkdir(parents=True, exist_ok=True)
    cats = _load_channels()
    total = 0
    lines = []
    for cat, chans in cats.items():
        for ch in chans:
            for ln in ch["lines"]:
                lines.append(config.TXT_LINE_FORMAT.format(
                    name=ch["name"], url=ln["url"]))
                total += 1
    out.write_text("\n".join(lines) + "\n", encoding=config.M3U_ENCODING)
    print(f"[OK] 已生成 {out}（{total} 条线路）")
    return out
