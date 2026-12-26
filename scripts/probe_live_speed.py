# -*- coding: utf-8 -*-
"""直播线路国内视角吞吐测速（CN vantage live line speed probe）。

背景：probe_live_cn.py 只测「可达性」（清单头能不能拉到），不测吞吐。
一条线路清单秒开但稳态只有 ~100KB/s，照样被排到频道首位 —— 用户端
「直播能出画面但一卡一卡」的主因。本脚本对线上 live.m3u 里的每条线路
实测分片稳态下载速率，产出 data/live_speed.json：
    {"updated_at":..., "vantage":"cn-local",
     "urls": {url: {"kb": 速率KB/s, "status": "ok"|"dead"|"timeout"}}}

generate_movies_json.build_live._lrank 据此在可达档内细分：
    实测快(≥400KB/s) > 未测 > 中(150~400) > 实测慢(<150)。
timeout 单独标记（临时抖动），生成器不改判其可达性结论，避免误杀。

用法：python scripts/probe_live_speed.py [m3u路径|URL]   # 缺省拉线上清单
"""
import json
import os
import re
import sys
import time
import socket
import threading
import urllib.request
import urllib.error
from urllib.parse import urlparse, quote
import concurrent.futures

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data", "live_speed.json")
DEFAULT_M3U = "https://production.qinjin.pages.dev/live.m3u"

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
socket.setdefaulttimeout(12)

FAST_KB = 400    # ≥ 快源（可流畅播放直播）
MID_KB = 150     # 150~400 勉强能看（会有缓冲感）
WARM_BYTES = 256 * 1024     # 预热：剔除 TLS 握手/慢启动对速率的稀释
WARM_SECONDS = 15           # 预热墙钟上限（滴水式慢源没有稳态，不值得等满窗）
MEAS_BYTES = 1536 * 1024    # 预热后测速窗口（稳态吞吐）
MEAS_SECONDS = 12           # 稳态测速窗口上限
HARD_BUDGET = 45            # 单线路硬预算（秒）：DNS 卡死/自引用清单死循环兜底


def probe_url_guarded(url_):
    """probe_url 的硬超时守护：socket timeout 不覆盖 DNS 解析，自引用清单
    会无限递归，两类卡死都会拖死线程池。守护线程 45s 后放行（按 timeout 记）。"""
    box = {}
    t = threading.Thread(target=lambda: box.setdefault("r", probe_url(url_)), daemon=True)
    t.start()
    t.join(HARD_BUDGET)
    if "r" in box:
        return box["r"]
    return url_, {"kb": 0.0, "status": "timeout"}


def _fetch(url_):
    req = urllib.request.Request(url_, headers={"User-Agent": UA})
    return urllib.request.urlopen(req, timeout=10).read()


def _first_seg(playlist_url):
    """取清单里第一个分片 URL（处理一级/二级清单）。"""
    body = _fetch(playlist_url).decode("utf-8", "ignore")
    if "#extm3u" not in body.lower():
        return None, False  # 不是合法清单
    base = playlist_url.rsplit("/", 1)[0]
    lines = [l.strip() for l in body.splitlines() if l.strip() and not l.startswith("#")]
    url_ = lines[0] if lines else None
    if not url_:
        return None, True
    if not url_.startswith("http"):
        url_ = base + "/" + url_.lstrip("/")
    p = urlparse(url_)
    if p.path.endswith(".m3u8"):
        return _first_seg(url_)
    if any(ord(c) < 32 for c in p.path):
        url_ = "%s://%s%s" % (p.scheme, p.netloc, quote(p.path, safe="/"))
    return url_, True


def probe_url(url_):
    """返回 (url, result)。result: {"kb":…, "status": ok|dead|timeout}"""
    try:
        seg, valid = _first_seg(url_)
        if not valid:
            return url_, {"kb": 0.0, "status": "dead"}
        if not seg:
            return url_, {"kb": 0.0, "status": "dead"}
        req = urllib.request.Request(seg, headers={"User-Agent": UA})
        r = urllib.request.urlopen(req, timeout=15)
        t0 = time.time()
        warm = 0
        while warm < WARM_BYTES and (time.time() - t0) < WARM_SECONDS:
            b = r.read(65536)
            if not b:
                break
            warm += len(b)
        if warm < WARM_BYTES:
            # 预热没灌满：整段当稳态样本（超过 80KB 才够算速率，否则视为死/太慢）
            dt = max(time.time() - t0, 0.1)
            if warm > 80 * 1024:
                return url_, {"kb": round(warm / 1024 / dt, 1), "status": "ok"}
            return url_, {"kb": 0.0, "status": "dead"}
        n = 0
        t1 = time.time()
        while n < MEAS_BYTES and (time.time() - t1) < MEAS_SECONDS:
            b = r.read(65536)
            if not b:
                break
            n += len(b)
        dt = max(time.time() - t1, 0.1)
        if n > 100 * 1024:
            return url_, {"kb": round(n / 1024 / dt, 1), "status": "ok"}
        return url_, {"kb": 0.0, "status": "dead"}
    except urllib.error.HTTPError:
        return url_, {"kb": 0.0, "status": "dead"}
    except (socket.timeout, TimeoutError):
        return url_, {"kb": 0.0, "status": "timeout"}
    except (ConnectionResetError, ConnectionAbortedError):
        return url_, {"kb": 0.0, "status": "dead"}
    except OSError as e:
        # 10060/10054 等网络层错误里，超时类单独标记
        import errno
        if e.errno in (errno.ETIMEDOUT, errno.ECONNRESET, 10060, 10054):
            return url_, {"kb": 0.0, "status": "timeout"}
        return url_, {"kb": 0.0, "status": "dead"}
    except Exception:
        return url_, {"kb": 0.0, "status": "dead"}


def load_lines():
    """从 m3u（本地路径或 URL）取全部 (频道名, 线路URL)。"""
    if re.match(r"^https?://", M3U_SRC):
        body = _fetch(M3U_SRC).decode("utf-8", "ignore")
    else:
        body = open(M3U_SRC, encoding="utf-8", errors="ignore").read()
    pairs = []
    lines = body.splitlines()
    for i, l in enumerate(lines):
        if l.startswith("#EXTINF"):
            url_ = lines[i + 1].strip() if i + 1 < len(lines) and lines[i + 1].strip() and not lines[i + 1].startswith("#") else ""
            if url_.startswith("http"):
                pairs.append((l.rsplit(",", 1)[-1].strip(), url_))
    return pairs


def main():
    pairs = load_lines()
    urls = []
    seen = set()
    for _, u in pairs:
        if u not in seen:
            seen.add(u)
            urls.append(u)
    print("清单线路 %d 条（去重 %d 条），开始国内视角吞吐测速..." % (len(pairs), len(urls)), flush=True)

    out = {}
    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as ex:
        futs = {ex.submit(probe_url_guarded, u): u for u in urls}
        for f in concurrent.futures.as_completed(futs):
            u, res = f.result()
            out[u] = res
            done += 1
            if done % 50 == 0:
                print("  进度 %d/%d" % (done, len(urls)), flush=True)

    ok = [v["kb"] for v in out.values() if v["status"] == "ok"]
    dead = sum(1 for v in out.values() if v["status"] == "dead")
    tmo = sum(1 for v in out.values() if v["status"] == "timeout")
    fast = sum(1 for kb in ok if kb >= FAST_KB)
    mid = sum(1 for kb in ok if MID_KB <= kb < FAST_KB)
    slow = sum(1 for kb in ok if kb < MID_KB)
    ok.sort(reverse=True)
    payload = {
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "vantage": "cn-local",
        "fast_kb": FAST_KB, "mid_kb": MID_KB,
        "ok": len(ok), "fast": fast, "mid": mid, "slow": slow,
        "dead": dead, "timeout": tmo,
        "urls": out,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    print("完成: ok=%d (fast=%d mid=%d slow=%d) dead=%d timeout=%d -> %s" % (
        len(ok), fast, mid, slow, dead, tmo, OUT))
    if ok:
        print("速率分布: P50=%.0f P25=%.0f P75=%.0f KB/s | TOP5: %s" % (
            ok[len(ok)//2], ok[len(ok)//4], ok[len(ok)*3//4],
            ", ".join("%.0f" % x for x in ok[:5])))


if __name__ == "__main__":
    M3U_SRC = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_M3U
    main()
