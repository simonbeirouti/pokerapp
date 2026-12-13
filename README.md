# Poker Chips

A shared chip tracker and betting dealer for playing poker with real cards and no physical chips.
Everyone opens the page on their phone. The dealer seats players at a table; the app runs the button,
blinds, order of action and bet amounts for No-Limit Texas Hold'em. Cards stay physical.

## Run

Requires Node.js 22.5 or newer. It uses the built-in `node:sqlite` and has no npm dependencies.

```sh
node server.js
# or, with a dealer PIN:
DEALER_PIN=1234 node server.js
# tests (engine unit tests + an HTTP run against a throwaway database):
node --test
```

The server listens on `127.0.0.1:3949` plus each network interface address (not `0.0.0.0`, so Tailscale Serve can hold the tailnet IP on the same port). State is stored in `poker.db` in this folder. Delete that file to start completely fresh.

Optional env vars: `PORT` (default 3949), `DB_FILE` (default `poker.db`), `DEALER_PIN` (if unset, `/dealer` is open), `HOST` (listen on just this address).

## How a game runs

1. Players open `/` and join by name. They land in the **lobby** with the starting stack. The dealer can also add players (for someone without a phone, or themselves) with **+ Add player** on the Players view.
2. The dealer opens `/dealer` and switches to **Players**: a list with the table on top and the lobby below. "Seat" adds a lobby player to the end of the table; ▲ / ▼ change the order (the list order is the order of action, clockwise); the Seated toggle sends a player back to the lobby; the "D" circle puts the dealer button on a player. Tapping a name opens add chips / take chips / set stack / remove. Up to 10 seats.
3. On **Table**, **Start hand**: the button moves to the next seated player with chips, blinds post automatically, and the player to act gets three buttons on their phone: Fold, Check or Call, and Bet or Raise (the amount is chosen in a sheet with presets, a stepper and a keypad).
4. When a betting round completes the street advances by itself and the dealer page says what to deal ("Deal the flop", "Deal the turn", ...). If everyone else folds, the last player gets the pot at once. If nobody can bet any more (all-in), it goes straight to showdown with a note to run out the board.
5. **Showdown**: the dealer ticks the winner(s) of each pot (main and side pots, only eligible players are offered) and awards it. A pot only one player can win is returned automatically.

The dealer's Table view shows the action buttons only on the dealer's own turn. On anyone else's turn it says who it is waiting for, with an **Act for …** button that shows that player's buttons for that one turn (for players without a phone). The ☰ menu holds **Undo** (the last action, including the one that ended a hand, until the dealer changes anything else), **Cancel hand** (refunds every chip), **I am…** (a playing dealer picks their own player, or **New player…** to add themselves; this is remembered per browser), blinds, starting stack and new game. Chip changes and removals are blocked for players in a live hand; during a hand the seating order is locked, but new players can be seated at the end.

Both pages work in portrait and landscape: the table fills the screen, and the buttons sit along the bottom in portrait or in a strip on the right in landscape.

## Rules implemented

- Heads-up: the button posts the small blind and acts first preflop, second after.
- Short stacks post what they have and are all-in. If the big blind is short, others still owe the full big blind (the excess comes back as an uncontested pot).
- Minimum bet is the big blind; a raise must be at least the previous bet or raise. An all-in for less is allowed but does not reopen betting for players who already acted, unless short all-ins add up to a full raise over what they last faced.
- The big blind gets the option when the action is just called around.
- Split pots divide evenly; odd chips go one each to winners clockwise from the first seat left of the button.
- Chips are conserved: balances plus chips in the middle only change through join, removal, dealer adjustment or a new game.

## URLs

- `http://<host>:3949/` is the player view.
- `http://<host>:3949/dealer` is the dealer view.

## API (JSON, POST unless noted)

- `GET /api/state`: settings, players (`seat` null = lobby), button, current hand (street, whose turn, legal actions, pots), `canUndo`.
- `/api/join {name}` (an existing name resumes that player); `/api/act {player_id, action, amount?, seq?}` where action is `fold | check | call | bet | raise | allin` and `amount` is the total to bet/raise **to** this street. `seq` rejects taps made against an out-of-date screen.
- Dealer (header `x-dealer-pin` if a PIN is set): `/api/dealer/add-player {name}` (409 if the name is taken), `/api/dealer/start-hand`, `/act {action, amount?, player_id?, seq?}` (for the player to act), `/undo`, `/cancel-hand`, `/award {pot, winner_ids}`, `/order {player_ids}` (the seated order; everyone else goes to the lobby), `/seat {player_id, seat|null}` (an occupied seat swaps), `/button {seat}`, `/adjust {player_id, delta | balance}`, `/remove {player_id}`, `/settings {small_blind, big_blind, starting_stack}`, `/new-game {starting_stack, clear_players}`.

Hand state is stored in SQLite after every action (with a snapshot per action for undo), so a server restart mid-hand resumes exactly. The engine is `engine.js` (pure functions, tested in `test/`).

## Over Tailscale

On the machine running the server:

```sh
tailscale ip -4          # e.g. 100.101.102.103
tailscale status         # shows this machine's MagicDNS name
```

Friends on the tailnet then open `http://100.101.102.103:3949/` or `http://<machine-name>:3949/`.
The full name `http://<machine-name>.<tailnet>.ts.net:3949/` also works.
If it doesn't connect, check that the macOS firewall allows incoming connections for `node`.

## Add to home screen

Both pages are installable PWAs (landscape, standalone). Open the HTTPS tailnet URL and use "Add to Home Screen" (iOS Safari) or "Install app" (Chrome/Android): from `/` for players, from `/dealer` for the dealer (it gets its own manifest and icon and opens `/dealer`).
The service worker only registers over HTTPS (or localhost); plain-HTTP LAN access still works, just without install or offline shell caching.

## HTTPS over the tailnet

The app is served over tailnet-only HTTPS with Tailscale Serve:

    tailscale serve --bg --https=3949 http://127.0.0.1:3949

- Players: https://simons-macbook-pro.tail457a05.ts.net:3949/
- Dealer: https://simons-macbook-pro.tail457a05.ts.net:3949/dealer

Turn it off with `tailscale serve --https=3949 off`. Every device needs Tailscale connected to this tailnet.

## Upgrading from the free-for-all version

On first start the old database is migrated: players keep their balances (plus any chips left in an unfinished pot) and land in the lobby; the old hand state is dropped.
