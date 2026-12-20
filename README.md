# SCC live odds

Live win chances for Speed Chess Championship matches. A static page: no server, no build
step, no keys. Each visitor's browser reads finished games from Chess.com's public API and
simulates the rest of the match.

## Host it on GitHub Pages (free)

1. On GitHub, create a new **public** repository, e.g. `scc-odds`.
2. Choose **uploading an existing file** and drop in `index.html`, `engine.js`, `preview.png` and this README. Commit.
3. Go to **Settings > Pages**, set Source to **Deploy from a branch**, pick `main` and `/ (root)`, and save.
4. After a minute or two it is live at `https://YOUR-NAME.github.io/scc-odds/`.

Link straight to a match with `?p1=MagnusCarlsen&p2=Hikaru`, and add `&date=2026-12-16` for an older one.

## Sharing

**Share** under the score makes a picture of the current state to send, copy or save.
A plain link shows the general `preview.png`, because messengers don't run the page. If you host
this elsewhere, change the `og:image` address near the top of `index.html`.

## Try it locally

Opening `index.html` by double-clicking does not work (browsers block workers there). Instead run
`python -m http.server 8780` in this folder and open http://localhost:8780/

## Good to know

- Only finished games are visible, so results arrive with Chess.com's delay and the running game is estimated.
- Model settings (game lengths, draw rates, segment lengths) are at the top of `engine.js`.
- Strength comes from six-month average ratings (gaps shrunk by about a third), the players' games against each other, and the results so far in the match. The settings were fitted to 77 past matches, about half of them SCC and the rest from a league with shorter segments; fitting on the SCC matches alone gives nearly the same values.
- Not affiliated with Chess.com.

## World Rapid Championship 2026

A separate page in `world/`, live at `https://ghotrix.github.io/scc-odds/world/`. It shows every player's
chances of winning, finishing in the top 3 or the top 10, and lets you follow particular players.

- Results come from the public Lichess broadcast. Lichess limits how fast it can be asked, so a first visit late in the event can take about a minute.
- `?event=rapid2025&round=10` replays last year's event.
- Each player's strength is worked out from their classical rating and recent rapid and blitz games. Online and blitz levels may differ from the rapid level, so many online games can't drown out results at the board. Games come from [The Week in Chess](https://theweekinchess.com/) archives. Only the resulting numbers are stored here (`rapid2026.json`), not the games.
- Model settings are at the top of `world/engine.js`. The strengths were fitted on 52,000 over-the-board rapid games from 2013 to 2026, and the simulation was checked on the 12 Swiss championships from 2013 to 2025.
- Pairings of future rounds are approximate, and the result of a play-off for first place is not picked up.
- Not affiliated with FIDE or Lichess.
