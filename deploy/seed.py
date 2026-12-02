#!/usr/bin/env python3
"""Import a Google Takeout export into TubeHaus on deploy (the "seed" service in docker-compose.dokploy.yml).

Put the unzipped Takeout folder (or just the files) in ./seed in the repo, or in a folder on the server
named by TUBEHAUS_SEED_DIR. On each deploy this script:
  - waits for the TubeHaus server,
  - signs in as TUBEHAUS_SEED_USER / TUBEHAUS_SEED_PASSWORD when the server has accounts,
  - imports subscriptions, watch history, Watch later and playlists through /api/p/yt/import,
  - adds the YouTube Music library ("music library songs.csv") to Music -> Liked songs,
  - remembers what it imported, so the same files are not imported again on the next deploy
    (delete /state/seed-done in the seed-state volume, or change a file, to import again).
Works with Takeout in any language. Python standard library only. Never fails the deploy: it logs and exits 0.
"""
import csv
import hashlib
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

SERVER = os.environ.get("TUBEHAUS_SERVER", "http://tubehaus:3010").rstrip("/")
SEED = os.environ.get("SEED_DIR", "/seed")
DONE = os.environ.get("SEED_DONE", "/state/seed-done")
USER = os.environ.get("TUBEHAUS_SEED_USER", "").strip()
PASSWORD = os.environ.get("TUBEHAUS_SEED_PASSWORD", "")
cookie = ""
try:
    sys.stdout.reconfigure(errors="backslashreplace")   # file names in any language, whatever the log's encoding
except Exception:
    pass

# file names, in English and Hungarian (other languages: rename the file to the English name)
SUBS = re.compile(r"(subscriptions|feliratkoz[aá]sok)\.csv$", re.I)
HIST = re.compile(r"(watch[- ]history|megtekint[eé]si el[oő]zm[eé]nyek)\.(html|json)$", re.I)
MUSIC = re.compile(r"music library songs\.csv$", re.I)
PL_DIR = re.compile(r"^(playlists|lej[aá]tsz[aá]si list[aá]k)$", re.I)
PL_FILE = re.compile(r"-vide(os?|[oó]k?)\.csv$", re.I)


def log(msg):
    print("[seed] " + msg, flush=True)


def call(path, body=None, timeout=300):
    req = urllib.request.Request(SERVER + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", **({"Cookie": cookie} if cookie else {})},
                                 method="GET" if body is None else "POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}"), r.headers
    except urllib.error.HTTPError as e:
        try:
            data = json.loads(e.read() or b"{}")
        except ValueError:
            data = {}
        return e.code, data, e.headers


def wait_for_server():
    for _ in range(120):
        try:
            code, h, _ = call("/api/p/health", timeout=5)
            if code == 200:
                return h
        except Exception:
            pass
        time.sleep(5)
    return None


def find_files():
    """[(kind, path, name to send)]"""
    out = []
    for root, _, files in os.walk(SEED):
        for f in sorted(files):
            p = os.path.join(root, f)
            if MUSIC.search(f):
                out.append(("music", p, f))
            elif SUBS.search(f):
                out.append(("import", p, "subscriptions.csv"))
            elif HIST.search(f):
                out.append(("import", p, "watch-history." + f.rsplit(".", 1)[1].lower()))
            elif f.lower().endswith(".csv") and (PL_FILE.search(f) or PL_DIR.match(os.path.basename(root))) \
                    and f.lower() != "playlists.csv":
                # TubeHaus names a playlist after the file; it knows "Watch later-videos" but not every language's ending
                out.append(("import", p, PL_FILE.sub("-videos.csv", f) if PL_FILE.search(f) else f))
    return out


def slim_history(text):
    """Takeout's history HTML can be far bigger than one request may carry: keep only the cells that name a
    video, the newest 20000 (what the server keeps), as the web app does before uploading"""
    if len(text) < 8_000_000 or '<div class="content-cell' not in text:
        return text
    out, pos = [], 0
    while len(out) < 20000:
        i = text.find('<div class="content-cell', pos)
        if i < 0:
            break
        k = text.find("</div>", i)
        if k < 0:
            break
        pos = k + 6
        cell = text[i:pos]
        if "youtube.com/watch?v=" in cell:
            out.append(cell)
    return "<html><body>" + " ".join(out) + "</body></html>" if out else text


def music_likes(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        rows = list(csv.reader(f))
    likes = []
    for r in rows[1:]:
        if r and re.fullmatch(r"[\w-]{11}", r[0].strip()):
            likes.append({"id": r[0].strip(), "title": r[1].strip() if len(r) > 1 else "",
                          "album": r[2].strip() if len(r) > 2 else "",
                          "artist": ", ".join(a.strip() for a in r[3:13] if a.strip()),
                          "artistId": "", "albumId": "", "art": "", "len": 0})
    return likes


def fingerprint(files):
    """by content, not file times: Dokploy checks the repo out afresh on every deploy"""
    h = hashlib.sha256()
    for _, p, _ in files:
        h.update(os.path.relpath(p, SEED).replace("\\", "/").encode() + b"\0")
        with open(p, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
    return h.hexdigest()


def main():
    global cookie
    files = find_files()
    if not files:
        log(f"nothing to import in {SEED} (put your unzipped Takeout files in ./seed or TUBEHAUS_SEED_DIR)")
        return
    fp = fingerprint(files)
    try:
        if open(DONE).read().strip() == fp:
            log("these files were imported on an earlier deploy; nothing to do")
            return
    except OSError:
        pass
    health = wait_for_server()
    if not health:
        log("the TubeHaus server didn't answer; skipped")
        return
    if health.get("setup"):
        log("the server isn't set up yet: open the site, finish the setup, then redeploy")
        return
    if health.get("public"):
        log("this is a public instance, which keeps no libraries on the server; skipped")
        return
    if health.get("accounts"):
        if not USER or not PASSWORD:
            log("the server has accounts: set TUBEHAUS_SEED_USER and TUBEHAUS_SEED_PASSWORD, then redeploy")
            return
        code, d, hdr = call("/api/p/auth/login", {"username": USER, "password": PASSWORD})
        m = re.search(r"(th_session=[^;]+)", hdr.get("Set-Cookie") or "") if code == 200 else None
        if not m:
            log(f"signing in as {USER} failed ({code}: {d.get('error', '')}); skipped")
            return
        cookie = m.group(1)
        log(f"signed in as {USER}")
    ok = True
    for kind, p, name in files:
        rel = os.path.relpath(p, SEED)
        try:
            if kind == "music":
                likes = music_likes(p)
                code, d, _ = call("/api/p/yt/mstate", {"lists": {"likes": likes}})
                if code == 200:
                    log(f"{rel}: {len(likes)} songs, {len(d.get('likes', []))} liked songs in Music now")
                else:
                    ok = False
                    log(f"{rel}: failed ({code}: {d.get('error', '')})")
                continue
            with open(p, encoding="utf-8-sig", errors="replace") as f:
                text = f.read()
            if name.startswith("watch-history"):
                text = slim_history(text)
            code, d, _ = call("/api/p/yt/import", {"name": name, "text": text})
            if code == 200:
                log(f"{rel}: {d.get('format')}, {d.get('subs', 0)} new subscriptions, {d.get('hist', 0)} history, "
                    f"{d.get('playlists', 0)} playlists")
            elif code == 400:
                log(f"{rel}: nothing to import ({d.get('error', '')})")
            else:
                ok = False
                log(f"{rel}: failed ({code}: {d.get('error', '')})")
        except Exception as e:
            ok = False
            log(f"{rel}: failed ({e!r})")
    if ok:
        try:
            os.makedirs(os.path.dirname(DONE), exist_ok=True)
            with open(DONE, "w") as f:
                f.write(fp + "\n")
        except OSError as e:
            log(f"couldn't remember the import ({e!r}); it will run again next deploy (harmless)")
        log("done")
    else:
        log("some files failed; they will be tried again on the next deploy")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"stopped: {e!r}")
    sys.exit(0)
