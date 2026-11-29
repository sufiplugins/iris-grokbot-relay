# IRIS Grok Bot relay

Talk to your own **Grok Bot** from your Even G2 glasses through IRIS, and read its reply on the lens.

IRIS can already talk to any agent that speaks the standard "chat completions" format (Settings, **Other model**). A Grok Bot does not speak that format, so this small program sits on your Mac between the two: IRIS asks it a question, it passes the question to your bot, and it streams the bot's answer back.

```
glasses -> IRIS (phone) -> IRIS server -> https address -> this relay on your Mac -> your Grok Bot
                                                   reply shows on the lens  <------------
```

Your Cursor API key stays on your Mac. The relay hands it only to a small local helper (listening on 127.0.0.1) that talks to your bot. It is never logged, never sent to IRIS, and never stored in this repo. IRIS only ever sees the address and the token you choose in step 4.

You need: a Mac that stays on, Node 22.13 or newer, an IRIS Pro plan, and Tailscale (free) for the public address.

## 1. Install

Open Terminal and run:

```
git clone https://github.com/sufiplugins/iris-grokbot-relay.git
cd iris-grokbot-relay
npm install
```

Don't have Node? Install it from https://nodejs.org (the LTS download), then open a new Terminal window.

## 2. Set the two secrets

```
cp .env.example .env
openssl rand -hex 24
```

The last command prints a long random string. That is your **relay token**: you invent it, and it is the password IRIS uses to reach your relay. Open `.env` in any text editor and fill in:

- `RELAY_TOKEN=` the random string you just made
- `CURSOR_API_KEY=` the Cursor API key of the account that owns your bot (Cursor dashboard, API keys)
- `GROKBOT_NAMES=` your bot's name, spelled **exactly** as it appears in the Grok Bot app (more than one: `Scout,Writer`)

Never share `.env` or paste it anywhere. It is already ignored by git.

## 3. Run it

```
npm start
```

Leave this window open. You should see `relay up on http://127.0.0.1:8787`.

Want to try the setup first without a real bot? `npm run mock` starts the relay with a pretend bot that needs no Cursor key (you still need `RELAY_TOKEN` and `GROKBOT_NAMES` in `.env`; you can leave `CURSOR_API_KEY` empty).

## 4. Give it a public https address

IRIS reaches your relay from its server, not from your phone, so an address that only works inside your home or tailnet will not do. Tailscale Funnel gives your Mac a public https address:

```
tailscale funnel --bg 8787
tailscale funnel status
```

The status line shows an address like `https://your-mac.your-tailnet.ts.net`. Funnel must be switched on for your tailnet first (Tailscale admin console, Access controls; its docs walk through it). To switch it off later: `tailscale funnel reset`.

A Cloudflare tunnel pointed at `http://127.0.0.1:8787` also works. A free "quick" tunnel changes address every run, so use a named one.

The address is public, but every request needs your token, so a long random token matters.

## 5. Connect IRIS

On your phone in IRIS: **Settings > Connections > Your agent** (or **Agents**). Add an agent and pick **Other model**:

| IRIS field | What to enter |
| --- | --- |
| Name | optional, e.g. `Grok Bot`; this is also what you say in "Tell Grok Bot to ..." |
| API base URL | the Funnel address from step 4, e.g. `https://your-mac.your-tailnet.ts.net/v1` |
| API key | your relay token from step 2 |
| Model | your bot's name, exactly as in `GROKBOT_NAMES` (with one bot configured, any text works) |

Tap **Test connection**. It should say connected. Then tap **Send a test to my glasses** and the bot's reply appears on the lens.

## Good to know

- **One question at a time per bot.** If your bot is still working on an earlier message, a new one is refused with "still working on an earlier message" and you can ask again in a moment.
- **Replies arrive message by message.** A Grok Bot sends whole messages, not word by word, so each message appears as the bot sends it.
- **The bot keeps its own conversation.** IRIS's own context lines are included with your words, but earlier turns are not re-sent: your bot already remembers them.
- **Names matter.** The Grok Bot service looks bots up by name and creates a new empty one for an unknown name. That is why the relay only talks to the names in `GROKBOT_NAMES`.
- **Keep it running.** If you close Terminal or the Mac sleeps, IRIS says it could not reach your agent. Run `npm start` again.

## How it works and what it relies on

- `relay.mjs` is the whole server: no web framework, one file. It answers `GET /v1/models` and `POST /v1/chat/completions` (streaming Server-Sent Events, or a single JSON reply if the caller asks for one). Everything else is refused, and every request needs `Authorization: Bearer <your token>`.
- It starts a local helper from `bdk/` (Cursor's `@cursor/bdk`, pinned to 0.2.18, installed by `npm install`) and calls its `grokbot__ask` and `grokbot__check` tools. Those are the same calls the community prototype [grokbot-g2](https://github.com/SergioAppen/grokbot-g2) uses. The newest releases (the package is now called `@grok/agent-sdk`, 0.7.x) no longer ship that Grok Bot extension, which is why this pins the older version.
- `@cursor/bdk` is Cursor's software under its own licence and terms. It is installed from npm, not copied into this repo, and you need your own Cursor account.
- This is an unofficial community tool, not made or endorsed by Cursor, x.ai or Even Realities.

## Tests

`npm test` runs the relay against the built-in pretend bot: token checks, streaming format, single-JSON reply, busy handling, and that secrets never reach the log.

## Licence

MIT, see `LICENSE`.
