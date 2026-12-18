#!/usr/bin/env python3
"""
Paseo scraper.

Pulls the next few days of events from The Boston Calendar
(https://www.thebostoncalendar.com) and writes:

  site/data/events.json   every event, with times, venue, price, tags, walk time
  site/data/routes.json   walking route shapes from home to each venue

It is polite on purpose: one request at a time, a pause between requests,
and a cache (data/cache/) so each event page is fetched once and only
refreshed every few days. Walking routes are cached per venue forever.

Usage:
  python scraper/scrape.py              # normal daily run
  python scraper/scrape.py --workers 3  # first run, a bit faster
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from zoneinfo import ZoneInfo

import requests
from bs4 import BeautifulSoup

try:
    import lxml  # noqa: F401
    PARSER = "lxml"
except ImportError:  # pragma: no cover
    PARSER = "html.parser"

ROOT = Path(__file__).resolve().parent.parent
CFG = json.loads((ROOT / "config.json").read_text())
HOME = CFG["home"]
TZ = ZoneInfo("America/New_York")
BASE = "https://www.thebostoncalendar.com"
# FOSSGIS walking router (OpenStreetMap data). The "driving" path segment is
# what this server expects; the routed-foot host makes it a walking route.
OSRM = "https://routing.openstreetmap.de/routed-foot/route/v1/driving"
CACHE = ROOT / "data" / "cache"
OUT = ROOT / "site" / "data"

SESSION = requests.Session()
SESSION.headers["User-Agent"] = CFG.get("user_agent", "Paseo personal events map")
_lock = threading.Lock()


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def get(url: str, tries: int = 3, timeout: int = 45) -> str | None:
    for attempt in range(tries):
        try:
            r = SESSION.get(url, timeout=timeout)
            if r.status_code == 200:
                return r.text
            if r.status_code in (404, 410):
                return None
            log(f"  HTTP {r.status_code} for {url}")
        except requests.RequestException as exc:
            log(f"  error for {url}: {exc}")
        time.sleep(3 * (attempt + 1))
    return None


def load_cache(name: str, default):
    p = CACHE / name
    if p.exists():
        try:
            return json.loads(p.read_text())
        except json.JSONDecodeError:
            log(f"  cache {name} unreadable, starting fresh")
    return default


def write_json(path: Path, obj, pretty: bool = False):
    path.parent.mkdir(parents=True, exist_ok=True)
    if pretty:
        text = json.dumps(obj, ensure_ascii=False, indent=1)
    else:
        text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text)
    tmp.replace(path)


def clean(s: str | None) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


TIME_RE = re.compile(r"(\d{1,2}):(\d{2})\s*([ap])m?\b", re.I)


def to_hhmm(text: str | None) -> str | None:
    m = TIME_RE.search(text or "")
    if not m:
        return None
    h, mi, ap = int(m.group(1)), int(m.group(2)), m.group(3).lower()
    if ap == "p" and h != 12:
        h += 12
    if ap == "a" and h == 12:
        h = 0
    return f"{h:02d}:{mi:02d}"


def infer_date(ref: dt.date, month: int, day: int) -> str:
    year = ref.year + (1 if (month, day) < (ref.month, ref.day) else 0)
    try:
        return dt.date(year, month, day).isoformat()
    except ValueError:
        return None


# --------------------------------------------------------------------------
# Day listing pages: /events?day=D&month=M&year=Y
# Each listing carries schema.org microdata, including map coordinates.
# --------------------------------------------------------------------------
def parse_day(html: str, day: dt.date) -> dict:
    soup = BeautifulSoup(html, PARSER)
    out: dict = {}
    for li in soup.select("#events li.event"):
        a = li.select_one("h3 a[href*='/events/']")
        if not a:
            continue
        slug = a["href"].split("/events/")[-1].split("?")[0].strip("/")
        if not slug:
            continue

        def meta(prop):
            el = li.select_one(f"meta[itemprop='{prop}']")
            return clean(el.get("content")) if el is not None and el.get("content") else None

        tp = li.select_one("p.time")
        ttext = clean(tp.get_text(" ")) if tp else ""
        until = None
        if tp is not None and tp.find("i"):
            m = re.search(r"(\d{1,2})/(\d{1,2})", tp.find("i").get_text())
            if m:
                until = infer_date(day, int(m.group(1)), int(m.group(2)))
        after_year = ttext.split(str(day.year), 1)[-1] if str(day.year) in ttext else ttext
        img = li.select_one("img")
        loc = li.select_one("p.location")
        item = {
            "title": clean(a.get_text()),
            "time": None if until else to_hhmm(after_year),
            "until": until,
            "venue": clean(loc.get_text()) if loc else meta("name"),
            "lat": meta("latitude"),
            "lng": meta("longitude"),
            "street": meta("streetAddress"),
            "locality": meta("addressLocality"),
            "thumb": img.get("src") if img is not None else None,
        }
        if slug in out:  # sponsored copies appear twice; keep whatever each one has
            for k, v in item.items():
                if v and not out[slug].get(k):
                    out[slug][k] = v
        else:
            out[slug] = item
    return out


# --------------------------------------------------------------------------
# Event detail pages: /events/<slug>
# --------------------------------------------------------------------------
def labeled(root, label: str):
    b = root.find("b", string=re.compile(rf"^\s*{re.escape(label)}", re.I))
    if b is None:
        return None, None
    p = b.find_parent(["p", "div"])
    if p is None:
        return None, None
    text = clean(p.get_text(" "))
    text = clean(re.sub(rf"^\s*{re.escape(label)}\s*:?", "", text, flags=re.I))
    return p, text


def parse_ae(s: str | None):
    try:
        return dt.datetime.strptime(clean(s), "%m/%d/%Y %H:%M:%S")
    except (TypeError, ValueError):
        return None


def parse_detail(html: str) -> dict:
    soup = BeautifulSoup(html, PARSER)
    c = soup.select_one("#container") or soup
    d: dict = {}

    h1 = c.select_one("h1")
    d["title"] = clean(h1.get_text()) if h1 else None

    ae = c.select_one(".addeventatc")

    def ae_text(cls):
        el = ae.select_one(f".{cls}") if ae is not None else None
        return clean(el.get_text()) if el is not None else None

    start, end = parse_ae(ae_text("start")), parse_ae(ae_text("end"))
    d["start"] = start.isoformat(timespec="minutes") if start else None
    d["end"] = end.isoformat(timespec="minutes") if end else None
    d["all_day"] = (ae_text("all_day_event") or "").lower() == "true"

    info = c.select_one("#event_info") or c
    itext = clean(info.get_text(" "))
    m = re.search(r"Repeats\s+(daily|weekly|monthly|yearly|every\s+\w+(?:\s+\w+)?)", itext, re.I)
    d["repeats"] = m.group(1).lower() if m else None

    loc = c.select_one("[itemprop='location']")

    def ip(prop):
        el = loc.select_one(f"[itemprop='{prop}']") if loc is not None else None
        return clean(el.get_text()) if el is not None else None

    d["venue"] = ip("name")
    d["street"] = ip("streetAddress")
    d["locality"] = ip("addressLocality")
    d["postal"] = ip("postalCode")

    _, adm = labeled(info, "Admission")
    d["admission"] = adm
    _, cats = labeled(info, "Categories")
    d["categories"] = [clean(x) for x in cats.split(",") if clean(x)] if cats else []
    wp, _ = labeled(info, "Event website")
    a = wp.find("a") if wp is not None else None
    d["website"] = a.get("href") if a is not None else None

    desc = c.select_one("#event_description")
    d["description"] = clean(desc.get_text(" "))[:320] if desc is not None else ""
    img = c.select_one("#event_photo img")
    d["image"] = img.get("src") if img is not None else None
    return d


# --------------------------------------------------------------------------
# Price
# --------------------------------------------------------------------------
NOT_ADMISSION = re.compile(
    r"(gluten|alcohol|sugar|dairy|nut|smoke|scent|cruelty|fragrance)[- ]free"
    r"|free\s+(parking|drinks?|beer|food|snacks?|gifts?|swag|wi-?fi|shuttle|coffee|refreshments?|samples?|t-?shirts?)",
    re.I,
)


QUALIFIED_FREE = re.compile(
    r"(kids?|children|child|members?|students?|seniors?|veterans?|military|infants?|toddlers?|under\s*\d+|ages?\s*\d+|\d+\s*(and|&|or)\s*under)[^,;.)]{0,25}\bfree\b"
    r"|\bfree\b[^,;.)]{0,25}\b(for|to)\s+(kids?|children|members?|students?|seniors?|veterans?|under|ages?)",
    re.I,
)
KID_DESC = re.compile(r"\b(for kids|for children|ages \d|toddlers?|families with|kids ages|children ages|little ones|grades? \d)\b", re.I)


def parse_price(admission: str | None, cats: list[str]) -> dict:
    raw = clean(admission)
    raw = re.sub(r"^\$\s*(?=[A-Za-z])", "", raw)  # the site prefixes text prices with "$"
    if raw.lower().strip(" .") in ("unknown", "n/a", "na", "tbd", "tba", "-", "?", "none"):
        raw = ""
    low = NOT_ADMISSION.sub("", raw.lower())
    no_cover = bool(re.search(r"pay as you go|pay per (order|item|drink)|no cover|pay for what", low))
    donation = bool(re.search(r"donat|pay what|pwyc|sliding scale", low)) or no_cover
    nums = [float(x.replace(",", "")) for x in re.findall(r"\$\s*(\d[\d,]*(?:\.\d+)?)", raw)]
    # "kids under 12 free" or "free for members" doesn't make the event free for us
    open_free = bool(re.search(r"\bfree\b", QUALIFIED_FREE.sub(" ", low)))
    if nums and min(nums) > 0 and not open_free and not donation:
        free = False
    else:
        free = "FREE" in cats or open_free or donation or (bool(nums) and min(nums) == 0)
    if free and (not raw or low.strip(" !.") == "free"):
        label = "Free"
    else:
        label = raw or ("Free" if free else "")
    return {
        "l": label[:70] if label else None,
        "f": free,
        "n": (min(nums) if nums else 0) if free else (min(nums) if nums else None),
        "don": donation,
    }


# --------------------------------------------------------------------------
# Walking routes (cached per venue)
# --------------------------------------------------------------------------
def haversine_km(lat1, lng1, lat2, lng2) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def decode_polyline(s: str, precision: int = 5):
    coords, idx, lat, lng, f = [], 0, 0, 0, 10 ** precision
    while idx < len(s):
        for which in (0, 1):
            shift = result = 0
            while True:
                b = ord(s[idx]) - 63
                idx += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            delta = ~(result >> 1) if result & 1 else result >> 1
            if which == 0:
                lat += delta
            else:
                lng += delta
        coords.append((lat / f, lng / f))
    return coords


def encode_polyline(coords, precision: int = 5) -> str:
    f, out, plat, plng = 10 ** precision, [], 0, 0
    for lat, lng in coords:
        ilat, ilng = round(lat * f), round(lng * f)
        for d in (ilat - plat, ilng - plng):
            v = ~(d << 1) if d < 0 else d << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plng = ilat, ilng
    return "".join(out)


def simplify(points, tol: float = 0.00003):
    """Douglas-Peucker in degrees (0.00003 deg is about 3 m)."""
    if len(points) < 3:
        return list(points)
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        (y1, x1), (y2, x2) = points[a], points[b]
        dx, dy = x2 - x1, y2 - y1
        norm = math.hypot(dx, dy) or 1e-12
        best, idx = 0.0, None
        for i in range(a + 1, b):
            y0, x0 = points[i]
            dist = abs(dy * x0 - dx * y0 + x2 * y1 - y2 * x1) / norm
            if dist > best:
                best, idx = dist, i
        if idx is not None and best > tol:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(points, keep) if k]


def walking_route(lat: float, lng: float) -> dict | None:
    url = f"{OSRM}/{HOME['lng']},{HOME['lat']};{lng},{lat}?overview=full&geometries=polyline"
    text = get(url, tries=2, timeout=30)
    if not text:
        return None
    try:
        j = json.loads(text)
        r = j["routes"][0]
    except (ValueError, KeyError, IndexError):
        return None
    pts = simplify(decode_polyline(r["geometry"]))
    return {"m": round(r["distance"]), "s": round(r["duration"]), "g": encode_polyline(pts)}


def venue_key(lat: float, lng: float) -> str:
    return f"{lat:.5f},{lng:.5f}"


def fnum(x):
    try:
        v = float(x)
        return v if math.isfinite(v) and v != 0 else None
    except (TypeError, ValueError):
        return None


def walkable_venues(seen: dict) -> dict:
    venues = {}
    for s in seen.values():
        lat, lng = fnum(s["info"].get("lat")), fnum(s["info"].get("lng"))
        if lat is None or lng is None:
            continue
        km = haversine_km(HOME["lat"], HOME["lng"], lat, lng)
        if km <= CFG["max_route_km"]:
            venues[venue_key(lat, lng)] = (lat, lng, km)
    return venues


def fetch_walk_times(venues: dict) -> dict:
    """Walking distance and time from home to every venue, ~90 venues per request."""
    walks: dict = load_cache("walks.json", {})
    missing = [k for k in venues if k not in walks]
    log(f"{len(venues)} walkable venues, {len(missing)} new walking times to fetch")
    for i in range(0, len(missing), 90):
        batch = missing[i:i + 90]
        coords = ";".join([f"{HOME['lng']},{HOME['lat']}"] + [f"{venues[k][1]},{venues[k][0]}" for k in batch])
        text = get(f"{OSRM.replace('/route/', '/table/')}/{coords}?sources=0&annotations=duration,distance", tries=2, timeout=60)
        try:
            j = json.loads(text or "")
            durs, dists = j["durations"][0][1:], j["distances"][0][1:]
        except (ValueError, KeyError, IndexError, TypeError):
            log("  walking-time batch failed, will retry next run")
            continue
        for k, sec, met in zip(batch, durs, dists):
            if sec is not None and met is not None:
                walks[k] = {"m": round(met), "s": round(sec)}
        time.sleep(CFG["route_delay_seconds"])
    write_json(CACHE / "walks.json", walks)
    return walks


def fetch_route_shapes(venues: dict):
    """Route lines for nearer venues, nearest first, capped per run (the cache fills up over days)."""
    routes: dict = load_cache("routes.json", {})
    near = sorted((v[2], k) for k, v in venues.items() if v[2] <= CFG["route_shape_km"] and k not in routes)
    todo = [k for _, k in near][: CFG["route_shapes_per_run"]]
    log(f"{len(todo)} new route lines to fetch ({len(near)} nearby venues without one)")
    for i, k in enumerate(todo, 1):
        r = walking_route(venues[k][0], venues[k][1])
        if r:
            routes[k] = r
        if i % 25 == 0:
            log(f"  {i}/{len(todo)} route lines")
            write_json(CACHE / "routes.json", routes)
        time.sleep(CFG["route_delay_seconds"])
    write_json(CACHE / "routes.json", routes)


def fetch_routes(seen: dict):
    venues = walkable_venues(seen)
    fetch_walk_times(venues)
    fetch_route_shapes(venues)


# --------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=1, help="parallel event-page fetches (default 1)")
    ap.add_argument("--days", type=int, default=CFG["days_ahead"])
    ap.add_argument("--max-new-routes", type=int, default=None, help="cap new route lines this run (0 = none)")
    ap.add_argument("--from-cache", action="store_true", help="reuse the last day listings instead of fetching them")
    args = ap.parse_args()
    if args.max_new_routes is not None:
        CFG["route_shapes_per_run"] = args.max_new_routes

    now = dt.datetime.now(TZ)
    today = now.date()
    days = [today + dt.timedelta(days=i) for i in range(args.days)]

    # 1. Day listings
    seen: dict = {}
    if args.from_cache:
        seen = load_cache("listings.json", {})
        days = []
        log(f"Using {len(seen)} cached listings")
    for day in days:
        url = f"{BASE}/events?day={day.day}&month={day.month}&year={day.year}"
        html = get(url, timeout=90)
        if not html:
            log(f"{day}: could not load listing, skipping")
            continue
        items = parse_day(html, day)
        log(f"{day}: {len(items)} listings")
        for slug, it in items.items():
            s = seen.setdefault(slug, {"info": it, "days": {}})
            s["days"][day.isoformat()] = it["time"]
            if it.get("until"):
                s["info"]["until"] = it["until"]
            for k in ("lat", "lng", "street", "locality", "thumb"):
                if not s["info"].get(k) and it.get(k):
                    s["info"][k] = it[k]
        time.sleep(CFG["list_delay_seconds"])
    if not seen:
        log("No listings loaded. Keeping the previous data.")
        sys.exit(1)
    if not args.from_cache:
        write_json(CACHE / "listings.json", seen)

    # Walking routes go to a different server, so fetch them alongside the event pages.
    route_thread = threading.Thread(target=fetch_routes, args=(seen,), daemon=True)
    route_thread.start()

    # 2. Event pages (cached)
    details: dict = load_cache("details.json", {})
    stamp = time.time()
    max_age = CFG["detail_refresh_days"] * 86400
    todo = [s for s in seen if s not in details or stamp - details[s].get("_at", 0) > max_age]
    log(f"{len(seen)} unique events, {len(todo)} event pages to fetch")
    done = 0

    def fetch(slug):
        nonlocal done
        html = get(f"{BASE}/events/{slug}")
        if html:
            try:
                d = parse_detail(html)
                d["_at"] = stamp
                with _lock:
                    details[slug] = d
            except Exception as exc:  # keep going on one bad page
                log(f"  could not parse {slug}: {exc}")
        with _lock:
            done += 1
            if done % 50 == 0:
                log(f"  {done}/{len(todo)} event pages")
                write_json(CACHE / "details.json", details)
        time.sleep(CFG["detail_delay_seconds"])

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        list(pool.map(fetch, todo))
    # forget events we haven't seen for a month
    cutoff = stamp - 30 * 86400
    details = {k: v for k, v in details.items() if k in seen or v.get("_at", 0) > cutoff}
    write_json(CACHE / "details.json", details)

    route_thread.join()
    routes: dict = load_cache("routes.json", {})
    walks: dict = load_cache("walks.json", {})

    # 4. Build the site's data
    build(seen, details, routes, walks, now)


def build(seen: dict, details: dict, routes: dict, walks: dict, now: dt.datetime):
    """Turn listings + caches into site/data/events.json and routes.json."""
    events, used_routes = [], {}
    for slug, s in seen.items():
        info, d = s["info"], details.get(slug, {})
        cats = d.get("categories", [])
        lat, lng = fnum(info.get("lat")), fnum(info.get("lng"))
        start = dt.datetime.fromisoformat(d["start"]) if d.get("start") else None
        end = dt.datetime.fromisoformat(d["end"]) if d.get("end") else None
        ongoing = bool(info.get("until"))
        same_day = bool(start and end and (end.date() == start.date() or d.get("repeats")))
        end_t = end.strftime("%H:%M") if (same_day and not d.get("all_day")) else None

        occ = []
        for day, t in sorted(s["days"].items()):
            if ongoing:
                occ.append([day])
                continue
            st = t or (start.strftime("%H:%M") if start else None)
            en = end_t
            if d.get("all_day") or (st == "00:00" and en in (None, "00:00", "23:59")):
                st, en = None, None
            if en == st:
                en = None
            occ.append([day, st, en] if en else ([day, st] if st else [day]))

        ev = {
            "id": slug,
            "t": d.get("title") or info["title"],
            "v": d.get("venue") or info.get("venue") or "",
            "a": ", ".join(x for x in [d.get("street") or info.get("street"), d.get("locality") or info.get("locality")] if x),
            "c": cats,
            "p": parse_price(d.get("admission"), cats),
            "o": occ,
        }
        if ongoing:
            ev["og"] = 1
            ev["until"] = info.get("until") or (end.date().isoformat() if end else None)
            if start and start.strftime("%H:%M") != "00:00" and not d.get("all_day"):
                st_t, en_t = start.strftime("%H:%M"), end.strftime("%H:%M") if end else None
                ev["hrs"] = [st_t, en_t] if en_t and en_t > st_t else [st_t]
        if d.get("repeats"):
            ev["rep"] = d["repeats"]
        if lat is not None and lng is not None and "Virtual" not in cats:
            ev["lat"], ev["lng"] = round(lat, 6), round(lng, 6)
            k = venue_key(lat, lng)
            ev["km"] = round(haversine_km(HOME["lat"], HOME["lng"], lat, lng), 2)
            w = routes.get(k) or walks.get(k)
            if w:
                ev["k"] = k
                ev["wm"], ev["ws"] = w["m"], w["s"]
            if k in routes:
                used_routes[k] = routes[k]["g"]
        thumb = info.get("thumb") or ""
        m = re.search(r"/images/[^/]+/(.+)$", thumb)
        if m:  # the site rebuilds the full thumbnail address from this
            ev["img"] = m.group(1)
        if "Kid Friendly" in cats and KID_DESC.search(d.get("description", "")):
            ev["kd"] = 1
        events.append(ev)

    write_json(OUT / "events.json", {
        "generated": now.isoformat(timespec="minutes"),
        "home": HOME,
        "source": BASE,
        "events": events,
    })
    write_json(OUT / "routes.json", used_routes)
    log(f"Wrote {len(events)} events and {len(used_routes)} routes.")


if __name__ == "__main__":
    main()
