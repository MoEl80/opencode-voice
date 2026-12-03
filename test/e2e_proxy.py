"""End-to-end: official OpenCode web UI through the OpenCode-Voice proxy, real browser.

- Real OpenCode server, real page, real prompt box; isolated headless Chromium with a fake
  microphone (Chromium's built-in fake audio device); fake transcriber (no ElevenLabs cost).
- No pairing link: the proxy supplies the server password.
- Proves: mic button appears beside Send -> tap records -> tap stops -> words land in the
  prompt box and OpenCode's draft sees them (Send becomes enabled) -> nothing is sent.
- Leaves nothing behind: the prompt is cleared at the end.

Usage: python test/e2e_proxy.py <screenshot-dir> [phone] [session title]
"""
import re, subprocess, sys, tempfile, pathlib, os

from playwright.sync_api import sync_playwright

out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
phone = "phone" in sys.argv[2:]
rest = [a for a in sys.argv[2:] if a != "phone"]
if not rest:
    sys.exit("usage: python test/e2e_proxy.py <screenshot-dir> [phone] \"<session title>\"")
session_title = rest[0]
PHRASE = "hello from the voice plugin"
here = pathlib.Path(__file__).resolve().parent

proxy = subprocess.Popen(["node", str(here / "fake-proxy.mjs"), PHRASE], stdout=subprocess.PIPE, text=True)
port = int(re.search(r"PORT (\d+)", proxy.stdout.readline()).group(1))
base = f"http://127.0.0.1:{port}"

results = []
def check(name, ok, detail=""):
    results.append(ok); print(("PASS " if ok else "FAIL ") + name + (f"  ({detail})" if detail else ""), flush=True)

try:
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            tempfile.mkdtemp(prefix="ocv-"), headless=True,
            args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
            viewport={"width": 390, "height": 844} if phone else {"width": 1280, "height": 900},
            is_mobile=phone, has_touch=phone,
        )
        ctx.grant_permissions(["microphone"], origin=base)
        page = ctx.new_page()
        errors = []
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(base + "/")
        page.wait_for_timeout(5000)
        check("official OpenCode UI loads through the proxy without pairing", page.get_by_text(session_title).count() > 0)
        if phone:
            page.screenshot(path=str(out / "p0-home.png"))
        page.get_by_text(session_title).first.click()
        mic = page.locator("#ocv-mic")
        try:
            mic.wait_for(timeout=15000); check("mic button shows beside Send", True)
        except Exception:
            check("mic button shows beside Send", False); page.screenshot(path=str(out / "fail.png")); raise SystemExit(1)
        where = page.evaluate("""() => { const b = document.getElementById('ocv-mic'); const n = b && b.nextElementSibling;
            return (b.closest('[data-slot="composer-touch-bar"]') ? 'touch-bar' : b.closest('[data-slot="composer-actions"]') ? 'actions' : 'elsewhere') + ':' + (n && n.dataset.action) }""")
        check("button sits right before Send (" + ("phone touch bar" if phone else "desktop action row") + ")",
              where == ("touch-bar:composer-submit" if phone else "actions:composer-submit"), where)
        editor = page.locator('[data-component="composer-editor"]')
        editor.click()
        page.keyboard.type("Start:")
        page.screenshot(path=str(out / "a-idle.png"))
        mic.click()
        page.wait_for_timeout(1500)
        check("tap starts recording", mic.get_attribute("data-state") == "recording")
        page.screenshot(path=str(out / "b-recording.png"))
        mic.click()
        page.wait_for_function("() => document.getElementById('ocv-mic')?.dataset.state === 'idle'", timeout=15000)
        text = editor.inner_text()
        check("spoken words typed into the prompt after the existing text", text.strip() == f"Start: {PHRASE}", repr(text))
        send_enabled = page.evaluate("() => !document.querySelector('[data-action=\"composer-submit\"]')?.disabled")
        check("OpenCode's own draft sees the words (Send enabled)", send_enabled)
        page.screenshot(path=str(out / "c-inserted.png"))
        page.wait_for_timeout(1000)
        check("nothing was sent automatically", PHRASE in editor.inner_text())
        # second dictation into an empty prompt
        editor.click(); page.keyboard.press("Control+A"); page.keyboard.press("Delete")
        mic.click(); page.wait_for_timeout(800); mic.click()
        page.wait_for_function("() => document.getElementById('ocv-mic')?.dataset.state === 'idle'", timeout=15000)
        check("works again into an empty prompt", editor.inner_text().strip() == PHRASE, repr(editor.inner_text()))
        editor.click(); page.keyboard.press("Control+A"); page.keyboard.press("Delete"); page.wait_for_timeout(600)
        check("prompt left empty (test cleaned up)", editor.inner_text().strip() == "")
        bad = [e for e in errors if "ocv" in e.lower() or "voice" in e.lower() or "mic.js" in e.lower()]
        check("no mic errors in console", not bad, "; ".join(bad[:3]))
        ctx.close()
finally:
    proxy.terminate()

print(f"{sum(results)}/{len(results)} passed")
sys.exit(0 if results and all(results) else 1)
