# Pelacord

A peer-to-peer chat, voice and screen-share app. The UI and design system are derived from
[Fluxer](https://fluxer.app) (AGPL-3.0-or-later); the color tokens in `src/styles/theme.css`
come from Fluxer's own `GenerateColorSystem.ts` script.

Goal: drop Discord/Fluxer's paid media tier and run calls + 1080p screen share directly
between a small, fixed group, connected through a small self-hosted server (`tools/server`).

## Status

Working UI prototype (v0). Everything is client-side and persists to `localStorage`.
There is **no networking yet** — messages, files, profile and settings live only in the browser.

### Implemented

- Discord/Fluxer-style shell: channel sidebar, chat, member list.
- Text channels with grouped messages, hover timestamps, cozy/compact display.
- File attachments: images preview inline (with lightbox), other files render as a download card.
- Emoji picker and message composer (Enter to send, Shift+Enter for newline).
- Voice: joining a voice channel keeps the **chat full screen** (as if not in a call) and shows a
  **"Voice Connected" panel bottom-left** with mute, deafen, camera, screen-share and disconnect.
  Clicking the connected voice channel (or the panel) opens a **full-screen call view**: a
  participant grid, or the shared screen in focus with participants in a strip. Clicking any text
  channel closes the call view while staying connected.
- Member list with presence (online / idle / dnd / offline), bot tags, custom status.
- Settings modal:
  - **My Account**: display name, tag, custom status, bio, presence.
  - **Profile**: avatar upload, banner upload, banner gradients/color, accent color, live preview.
  - **Appearance**: theme (Dark / Light / Coal), font scale, message display, member list.
  - **Custom CSS**: override Fluxer/Pelacord CSS variables and inject a custom stylesheet.

### Not yet implemented

- Real networking. Messages/files are local only.
- Actual WebRTC media (voice, camera, screen share). The controls are wired to state only.
- The P2P signalling layer through the central server (see below).

## Run it

```bash
cd pelacord
npm install
npm run dev
```

Open http://localhost:5175.

Desktop app (the real target: through the central server):

```bash
npm run dev        # terminal 1: the UI
npm run electron   # terminal 2: the desktop shell + server mesh
```

The desktop shell starts a small signalling node on port `7788` and connects to every peer in
the roster. See **Desktop app** below.

```bash
npm run build      # producción web
npm run typecheck  # tsc --noEmit
npm run dist       # instalador de Windows (release/Pelacord Setup x.y.z.exe)
```

## Desktop app (servidor central)

Cada PelaCord se conecta por internet al servidor central del grupo (`tools/server`, hoy en
Oracle Cloud: `https://137-131-148-28.sslip.io`). No hace falta ZeroTier ni abrir puertos.

- **Malla:** presencia, chat, señales de la llamada, mundo, música y Pelaflix viajan por un
  WebSocket seguro (`wss://.../mesh`) que el servidor reenvía.
- **Archivos y fotos de perfil:** siguen viviendo en la PC de quien los mandó. El que los quiere
  pide `http://p-<id>.localhost:<puerto>/file/...` (Chromium resuelve `*.localhost` a la propia
  PC); PelaCord se lo pide al servidor, y el servidor al dueño, que lo sube en streaming.
- **Voz y video:** siguen siendo P2P (WebRTC). Si dos routers no se dejan atravesar, el audio
  pasa por el TURN del servidor (coturn, credenciales temporales de `/turn`).
- **Clave del grupo:** todo pide la clave. Se pega una vez en **Ajustes → Servidor**.
- **Red local:** en la misma casa además se descubren por broadcast UDP (`7787`) y se conectan
  directo (`7788` TCP), sin pasar por el servidor.

### Instalar o reinstalar el servidor

En una máquina Ubuntu con IP pública, copiá `tools/server/pelacord-server.cjs` y
`tools/server/setup.sh` y corré `sudo bash setup.sh <ip-publica>`. Abre en el firewall de
Ubuntu (y hay que abrir también en el del proveedor) `80`, `443` TCP/UDP, `3478` TCP/UDP y
`49160-49400` UDP. La clave queda en `/etc/pelacord/server.env` (`PELACORD_KEY`).

Para probar la llamada, los cambios de canal y los adjuntos con dos instancias locales, ejecutá
`npm run dev` y, en otra terminal, `node tests/desktop-integration.test.cjs`.

## Design provenance

- `src/styles/theme.css` — copied from Fluxer's generated `color-system.css`
  (produced by `fluxer_app/scripts/GenerateColorSystem.ts`). Same token names, same hues.
- Theming/custom-CSS model mirrors Fluxer's approach: CSS variables + a custom stylesheet.
- Fluxer is AGPL-3.0-or-later. Keep this project's license compatible if it ships.

## Delivery plan (decided)

- **Messages:** the **local log is the source of truth** (`src/lib/messageLog.ts`): each peer keeps the
  whole history on disk and, when it sees another peer, they exchange what is missing. **Firebase
  Firestore is a replica** (first choice while it is reachable, so the history also lives in the
  cloud), and the **server mesh is the fallback** (so the chat keeps working when the quota is
  exhausted or there is no internet). Both feed the same merge, so it does not matter which path a
  message takes — "last write wins" on `updatedAt`, with tombstones for deletes. What is written
  while Firestore is down is pushed up when it comes back.
- **Files:** the bytes are **not** uploaded to Firebase. Only file *metadata* goes to Firestore.
  The actual content is served **directly by the sender while they are online**, relayed by the central server.
  So a file is downloadable only while whoever shared it is connected — no storage bill.
- **Media (voice, camera, screen share):** never touches Firebase. It stays **P2P (WebRTC), with TURN on the central server as fallback**.
  Firebase is only the small message/metadata log.
- **Who is in a call (presence):** deliberately **NOT** on Firebase. It runs **peer-to-peer over
  the central server** through the desktop transport (`electron/main.cjs` + `src/lib/desktop.ts`), so it
  never consumes the free quota. In the browser (no desktop shell) it is local-only.
- **Music (the Jam):** the shared playback state travels over the **mesh**, never Firebase (realtime
  state on Firestore burned the quota and broke playback when the cloud was down). The audio comes
  from **yt-dlp** (YouTube), bundled with the app and self-updating. **Spotify is used as a catalog**:
  you log in with `Authorization Code + PKCE` (`electron/main.cjs`, loopback redirect), Pelacord
  lists your playlists and, when you hit play, resolves each song on YouTube and queues it — Spotify
  never provides the audio here (its API does not expose it).

## World sound effects

Menu and shop sounds are from **Case Portman Audio**. See the [world audio credits](public/sounds/world/CREDITS.md) for the full list of contributors and licenses.

## Roadmap

1. **Signalling.** WebRTC needs a signalling channel, and a browser cannot accept inbound
   connections. Two options: a tiny stateless relay (keeps the web app), or a desktop
   (Electron) app per peer with a static ZeroTier roster and peer-to-peer signalling sockets.
2. **Media.** Full-mesh WebRTC for a small group (<= 8), screen share as a published track.
   On ZeroTier the peers are mutually routable, so ICE host candidates suffice
   (`iceServers: []`), and no STUN/TURN is needed. Mind mDNS candidate obfuscation.
3. **Persistence.** Decide between a relay/server for history or a distributed approach.
4. **Scale.** Above ~4 participants or for many viewers, a mesh makes the publisher upload
   N-1 copies; a small SFU (e.g. self-hosted LiveKit) is the better fit.

## Project layout

```
src/
  App.tsx                      app shell (rail + sidebar + chat + members + settings)
  main.tsx                     entry point
  types.ts                     domain types
  state/store.tsx              reducer + context, localStorage, theme + CSS injection
  components/
    primitives.tsx             icons, Avatar, IconButton helpers
    ServerRail.tsx             left rail
    ChannelSidebar.tsx         channel list + user panel
    ChatView.tsx               header, message list, attachments, lightbox
    Composer.tsx               message input + file attach + emoji
    VoicePanel.tsx             in-call panel
    MemberList.tsx             right member list
    SettingsModal.tsx          account / profile / appearance / custom CSS
  styles/
    theme.css                  Fluxer color tokens (dark / light / coal)
    global.css                 reset + base tokens
    app.css                    component styles
```
