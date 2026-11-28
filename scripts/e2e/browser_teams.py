"""Online TEAM match through the real UI with 4 browsers (3 desktop + 1 phone):
public room discovery → join from the list → team roster → host assign → validation → auto-balance → ready/start →
team scoreboard / yard / active team → play to a team win → identical result on every screen → persisted."""
import os, re, sys, time, json, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fake_google import install
from playwright.sync_api import sync_playwright
SHOTS = os.environ.get('SHOTS', '/tmp/sapludu-shots'); os.makedirs(SHOTS, exist_ok=True)
ok = True
def check(label, cond, extra=''):
    global ok; ok &= bool(cond); print(('PASS ' if cond else 'FAIL ') + label + (f'  [{extra}]' if extra and not cond else ''))
def sign_in(pg):
    pg.goto('http://127.0.0.1:3000/'); pg.get_by_role('button', name='Sign In').first.click()
    pg.locator('#fake-google-btn').click(); pg.wait_for_selector('text=Welcome back', timeout=10000)

NAMES = [('alice@example.com', 'Alice Host'), ('bob@example.com', 'Bob Two'), ('cara@example.com', 'Cara Three'), ('dan@example.com', 'Dan Four')]
with sync_playwright() as p:
    b = p.chromium.launch()
    pages, errs = [], []
    for i, (email, name) in enumerate(NAMES):
        ctx = b.new_context(**p.devices['Pixel 7']) if i == 3 else b.new_context(viewport={'width': 1200, 'height': 950})
        install(ctx, email, name); pg = ctx.new_page()
        pg.on('pageerror', lambda e, n=name: errs.append(f'{n}: {e}')); sign_in(pg); pages.append(pg)
    A, B, C, D = pages

    # ── host creates a PUBLIC 2×2 team room ──
    A.goto('http://127.0.0.1:3000/?view=online'); time.sleep(0.8)
    A.get_by_test_id('mode-team').click(); A.get_by_test_id('layout-2x2').click(); A.get_by_test_id('vis-public').click(); A.get_by_test_id('win-first').click()
    A.get_by_test_id('create-room').click()
    A.wait_for_selector('[data-testid=team-roster]', timeout=10000)
    check('lobby shows two team columns', A.locator('[data-testid=team-roster] section[data-team]').count() == 2)
    check('player count 1/4', A.get_by_test_id('player-count').inner_text().strip() == '1/4')
    check('cannot start yet: reason shown', A.get_by_test_id('start-issue').count() == 1)
    check('start button disabled', A.get_by_role('button', name='Start Game').is_disabled())
    check('no chat / message inputs in the lobby', A.locator('textarea').count() == 0 and A.locator('input[type=text]').count() == 0 and A.locator('input[placeholder*=essage]').count() == 0)

    # ── others find the public room in the list and join from it ──
    for pg in (B, C, D):
        pg.goto('http://127.0.0.1:3000/?view=online'); pg.wait_for_selector('[data-testid=public-room]', timeout=10000)
    row = B.locator('[data-testid=public-room]').first
    check('public list shows host, mode and 1/4', 'Alice Host' in row.inner_text() and '1/4' in row.inner_text(), row.inner_text())
    B.wait_for_selector('text=Players online (4)', timeout=15000)
    check('online players list shows everyone', all(n in B.get_by_test_id('online-players').inner_text() for _, n in NAMES), B.get_by_test_id('online-players').inner_text()[:200])
    B.locator('[data-testid=public-room] button', has_text='Join').first.click()
    B.wait_for_selector('[data-testid=team-roster]', timeout=10000)
    time.sleep(0.8)
    check('list updated live for others: 2/4', '2/4' in C.locator('[data-testid=public-room]').first.inner_text(), C.locator('[data-testid=public-room]').first.inner_text())
    C.locator('[data-testid=public-room] button', has_text='Join').first.click(); C.wait_for_selector('[data-testid=team-roster]', timeout=10000)
    # three players → 3 cannot make equal teams
    time.sleep(0.8)
    check('3 players: start blocked with a team message', 'equal' in A.get_by_test_id('start-issue').inner_text().lower() or 'need' in A.get_by_test_id('start-issue').inner_text().lower(), A.get_by_test_id('start-issue').inner_text())
    D.locator('[data-testid=public-room] button', has_text='Join').first.click(); D.wait_for_selector('[data-testid=team-roster]', timeout=10000)
    time.sleep(1.0)
    check('4/4 on the host screen', A.get_by_test_id('player-count').inner_text().strip() == '4/4')
    sizes = [A.locator(f'[data-testid=team-roster] section[data-team="{t}"] [data-testid=roster-row]').count() for t in (0, 1)]
    check('joiners were auto-assigned 2 + 2', sizes == [2, 2], sizes)
    check('valid layout: no start issue', A.get_by_test_id('start-issue').count() == 0)
    A.screenshot(path=f'{SHOTS}/60-team-lobby-host.png'); D.screenshot(path=f'{SHOTS}/61-team-lobby-phone.png')

    # ── host manual assignment: a full team (2/2) refuses a third player; auto-balance keeps the layout valid ──
    src = A.locator('[data-testid=team-roster] section[data-team="0"] [data-testid=roster-row]').first
    src.get_by_test_id('assign-1').click(); time.sleep(0.8)
    sizes = [A.locator(f'[data-testid=team-roster] section[data-team="{t}"] [data-testid=roster-row]').count() for t in (0, 1)]
    check('assigning into a FULL team is refused (still 2 + 2)', sizes == [2, 2], sizes)
    A.get_by_test_id('balance-teams').click(); time.sleep(0.8)
    sizes = [A.locator(f'[data-testid=team-roster] section[data-team="{t}"] [data-testid=roster-row]').count() for t in (0, 1)]
    check('auto-balance → 2 + 2, start allowed', sizes == [2, 2] and A.get_by_test_id('start-issue').count() == 0, sizes)
    check('a non-host cannot see assignment controls', B.locator('[data-testid^=assign-]').count() == 0)

    # ── ready + start ──
    for pg in (B, C, D): pg.get_by_role('button', name='Ready', exact=True).click()
    time.sleep(0.6)
    A.get_by_role('button', name='Start Game').click()
    for pg in pages: pg.wait_for_selector('[data-testid=team-scoreboard]', timeout=15000)
    time.sleep(1.0)
    check('every screen shows the team scoreboard with 2 teams', all(pg.locator('[data-testid=team-scoreboard] [data-team]').count() == 2 for pg in pages))
    check('active player\'s team is shown prominently', all(pg.get_by_test_id('active-team').count() == 1 for pg in pages))
    check('active team card is highlighted', A.locator('[data-testid=team-scoreboard] [data-playing="1"]').count() == 1)
    y = A.get_by_test_id('token-yard').inner_text()
    check('all 4 tokens start outside the board', y.count('Outside') == 4, y)
    check('no pawn on the board yet', A.evaluate("document.querySelectorAll('[role=img][aria-label*=\"game board\"] svg[viewBox=\"0 0 40 44\"]').length") == 0)
    check('no chat / message UI during the match', all(pg.locator('textarea').count() == 0 and pg.locator('input[type=text]').count() == 0 for pg in pages))
    A.screenshot(path=f'{SHOTS}/63-team-game-start.png'); D.screenshot(path=f'{SHOTS}/64-team-game-phone.png')
    orders = [[s.inner_text() for s in pg.locator('[data-testid=team-scoreboard] [data-team]').all()] for pg in pages]
    check('identical scoreboard on all screens at the start', all(o == orders[0] for o in orders))

    # ── play to the end through the UI ──
    t0 = time.time(); rolls = 0; mid = False
    while time.time() - t0 < 500:
        if all(pg.get_by_test_id('team-winner').count() for pg in pages): break
        for pg in pages:
            btn = pg.get_by_role('button', name='Roll Dice')
            if btn.count() and btn.first.is_enabled():
                try: btn.first.click(timeout=400); rolls += 1
                except Exception: pass
        if rolls >= 25 and not mid:
            mid = True; time.sleep(3.0)
            snap = [pg.get_by_test_id('token-yard').inner_text() for pg in pages]
            check('mid-game: identical token yard / positions on all 4 screens', all(s == snap[0] for s in snap), snap)
            A.screenshot(path=f'{SHOTS}/65-team-mid.png')
        time.sleep(0.1)
    print('rolls clicked', rolls, 'in', round(time.time() - t0), 's')
    for pg in pages: pg.wait_for_selector('[data-testid=team-winner]', timeout=20000)
    time.sleep(2.5)
    texts = [pg.get_by_test_id('team-results').inner_text() for pg in pages]
    check('identical final team scores on all 4 screens', all(x == texts[0] for x in texts), texts[0][:120])
    check('winning team announced', 'wins the match' in A.get_by_test_id('team-winner').inner_text())
    check('final scores list members and progress', 'Team A' in texts[0] and 'Team B' in texts[0])
    A.screenshot(path=f'{SHOTS}/66-team-result.png'); D.screenshot(path=f'{SHOTS}/67-team-result-phone.png')

    state = json.load(urllib.request.urlopen('http://127.0.0.1:8787/state'))
    g = state['Games']; hd = g[0]
    check('game persisted as a team match', len(g) == 2 and g[1][hd.index('gameMode')] == 'team' and g[1][hd.index('teamCount')] == 2, g[1] if len(g) > 1 else '')
    gp = state['GamePlayers']; th = gp[0].index('team')
    check('GamePlayers rows carry the team (2 per team)', sorted(r[th] for r in gp[1:]) == ['0', '0', '1', '1'])
    us = {u[3]: u for u in state['Users'][1:]}
    winners = [u for u in us.values() if u[12] == 1]
    check('winning team members: +16 rating each, losers −16', sorted(u[14] for u in us.values()) == [984, 984, 1016, 1016], [u[14] for u in us.values()])
    check('no JavaScript errors', not errs, errs[:3])
    b.close()
print('ALL TEAM UI CHECKS PASSED' if ok else 'SOME CHECKS FAILED')
