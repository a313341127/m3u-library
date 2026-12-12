# -*- coding: utf-8 -*-
"""直播线路国内视角探测（本机 = 中国大陆网络）

背景：线路体检在 GitHub Actions（境外）跑，对国内运营商/地方 CDN 的探测结论
不可信（探测不到 -> 误判死/排序失真）。直播频道的线路健康必须用国内视角测。

本脚本从 media.db 的 live 表取全部线路，本机并发 HTTP 探测（取清单头判断
是否 #EXTM3U），结果写 data/live_probe.json：
    {"updated_at": "...", "vantage": "cn-local", "urls": {url: true/false}}

generate_movies_json.build_live 据此把「国内实测可播」的线路排到每频道最前，
解决境外线路（CI 可达但国内连不上）被排到首位导致"打不开"的问题。

用法：python scripts/probe_live_cn.py
"""
import collections
import concurrent.futures as cf
import json
import os
import sqlite3
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "media.db")
OUT = os.path.join(ROOT, "data", "live_probe.json")

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
TIMEOUT = 8


def probe_url(url):
    """返回 (url, ok)。200 且 m3u8 头合法 / mp4 ts 直链 2xx/3xx 都算可播。"""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        # 不跟随重定向：302 到另一 m3u8 也算"可达"（播放器会自己跟）
        opener = urllib.request.build_opener(_NoRedirect())
        r = opener.open(req, timeout=TIMEOUT)
        code = r.status
        head = r.read(64).decode("utf-8", "ignore")
        if 200 <= code < 400:
            low = url.lower().split("?")[0]
            if low.endswith((".m3u8", ".m3u")):
                return url, "#extm3u" in head.lower()
            return url, True
        return url, False
    except urllib.error.HTTPError as e:
        # 3xx = 重定向（播放器会自己跟随）→ 算可达。此前把 302 误判成死，
        # 导致 107.150.60.122 这类重定向型源被错杀（实际国内直连 200 可播）。
        if 300 <= e.code < 400:
            return url, True
        return url, False
    except Exception:
        return url, False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def main():
    con = sqlite3.connect(DB)
    urls = [r[0] for r in con.execute("SELECT DISTINCT url FROM live WHERE url LIKE 'http%'")]
    con.close()
    print("待探测线路 %d 条（超时 %ss）..." % (len(urls), TIMEOUT))
    t0 = time.time()
    out = {}
    done = 0
    with cf.ThreadPoolExecutor(max_workers=64) as ex:
        for url, ok in ex.map(probe_url, urls):
            out[url] = ok
            done += 1
            if done % 200 == 0:
                print("  %d/%d (%.0fs)" % (done, len(urls), time.time() - t0))
    ok_n = sum(1 for v in out.values() if v)
    payload = {
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "vantage": "cn-local",
        "ok": ok_n,
        "total": len(out),
        "urls": out,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    print("[OK] 写入 %s：可播 %d/%d（%.1fs）" % (OUT, ok_n, len(out), time.time() - t0))
    # 按域名汇总，便于看哪些源站整站不可达
    by_host = collections.Counter()
    from urllib.parse import urlparse
    for u, ok in out.items():
        by_host[urlparse(u).netloc] += 0 if ok else 1
    dead_hosts = [(h, c) for h, c in by_host.items() if c]
    dead_hosts.sort(key=lambda x: -x[1])
    print("本机不可达线路 TOP 域名:")
    for h, c in dead_hosts[:10]:
        print("   %-40s %d 条" % (h, c))


if __name__ == "__main__":
    main()
