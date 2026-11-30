"""Guest trial: free play for N seconds, then a NON-dismissible sign-in popup. Build the web app with
NEXT_PUBLIC_GUEST_TRIAL_SECONDS=8 for this test (the default in production is 180 = 3 minutes)."""
import os, re, sys, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fake_google import install
from playwright.sync_api import sync_playwright
BASE = 'http://127.0.0.1:3000'
SHOTS = os.environ.get('SHOTS', '/tmp/sapludu-shots'); os.makedirs(SHOTS, exist_ok=True)
ok = True
def check(label, cond, extra=''):
    global ok; ok &= bool(cond); print(('PASS ' if cond else 'FAIL ') + label + (f'  [{extra}]' if extra and not cond else ''))
MODAL = '[data-testid=guest-trial-modal]'
used = lambda pg: pg.evaluate("(JSON.parse(localStorage.getItem('sapludu-guest-trial')||'{}').usedMs)||0")

with sync_playwright() as p:
    b = p.chromium.launch(); errs = []
    def new(email='trial@example.com', name='Trial User', init=''):
        ctx = b.new_context(viewport={'width': 1100, 'height': 900}); install(ctx, email, name)
        if init: ctx.add_init_script(init)
        pg = ctx.new_page(); pg.on('pageerror', lambda e: errs.append(str(e))); return ctx, pg

    # ── 1. a guest can play normally at first ──
    ctx, pg = new()
    pg.goto(BASE + '/?view=setup-local'); pg.wait_for_timeout(1000)
    check('no popup at the start', pg.locator(MODAL).count() == 0)
    pg.get_by_role('button', name=re.compile('Start')).first.click()
    pg.wait_for_selector('[role=img][aria-label*="game board"]', timeout=8000)
    pg.evaluate('window.__x = 1'); pg.get_by_role('button', name='Roll Dice').first.click(); pg.wait_for_timeout(1200)
    check('guest can play a local game during the preview', pg.locator('[data-testid=token-yard]').count() == 1 and pg.locator(MODAL).count() == 0)
    check('countdown strip appears near the end', pg.locator('[data-testid=guest-countdown]').count() == 1)

    # ── 2. popup after the preview ──
    pg.wait_for_selector(MODAL, timeout=15000)
    t_used = used(pg)
    check('popup appears when the free preview is used up', pg.locator(MODAL).is_visible(), t_used)
    pg.screenshot(path=f'{SHOTS}/70-guest-popup.png')
    txt = pg.locator(MODAL).inner_text()
    check('popup explains it and offers Google sign-in', 'guest preview has ended' in txt.lower() and pg.locator('#fake-google-btn').count() == 1, txt[:80])
    pg.keyboard.press('Escape'); pg.wait_for_timeout(400)
    check('Escape does not close it', pg.locator(MODAL).is_visible())
    pg.mouse.click(6, 6); pg.wait_for_timeout(400)
    check('clicking outside does not close it', pg.locator(MODAL).is_visible())
    check('there is no close button', pg.locator(MODAL + ' button[aria-label=Close], ' + MODAL + ' [class*=close]').count() == 0 and pg.locator(MODAL + ' >> text=Close').count() == 0)
    blocked = False
    try: pg.get_by_role('button', name='Roll Dice').first.click(timeout=1200)
    except Exception: blocked = True
    check('the game behind the popup cannot be used', blocked)

    # ── 3. reload cannot reset the clock ──
    pg.reload(); pg.wait_for_timeout(1200)
    check('after reloading the popup is still there (time is remembered)', pg.locator(MODAL).count() == 1, used(pg))

    # ── 4. sign in from the popup ──
    pg.locator('#fake-google-btn').click(); pg.wait_for_timeout(2000)
    check('signing in from the popup closes it', pg.locator(MODAL).count() == 0)
    check('the visitor is signed in', pg.evaluate("!!localStorage.getItem('sapludu-session')"))
    pg.wait_for_timeout(10000)
    check('a signed-in player is never interrupted', pg.locator(MODAL).count() == 0 and pg.locator('[data-testid=guest-countdown]').count() == 0)
    pg.screenshot(path=f'{SHOTS}/71-after-signin.png')

    # ── 5. signing out brings the popup straight back ──
    pg.get_by_label('Account menu').click(); pg.wait_for_timeout(300)
    pg.get_by_role('menuitem', name=re.compile('Log ?out|Sign ?out|Logout', re.I)).first.click(); pg.wait_for_timeout(1500)
    check('after signing out the popup returns immediately', pg.locator(MODAL).count() == 1)
    ctx.close()

    # ── 6. on the sign-in page itself there is no second popup; leaving it shows the popup ──
    ctx, pg = new('b@example.com', 'B User')
    pg.goto(BASE + '/'); pg.wait_for_timeout(800)
    pg.get_by_role('button', name='Sign In').first.click(); pg.wait_for_timeout(10000)
    seen = set()
    for _ in range(20):                       # 2 seconds of 100 ms samples taken inside the page, in one evaluate each
        seen.add(tuple(pg.evaluate("[document.querySelectorAll('[data-testid=guest-trial-modal]').length, document.querySelectorAll('#fake-google-btn').length]")))
        pg.wait_for_timeout(100)
    check('no popup while the visitor is on the sign-in page (Google button stays)', seen == {(0, 1)}, f"states seen (modal, button): {sorted(seen)} used={used(pg)}")
    pg.get_by_role('button', name=re.compile('^Play')).first.click(); pg.wait_for_timeout(1000)
    check('leaving the sign-in page without signing in → popup', pg.locator(MODAL).count() == 1)
    ctx.close()

    # ── 7. a hidden tab does not use up the preview ──
    ctx, pg = new('c@example.com', 'C User', "Object.defineProperty(document, 'visibilityState', {get: () => window.__vis || 'hidden', configurable: true});")
    pg.goto(BASE + '/'); pg.wait_for_timeout(11000)
    check('hidden tab: clock paused, no popup', pg.locator(MODAL).count() == 0, used(pg))
    pg.evaluate("window.__vis = 'visible'")
    pg.wait_for_selector(MODAL, timeout=15000)
    check('visible again: popup after the remaining time', pg.locator(MODAL).count() == 1)
    ctx.close()

    # ── 8. offline: the clock is paused (sign-in is impossible offline) ──
    ctx, pg = new('d@example.com', 'D User')
    pg.goto(BASE + '/'); pg.wait_for_timeout(1200); ctx.set_offline(True); pg.wait_for_timeout(11000)
    check('offline: no popup (cannot sign in without internet)', pg.locator(MODAL).count() == 0, used(pg))
    ctx.set_offline(False)
    pg.wait_for_selector(MODAL, timeout=15000)
    check('back online: the remaining time runs out → popup', pg.locator(MODAL).count() == 1)
    ctx.close()

    # ── 9. phone layout ──
    ctx = b.new_context(**p.devices['Pixel 7']); install(ctx, 'm@example.com', 'M'); pg = ctx.new_page(); pg.goto(BASE + '/')
    pg.wait_for_selector(MODAL, timeout=15000); pg.wait_for_timeout(500)
    box = pg.locator(MODAL).bounding_box(); vw = pg.viewport_size['width']
    check('popup fits a phone screen', box and box['x'] >= 0 and box['x'] + box['width'] <= vw + 1, box)
    check('no horizontal overflow on the phone', not pg.evaluate("document.documentElement.scrollWidth > innerWidth"))
    pg.screenshot(path=f'{SHOTS}/72-guest-popup-phone.png')
    ctx.close()
    check('no JavaScript errors', not errs, errs[:3])
    b.close()
print('ALL GUEST-TRIAL CHECKS PASSED' if ok else 'SOME CHECKS FAILED')
