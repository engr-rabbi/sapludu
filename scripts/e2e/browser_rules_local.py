"""Traditional rules in the real game screen (local pass-and-play), with SCRIPTED dice (Math.random is overridden by a queue
that the test arms right before every click):
  roll 1 enters · 2-6 stay outside · six = extra turn · third six cancelled · counters reset · yard + banners visible."""
import os, re, sys, time
from playwright.sync_api import sync_playwright
BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:3000'
SHOTS = os.environ.get('SHOTS', '/tmp/sapludu-shots'); os.makedirs(SHOTS, exist_ok=True)
ok = True
def check(label, cond, extra=''):
    global ok; ok &= bool(cond); print(('PASS ' if cond else 'FAIL ') + label + (f'  [{extra}]' if extra and not cond else ''))

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 1100, 'height': 1000})
    ctx.add_init_script("""
      localStorage.setItem('sapludu-ui', JSON.stringify({state:{language:'en',sound:false,animation:'reduced',vibration:false,theme:'light',boardTheme:'classic'},version:0}));
      window.__dice = []; const real = Math.random.bind(Math);
      Math.random = () => window.__dice.length ? (window.__dice.shift() - 1) / 6 + 0.04 : real();
    """)
    pg = ctx.new_page(); errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.goto(BASE + '/?view=setup-local'); time.sleep(1.0)
    pg.get_by_role('button', name=re.compile('Start')).first.click()
    pg.wait_for_selector('[data-testid=token-yard]', timeout=8000); time.sleep(0.6)

    board_pawns = lambda: pg.evaluate("document.querySelectorAll('[role=img][aria-label*=\"game board\"] svg[viewBox=\"0 0 40 44\"]').length")
    yard = lambda: pg.locator('[data-testid=token-yard]').inner_text()
    # the player whose turn it is = the highlighted card in the token yard
    label = lambda: pg.locator('[data-testid=token-yard] li.border-amber-400 span.font-bold').first.inner_text()
    def roll(d, banner=None):
        btn = pg.get_by_role('button', name='Roll Dice').first
        for _ in range(80):
            if btn.is_enabled(): break
            time.sleep(0.1)
        pg.evaluate(f'window.__dice = [{d}]'); btn.click()
        if banner:
            try: pg.wait_for_selector(f'text={banner}', timeout=4000); seen = True
            except Exception: seen = False
        else: seen = None
        for _ in range(100):                                   # wait until the animation is over and the next roll is possible
            time.sleep(0.1)
            if pg.get_by_role('button', name='Roll Dice').first.is_enabled(): break
        time.sleep(0.2)
        return seen

    check('tokens start OUTSIDE the board (no pawn drawn on the board)', board_pawns() == 0)
    y = yard(); check('yard shows both players outside, needing a 1', y.count('Outside') == 2 and y.count('needs a 1') == 2, y)
    pg.screenshot(path=f'{SHOTS}/50-rules-start.png')

    l0 = label()
    check('roll 4 while outside: "need a 1" feedback', roll(4, 'Need a 1 to enter') is True)
    check('  token stays outside', board_pawns() == 0)
    check('  turn passes to the other player', label() != l0, label())
    pg.screenshot(path=f'{SHOTS}/51-rules-blocked.png')

    l1 = label()
    roll(6, 'Need a 1 to enter')
    check('roll 6 while outside: still outside, NO extra turn (turn passes back)', board_pawns() == 0 and label() == l0 and label() != l1)

    check('roll 1: token enters square 1 (feedback shown)', roll(1, 'Token enters the board') is True)
    check('  exactly one pawn now on the board', board_pawns() == 1)
    check('  yard shows that player on board at 1', 'On board · 1' in yard(), yard())
    pg.screenshot(path=f'{SHOTS}/52-rules-entered.png')
    roll(1)                                             # second player enters
    check('  both pawns on the board', board_pawns() == 2)

    who = label()
    roll(6)                                             # 1 -> 7, extra turn
    check('roll 6 on the board: moves 6 (1 → 7) and SAME player rolls again', label() == who and 'On board · 7' in yard(), f'{label()} | {yard()}')
    check('  six-streak indicator shows', pg.locator('[data-testid=six-streak]').count() == 1)
    roll(6)                                             # 7 + 6 = 13 -> ladder 46
    check('second six (ladder 13 → 46): same player again, one more six would cancel', label() == who and 'On board · 46' in yard() and pg.get_by_text('One more 6 cancels the roll').count() >= 1, yard())
    pg.screenshot(path=f'{SHOTS}/53-rules-two-sixes.png')
    check('third six: roll cancelled (banner)', roll(6, 'Three 6s in a row') is True)
    check('  token did NOT move (still 46)', 'On board · 46' in yard(), yard())
    check('  turn passed to the other player, no extra turn', label() != who, label())
    check('  streak indicator reset', pg.locator('[data-testid=six-streak]').count() == 0)
    pg.screenshot(path=f'{SHOTS}/54-rules-cancelled.png')
    other = label()
    roll(6)                                             # other player: first six after the cancel
    check('other player keeps an independent counter (their first six → extra turn)', label() == other)
    roll(3)
    check('non-six ends the turn and resets', label() != other)
    log = pg.locator('text=Move Log').count()
    check('no JavaScript errors', not errs, errs[:2])
    b.close()
print('ALL RULE CHECKS PASSED' if ok else 'SOME CHECKS FAILED')
