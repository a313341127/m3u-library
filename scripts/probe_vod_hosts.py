# -*- coding: utf-8 -*-
"""VOD 线路主机国内视角测速（CN vantage host speed probe）。

背景：影视线路的排序由 CI(境外) 的测速/体检决定，但真正看片的是中国大陆网络。
境外/假国内 CDN（如 hn.bfvvs.com 清单挂国内 CDN、分片实为海外 142.248.x）在 CI
测速很快，国内实际只有 ~90KB/s —— 全库 194/300 热门电影首线路都指向它，
用户端「影视一直卡」的根因。

本脚本从本机（中国大陆网络）对「线路数最多的 TOP 主机」逐个实测分片吞吐，
产出 data/vod_host_speed.json：
    {"updated_at": ..., "hosts": {"host[:port]": {"kb": 速率KB/s, "status": "ok"|"dead"}}}

generate_movies_json._sort_sources 读该表排序：实测快(≥400KB/s) >
未测 > 中(150~400) > 慢(<150) > 实测死(DNS失败/取不到分片)。
同一档内保持原顺序（CI 测速序）。只排序不剔除——避免境外体检误杀重演。

用法：python scripts/probe_vod_hosts.py [TOP_N]   # 默认 60
"""
import json
import os
import sys
import time
import socket
import sqlite3
import urllib.request
import urllib.error
from urllib.parse import urlparse, quote
from collections import Counter
import concurrent.futures

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "media.db")
OUT = os.path.join(ROOT, "data", "vod_host_speed.json")

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
socket.setdefaulttimeout(12)

FAST_KB = 400    # ≥ 视为快源（≈2.5Mbps 以上可流畅播）
MID_KB = 150     # 150~400 勉强能看
WARM_BYTES = 256 * 1024     # 预热：剔除 TLS 握手/慢启动对速率的稀释
MEAS_BYTES = 1536 * 1024    # 预热后测速窗口（稳态吞吐）
MEAS_SECONDS = 12           # 稳态测速窗口上限


def _first_seg(playlist_url):
    """取清单里第一个分片 URL（处理一级/二级清单）。"""
    req = urllib.request.Request(playlist_url, headers={"User-Agent": UA})
    body = urllib.request.urlopen(req, timeout=12).read().decode("utf-8", "ignore")
    base = playlist_url.rsplit("/", 1)[0]
    lines = [l.strip() for l in body.splitlines() if l.strip() and not l.startswith("#")]
    url_ = lines[0] if lines else None
    if not url_:
        return None
    if not url_.startswith("http"):
        url_ = base + "/" + url_.lstrip("/")
    # 二级清单（无 ts 后缀且仍是 m3u8）再进一层
    p = urlparse(url_)
    if p.path.endswith(".m3u8"):
        return _first_seg(url_)
    # 分片 URL 里的非法控制字符做最小修复（个别源站文件名带混淆字符）
    if any(ord(c) < 32 for c in p.path):
        url_ = "%s://%s%s" % (p.scheme, p.netloc, quote(p.path, safe="/"))
    return url_


def probe_host(netloc, samples):
    """对单个主机测速：取第一个能拿到分片的样例，下载 ~400KB 计速。"""
    result = {"kb": 0.0, "status": "dead"}
    for url_ in samples:
        try:
            seg = _first_seg(url_)
        except urllib.error.HTTPError:
            continue
        except Exception:
            continue
        if not seg:
            continue
        t0 = time.time()
        try:
            req = urllib.request.Request(
                seg, headers={"User-Agent": UA, "Referer": urlparse(url_).scheme + "://" + urlparse(url_).netloc + "/"})
            r = urllib.request.urlopen(req, timeout=25)
            n = 0
            # 预热阶段：吞掉前 256KB（含 TLS 握手/慢启动），不计入速率
            warm = 0
            while warm < WARM_BYTES:
                b = r.read(65536)
                if not b:
                    break
                warm += len(b)
                n += len(b)
            if warm < WARM_BYTES:
                # 分片比预热窗还小：整段当稳态样本（小分片一般也够 100KB+）
                dt = max(time.time() - t0, 0.1)
                if warm > 80 * 1024:
                    result = {"kb": round(warm / 1024 / dt, 1), "status": "ok"}
                return netloc, result
            # 稳态测速
            n = 0
            t1 = time.time()
            while n < MEAS_BYTES and (time.time() - t1) < MEAS_SECONDS:
                b = r.read(65536)
                if not b:
                    break
                n += len(b)
            dt = max(time.time() - t1, 0.1)
            if n > 100 * 1024:
                result = {"kb": round(n / 1024 / dt, 1), "status": "ok"}
                return netloc, result
            # 稳态窗口没拿到足够数据：继续换样例
        except Exception:
            continue
    return netloc, result


def main():
    top_n = int(sys.argv[1]) if len(sys.argv) > 1 else 60
    con = sqlite3.connect("file:%s?mode=ro" % DB, uri=True)
    rows = con.execute(
        "SELECT url, COUNT(*) FROM resources "
        "WHERE category IN ('movie','tv','variety','anime') AND url LIKE 'http%' "
        "GROUP BY url").fetchall()
    con.close()
    host_urls = {}
    for url_, cnt in rows:
        nl = urlparse(url_).netloc.lower()
        if nl:
            host_urls.setdefault(nl, []).append((url_, cnt))
    # 主机按「线路总数」排序，取 TOP_N
    ranked = sorted(host_urls.items(), key=lambda kv: -sum(c for _, c in kv[1]))
    targets = ranked[:top_n]
    print("探测 %d/%d 个主机（覆盖线路 %d/%d）..." % (
        len(targets), len(host_urls),
        sum(sum(c for _, c in v) for _, v in targets),
        sum(sum(c for _, c in v) for _, v in host_urls.items())))

    jobs = []
    for nl, urls in targets:
        # 每主机取 2 个样例（线路数最多的优先）
        samples = [u for u, _ in sorted(urls, key=lambda x: -x[1])[:2]]
        jobs.append((nl, samples))

    out = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as ex:
        futs = [ex.submit(probe_host, nl, s) for nl, s in jobs]
        for f in concurrent.futures.as_completed(futs):
            nl, res = f.result()
            out[nl] = res
            tag = "%.0fKB/s" % res["kb"] if res["status"] == "ok" else res["status"]
            print("  %-32s %s" % (nl, tag))

    ok = sum(1 for v in out.values() if v["status"] == "ok")
    fast = sum(1 for v in out.values() if v["status"] == "ok" and v["kb"] >= FAST_KB)
    slow = sum(1 for v in out.values() if v["status"] == "ok" and v["kb"] < MID_KB)
    dead = sum(1 for v in out.values() if v["status"] == "dead")
    payload = {
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "vantage": "cn-local",
        "fast_kb": FAST_KB, "mid_kb": MID_KB,
        "ok": ok, "fast": fast, "slow": slow, "dead": dead,
        "hosts": out,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    print("完成: ok=%d fast=%d slow=%d dead=%d -> %s" % (ok, fast, slow, dead, OUT))


if __name__ == "__main__":
    main()
