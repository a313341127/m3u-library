# -*- coding: utf-8 -*-
"""播放线路域名体检

按域名聚合所有播放地址，抽样探测每个域名在三种取流方式下的可用性：
  1. direct  —— 浏览器裸直连（用户浏览器在中国大陆的实际路径）
  2. refer   —— 浏览器直连并带同源 Referer（绕过部分防盗链）
  3. proxy   —— Cloudflare Worker 服务端中转（/proxy?u=，可自定义 Referer/UA）

结果写入 data/host_health.json（进 git，供 generator/web.py 在生成页面时
把「已知可用」的线路排到最前、把「全线已死」的线路直接隐藏，避免用户点了才发现播不了）。

用法：
    python scripts/check_source_health.py            # 全量，域名级抽样
    python scripts/check_source_health.py --top 40   # 只测前 40 个域名
    python scripts/check_source_health.py --samples 2 --workers 16
"""
import argparse
import collections
import concurrent.futures as cf
import ipaddress
import json
import os
import socket
import sqlite3
import ssl
import sys
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "media.db")
OUT = os.path.join(ROOT, "data", "host_health.json")

# 线上 worker 中转入口（Pages 部署地址）
PROXY_ORIGIN = os.environ.get("HEALTH_PROXY_ORIGIN", "https://qinjin.pages.dev")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")

_ctx = ssl.create_default_context()
_ctx.check_hostname = False
_ctx.verify_mode = ssl.CERT_NONE

# ---------------------------------------------------------------------------
# 国内视角修正（2026-12-12）
# ---------------------------------------------------------------------------
# 背景：体检在 GitHub Actions（海外机房）跑，direct=200 只代表"海外能直连"。
# 大量聚合源站解析到境外 IP（如 209.142.71.101 / 198.13.x / 185.170.x），
# 海外测 direct 永远是 200，但国内手机/车机根本连不上 -> 用户点了"打不开"。
# 修正：对解析到境外 IP 的域名，direct 不可信，强制降级为 proxy（走 CF 中转）。
# 判断依据：域名解析 IP 是否落在下面这些"中国大陆主要 IP 段"内。
# 用 ipaddress 前缀匹配；列表以 /8~/12 粗粒度覆盖主流国内 ISP/CDN，
# 宁可把个别国内小段误判为境外（走中转，慢但能播），也不放境外源冒充直连（打不开）。
_CN_NETWORKS = [
    ipaddress.ip_network(c) for c in (
        # 中国电信 / 联通 / 移动 主要段
        "1.0.1.0/24", "1.0.2.0/23", "1.0.8.0/21", "1.2.4.0/22", "1.8.0.0/16",
        "14.0.0.0/8", "27.0.0.0/8", "36.0.0.0/8", "39.0.0.0/8", "42.0.0.0/8",
        "49.0.0.0/8", "58.0.0.0/8", "59.0.0.0/8", "60.0.0.0/8", "61.0.0.0/8",
        "110.0.0.0/8", "111.0.0.0/8", "112.0.0.0/8", "113.0.0.0/8", "114.0.0.0/8",
        "115.0.0.0/8", "116.0.0.0/8", "117.0.0.0/8", "118.0.0.0/8", "119.0.0.0/8",
        "120.0.0.0/8", "121.0.0.0/8", "122.0.0.0/8", "123.0.0.0/8", "124.0.0.0/8",
        "125.0.0.0/8", "182.0.0.0/8", "183.0.0.0/8", "211.0.0.0/8", "218.0.0.0/8",
        "219.0.0.0/8", "220.0.0.0/8", "221.0.0.0/8", "222.0.0.0/8", "223.0.0.0/8",
        # 阿里云 / 腾讯云 / 百度云 / 华为云 等国内云 CDN
        "47.0.0.0/8", "101.0.0.0/8", "106.0.0.0/8", "107.0.0.0/8", "129.0.0.0/8",
        "139.0.0.0/8", "150.0.0.0/8", "152.0.0.0/8", "162.0.0.0/8", "180.0.0.0/8",
        "116.0.0.0/8", "119.0.0.0/8", "124.0.0.0/8", "182.0.0.0/8",
    )
]
# 这些域名特征本身就是国内可直连平台，跳过境外 IP 判断（避免误伤）
_DOMESTIC_HINTS = ("qq.com", "iqiyi.com", "youku.com", "mgtv.com", "sohu.com",
                   "bilibili.com", "b23.tv", "163.com", "126.net", "gtimg.com",
                   ".cn", "aliyun", "upyun", "qncdn", "baofeng", "fengbao")

_ip_cache = {}


def _is_cn_host(host: str) -> bool:
    """域名是否解析到中国大陆 IP。无法解析或非国内 IP 返回 False。
    结果按域名缓存（同一次体检内复用）。"""
    if host in _ip_cache:
        return _ip_cache[host]
    if any(k in host.lower() for k in _DOMESTIC_HINTS):
        _ip_cache[host] = True
        return True
    result = False
    try:
        # host 可能带端口（如 101.66.194.205:9901），先剥掉端口
        bare = host.split(":")[0] if not host.startswith("[") else host.split("]")[0] + "]"
        try:
            bare_ip = ipaddress.ip_address(bare)  # host 本身就是 IP
            ips = {str(bare_ip)}
        except ValueError:
            infos = socket.getaddrinfo(host.split(":")[0], 443, socket.AF_INET)
            ips = {x[4][0] for x in infos}
        # 只要有一个 IP 在国内段，就认为国内可达（CDN 多线）
        for ip in ips:
            addr = ipaddress.ip_address(ip)
            if any(addr in net for net in _CN_NETWORKS):
                result = True
                break
    except Exception:
        result = False
    _ip_cache[host] = result
    return result


def _opener(use_local_proxy: bool):
    """本地跑脚本时 pages.dev 需要走代理；CI 里直连即可。"""
    handlers = [urllib.request.HTTPSHandler(context=_ctx)]
    p = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or ""
    if use_local_proxy and p:
        handlers.insert(0, urllib.request.ProxyHandler({"http": p, "https": p}))
    return urllib.request.build_opener(*handlers)


def _status(url, use_local_proxy=False, referer=None, timeout=12):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "*/*",
        **({"Referer": referer} if referer else {}),
    })
    try:
        r = _opener(use_local_proxy).open(req, timeout=timeout)
        r.read(2048)
        return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception as e:
        return type(e).__name__


def is_ok(st):
    return isinstance(st, int) and 200 <= st < 400


def probe_host(host, urls):
    """返回该域名在三种方式下的最佳状态。urls 为该域名下抽样出的地址。"""
    own = "https://%s/" % host
    res = {"direct": None, "refer": None, "proxy": None}
    for u in urls:
        if res["direct"] is None or not is_ok(res["direct"]):
            st = _status(u, False)
            res["direct"] = st if is_ok(st) or res["direct"] is None else res["direct"]
        if not is_ok(res["direct"]):
            st = _status(u, False, referer=own)
            res["refer"] = st if is_ok(st) or res["refer"] is None else res["refer"]
        pu = PROXY_ORIGIN + "/proxy?u=" + urllib.parse.quote(u, safe="")
        st = _status(pu, True, timeout=25)
        res["proxy"] = st if is_ok(st) or res["proxy"] is None else res["proxy"]
        if all(is_ok(v) for v in res.values() if v is not None) and is_ok(res["direct"]):
            break
    # 国内视角修正：体检在海外 CI 跑，direct=200 只代表"海外能直连"。
    # 境外 IP 域名（如 209.142.71.101）国内手机/车机连不上 -> 用户点了"打不开"。
    # 这类域名的 direct 不可信：proxy 可达则降级为 proxy（走 CF 中转，能播），
    # proxy 也不可达则整条标死，避免被当成"最优线路"选进 best.m3u。
    cn = _is_cn_host(host)
    res["cn"] = cn
    if not cn:
        res["overseas"] = True
        if is_ok(res["direct"]):
            res["direct"] = "overseas"  # 海外直连假象，不作数
        usable = [v for v in (res["refer"], res["proxy"]) if is_ok(v)]
        # 境外域名只认 refer/proxy（经中转），不认 direct
        res["ok"] = bool(usable)
        res["best"] = ("refer" if is_ok(res["refer"]) else
                       "proxy" if is_ok(res["proxy"]) else "none")
    else:
        res["ok"] = any(is_ok(v) for v in (res["direct"], res["refer"], res["proxy"]))
        res["best"] = ("direct" if is_ok(res["direct"]) else
                       "refer" if is_ok(res["refer"]) else
                       "proxy" if is_ok(res["proxy"]) else "none")
    return host, res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--top", type=int, default=0, help="只测条数最多的前 N 个域名（0=全部）")
    ap.add_argument("--samples", type=int, default=2, help="每个域名抽样地址数")
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--min-urls", type=int, default=3, help="少于该条数的域名不测")
    args = ap.parse_args()

    db = sqlite3.connect(DB)
    rows = list(db.execute(
        "select url from resources where url like 'http%' "
        "union all select url from live where url like 'http%'"))
    cnt = collections.Counter()
    samples = collections.defaultdict(list)
    for (u,) in rows:
        host = urllib.parse.urlparse(u).netloc
        if not host:
            continue
        cnt[host] += 1
        if len(samples[host]) < args.samples:
            samples[host].append(u)

    hosts = [h for h, c in cnt.most_common() if c >= args.min_urls]
    if args.top:
        hosts = hosts[:args.top]
    print("域名总数 %d，本次体检 %d 个（覆盖 %d 条地址）"
          % (len(cnt), len(hosts), sum(cnt[h] for h in hosts)))

    out = {}
    t0 = time.time()
    done = 0
    with cf.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(probe_host, h, samples[h]): h for h in hosts}
        for f in cf.as_completed(futs):
            h = futs[f]
            try:
                host, res = f.result()
            except Exception as e:
                host, res = h, {"direct": type(e).__name__, "refer": None,
                                "proxy": None, "ok": False, "best": "none"}
            res["urls"] = cnt[host]
            out[host] = res
            done += 1
            if done % 20 == 0:
                print("  %d/%d  用时 %.0fs" % (done, len(hosts), time.time() - t0))

    # 增量合并：未测到的域名保留上次结论
    if os.path.exists(OUT):
        try:
            with open(OUT, "r", encoding="utf-8") as f:
                old = json.load(f)
            for h, v in old.get("hosts", {}).items():
                out.setdefault(h, v)
        except Exception:
            pass

    ok = sum(1 for v in out.values() if v.get("ok"))
    covered = sum(v.get("urls", 0) for v in out.values() if v.get("ok"))
    total = sum(v.get("urls", 0) for v in out.values())
    payload = {
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "proxy_origin": PROXY_ORIGIN,
        "hosts": out,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    print("写入 %s" % OUT)

    # 境外域名清单（供部署期写入 output/proxy_hosts.json，worker 据此改走中转）。
    # 只列 overseas=True 且 proxy 可用的域名——这些域名 direct 是海外假象，
    # 国内客户端必须经 CF /proxy 才能播。worker 每次播放读这份清单判断。
    overseas = sorted(h for h, v in out.items()
                      if v.get("overseas") and is_ok(v.get("proxy")))
    ov_path = os.path.join(ROOT, "data", "proxy_hosts.json")
    with open(ov_path, "w", encoding="utf-8") as f:
        json.dump({"updated_at": payload["updated_at"], "hosts": overseas}, f,
                  ensure_ascii=False, indent=1)
    print("写入 %s（境外需中转域名 %d 个）" % (ov_path, len(overseas)))
    print("可用域名 %d/%d，覆盖地址 %d/%d (%.1f%%)"
          % (ok, len(out), covered, total, 100.0 * covered / max(total, 1)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
