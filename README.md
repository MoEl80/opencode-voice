# OpenCode-Voice

A mic button for the **official [OpenCode](https://opencode.ai) web UI**, on your phone or PC.
Tap the mic, speak, then tap again (any language your speech-to-text service supports). A couple of seconds later the text is in the prompt box at your cursor. It is never sent by itself.

![mic beside Send](docs/phone.png)

## Why a proxy and not a plugin?
OpenCode 2.4 has GUI plugins, but only the **Desktop app** loads them. The web UI you open from your phone never does. So OpenCode-Voice is a tiny local proxy (Node, no dependencies):

- It serves the official OpenCode web UI **unchanged** and adds one same-origin `<script>` (OpenCode's own CSP allows it).
- The script puts a mic button right before **Send**, on both the desktop layout and the phone layout.
- The recording goes to the proxy, which sends it to **the speech-to-text service you choose** and types the text into the prompt. OpenCode's editor sees it as normal typing.

## Requirements
- OpenCode 2.4+ with its background service running (`opencode service status`)
- Node 20+
- A speech-to-text service (see below): ElevenLabs, OpenAI, Groq, or a free local Whisper
- For the phone: [Tailscale](https://tailscale.com). Browsers only allow the mic over https or on localhost.

## Choose your speech-to-text
Set `stt` in `config.json`. Use `"provider": "elevenlabs"`, or `"provider": "openai"` for **any OpenAI-compatible** `/audio/transcriptions` service.

| Service | `stt` in config.json | Key |
|---|---|---|
| ElevenLabs Scribe (default) | `{ "provider": "elevenlabs", "model": "scribe_v2" }` | `ELEVENLABS_API_KEY` |
| OpenAI | `{ "provider": "openai", "model": "gpt-4o-mini-transcribe" }` | `OPENAI_API_KEY` |
| Groq (has a free tier) | `{ "provider": "openai", "baseUrl": "https://api.groq.com/openai/v1", "model": "whisper-large-v3-turbo", "keyEnv": "GROQ_API_KEY", "name": "Groq" }` | `GROQ_API_KEY` |
| Local Whisper, free and offline (e.g. [speaches](https://github.com/speaches-ai/speaches) or any OpenAI-compatible Whisper server) | `{ "provider": "openai", "baseUrl": "http://127.0.0.1:8000/v1", "model": "Systran/faster-whisper-small", "key": "none" }` | none |

Optional fields: `"language"` (`"ar"`, `"en"`, ...; empty = auto-detect), `"keyEnv"` (which environment variable holds the key), and `"keyFile"` (a file holding the key, either just the key or a markdown row `| OpenAI | `key` |`). Model names change over time, so check your provider's docs. Paid services bill the audio you send.

## Setup
```bash
git clone https://github.com/<you>/opencode-voice && cd opencode-voice
cp config.example.json config.json      # edit it: pick your stt service, see above
ELEVENLABS_API_KEY=... node server/proxy.mjs     # or OPENAI_API_KEY / GROQ_API_KEY, or nothing for local
```
The startup line says which service is used. If no key is found, the mic button stays hidden.
Open http://127.0.0.1:7712/. The proxy reads the OpenCode server address from `opencode service status` and the password from OpenCode's `service.json`, so no pairing link is needed.

**Phone:**
```bash
tailscale serve --bg --https=9481 http://127.0.0.1:7712
```
Then open `https://<your-machine>.<tailnet>.ts.net:9481/` on the phone and allow the microphone once.

### config.json
| Field | Meaning |
|---|---|
| `port` | Local port (default 7712) |
| `tailscaleHost` | Your machine's Tailscale name, e.g. `pc.tail1234.ts.net` |
| `phonePort` | The https port you gave `tailscale serve` (only used in the startup message) |
| `allowedLogins` | Tailscale logins allowed in from the phone, e.g. `["you@example.com"]` |
| `stt` | Speech-to-text service (see "Choose your speech-to-text") |
| `opencodeUrl` | Optional: OpenCode server URL if `opencode service status` is not available |

**Windows autostart:** put a shortcut to `start-hidden.vbs` in `shell:startup`. The log goes to `data\server.log`.

## Security
The proxy adds your OpenCode password itself, so it guards the door:
- It listens on `127.0.0.1` only.
- Requests through Tailscale must carry an allowed `Tailscale-User-Login`. Unknown `Host` names are refused (DNS rebinding).
- Requests that **another website** makes from your browser are refused: foreign `Origin`, cross-site `Sec-Fetch-Site`, cross-site WebSockets. Without this check, any page you visit could drive OpenCode (and its shell) through the proxy.
- The OpenCode password and your speech-to-text key never reach the page.
- Any program on your own computer can use the local port, just as it could reach OpenCode itself.

## Tests
```bash
npm test                                    # unit: proxy (fake OpenCode), security, every stt provider (fake services)
python test/e2e_proxy.py out "My session"   # real OpenCode page, headless Chromium, fake mic + fake transcriber
python test/e2e_proxy.py out phone "My session"
```
The end-to-end test needs `pip install playwright && playwright install chromium`. It types into the named session's prompt and clears it again; nothing is sent.

## License
MIT
