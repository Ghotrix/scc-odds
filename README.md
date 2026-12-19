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
