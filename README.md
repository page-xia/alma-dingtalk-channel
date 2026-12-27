# DingTalk Channels for Alma

An [Alma](https://alma.now) channel plugin that connects **one or more DingTalk apps (bots)** to your Alma bots through DingTalk **Stream mode**.

Repository: <https://github.com/page-xia/alma-dingtalk-channel>

Alma's built-in DingTalk integration has a single configuration slot. This plugin registers one Alma channel per DingTalk app, so a single Alma instance can receive messages from several DingTalk apps (for example, a *Recruiting Assistant* bot and an *HR Assistant* bot) and, in **Settings → Channels → Plugins**, allow different chats for each app and bind each chat to a different Alma bot.

- Zero npm dependencies: uses only Node's built-in `fetch`, `WebSocket` and `node:crypto` (Node.js ≥ 22).
- Uses the Alma Channel API (`channels:register`, Alma ≥ 0.4.3123, yetone/alma#382) and, for optional auto-allow, Alma's local settings API (`network:localhost`).
- Optional per-account **auto-allow** (`autoAllow`, off by default): new group and private chats are allowed automatically with a configured bot, mention/always rule, tools and owner-private policy — see the privacy warning below.
- **Emoji reactions** (on by default, `reactions: false` to disable): `🤔Thinking` on the user's message while Alma works, swapped for `🥳Done` when the reply is sent.
- Plain text only — see [Limitations](#limitations).

---

## How it works

1. For every enabled account in the plugin configuration, the plugin registers an Alma channel (`id` = the DingTalk `clientId`, or a hash of it if it contains characters Alma does not allow; display name = the account `name`).
2. For every account it opens a DingTalk Stream connection:
   - `POST https://api.dingtalk.com/v1.0/gateway/connections/open` with `{ clientId, clientSecret, ua, subscriptions }`, where the subscription is `{ "type": "CALLBACK", "topic": "/v1.0/im/bot/messages/get" }`. The response gives `endpoint` and `ticket`.
   - Opens a WebSocket to `${endpoint}?ticket=${ticket}`.
   - Handles `SYSTEM` frames (`CONNECTED`, `REGISTERED`, `KEEPALIVE`, `ping` → reply with the same frame, `disconnect` → reply then reconnect).
   - Acknowledges every robot message frame (`CALLBACK` with `{"response":"OK"}`, `EVENT` with `{"status":"SUCCESS"}`, always with `headers.messageId`) before processing it.
   - Reconnects with exponential backoff (1 s → 60 s, with jitter) when the socket closes or the gateway fails.
3. A received robot message is mapped to Alma's `ChannelMessage` and passed to `ch.receive(...)`:

   | Alma field | DingTalk robot message field |
   |---|---|
   | `id` | `msgId` |
   | `account` | channel id (stable id of the app) |
   | `chatId` | `conversationId` |
   | `chatName` | `conversationTitle` |
   | `kind` | `conversationType === "2"` → `group`, otherwise `private` |
   | `sender.id` | `senderStaffId` or `senderId` |
   | `sender.name` | `senderNick` |
   | `text` | `text.content` with the leading `@robot` mention removed |
   | `mentioned` | `isInAtList === true` |

   Only `msgtype: "text"` messages are forwarded; other message types are acknowledged and skipped with a log line.
4. Alma decides whether the chat is allowed, which bot answers, whether a group is answered only when the bot is mentioned, session isolation and deduplication.
   - If the account has `"autoAllow": true` and `receive()` returns `waiting`, the plugin reads `pluginChannels.chats` from `GET http://127.0.0.1:${ALMA_PORT:-23001}/api/settings`, appends one row for the chat (`channel: "plugin:dingtalk-channel:<channelId>"`, `chat: "<channelId>/<chatId>"`, `name`, `kind`, `bot`, `answer`, `tools`, `mine`), writes the full array back with `PUT /api/settings` (`{"pluginChannels":{"chats":[...]}}`, which Alma deep-merges), and then calls `receive()` again with the same message and id `<id>-a` — Alma does not answer messages received while the chat was waiting, so the fresh id is what gets it into the answer flow.
   - Concurrent messages from the same chat share one in-flight write; a fresh `GET` is checked before writing so an already-allowed chat (or an entry added by hand) is never duplicated; all auto-allow writes are serialized; a failed write is only logged and later messages try again.
5. When Alma answers, it calls the channel's `send({ account, chatId, kind, text, replyTo })`. The plugin POSTs the text to the **sessionWebhook** carried by the latest message of that chat:

   ```json
   { "msgtype": "text", "text": { "content": "..." } }
   ```

   The last sessionWebhook per chat is cached together with `sessionWebhookExpiredTime`. DingTalk session webhooks expire (normally after 1.5 hours); an expired, refused or missing webhook is logged and the send fails with a clear error, so Alma can show the failure in the chat's settings. A new message from that chat refreshes the webhook.
6. With reactions on (the default), a message Alma accepts (`queued`) immediately gets `thinkingEmotion` (default `🤔Thinking`). When Alma sends the first part of the answer — `send()` is called with `replyTo` — the plugin recalls that emotion and puts `doneEmotion` (default `🥳Done`) on the same DingTalk message. Later split parts have no `replyTo` and are skipped.
   - Both calls use the robot access token from `POST https://api.dingtalk.com/v1.0/oauth2/accessToken` with `{appKey, appSecret}`, cached until shortly before `expireIn` (2 hours normally, refreshed 5 minutes early).
   - Request body, per [yetone/alma PR #459](https://github.com/yetone/alma/pull/459): `POST /v1.0/robot/emotion/reply` (and `/recall`) with header `x-acs-dingtalk-access-token` and `{robotCode, openMsgId, openConversationId, emotionType: 2, emotionName, textEmotion: {emotionId: "2659900", emotionName, text, backgroundId: "im_bg_1"}}`.
   - Reaction calls are fire-and-forget: a failure is logged (`thinking reaction failed ...`, `recall reaction failed ...`, `done reaction failed ...`) and never blocks receiving or replying. Messages Alma does not answer (`waiting` without auto-allow, `ignored`, `duplicate`, `busy`) get no reaction.

The protocol details above were checked against the official SDK source code:

- [`open-dingtalk/dingtalk-stream-sdk-nodejs`](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs) (`src/constants.ts`, `src/client.ts`)
- [`open-dingtalk/dingtalk-stream-sdk-python`](https://github.com/open-dingtalk/dingtalk-stream-sdk-python) (`dingtalk_stream/stream.py`, `frames.py`, `handlers.py`, `chatbot.py`)

---

## Requirements

- Alma **0.4.3123 or newer** (Channel plugin API, #382).
- Node.js **22 or newer** (Alma ships a recent Electron runtime; the tests and plugin use the global `WebSocket` and `fetch`).
- One or more DingTalk internal enterprise apps with:
  - **Robot** capability added in the DingTalk developer console,
  - message receiving mode set to **Stream mode** (not HTTP webhook),
  - the app published / version released.

Each app gives you a **Client ID** (AppKey) and **Client Secret** (AppSecret).

---

## Installation

### Option A — install from GitHub

1. In Alma open **Settings → Plugins → Install → Git Repository URL** and paste:

   ```
   https://github.com/page-xia/alma-dingtalk-channel
   ```

   Or clone the repository straight into Alma's global plugins directory:

   ```bash
   git clone https://github.com/page-xia/alma-dingtalk-channel.git ~/.config/alma/plugins/dingtalk-channel
   ```

   (On Alma the global plugins directory can also be confirmed at `GET /api/plugins-path`; workspace-local plugins live in `<workspace>/.alma/plugins/dingtalk-channel/`.)

2. Open **Settings → Plugins**, click **Refresh** if needed, enable **DingTalk Channels**, and make sure the `channels:register` permission is granted (permissions are shown on the plugin row).

### Option B — install via the alma-plugins marketplace

This plugin is prepared for submission to [`yetone/alma-plugins`](https://github.com/yetone/alma-plugins). Once it is accepted there (under `plugins/dingtalk-channel/` with a `registry.json` entry), it appears in Alma under **Settings → Plugins → Marketplace** and can be installed with one click. The marketplace PR is handled separately from this repository.

---

## Configuration

### 1. Configure the DingTalk apps

In **Settings → Plugins**, find **DingTalk Channels** and open **Configuration**. The dialog shows one field, **Accounts** (a multiline text box; the manifest property is `accounts`).

Alma's configuration dialog only renders `boolean` (switch), `string` (multiline text box) and `number` fields — `array` and `object` properties are not rendered at all. That is why `accounts` is a **string containing a JSON array** rather than an array type.

Paste a JSON array with one object per DingTalk app. Example with two auto-allowing accounts:

```json
[
  {
    "name": "数字招聘助理",
    "clientId": "dingxxxxxxxxxxxxxxxx",
    "clientSecret": "your-client-secret-1",
    "autoAllow": true,
    "bot": "zhaopin",
    "answer": "mention"
  },
  {
    "name": "数字HR助理",
    "clientId": "dingyyyyyyyyyyyyyyyy",
    "clientSecret": "your-client-secret-2",
    "autoAllow": true,
    "bot": "hr",
    "answer": "mention",
    "tools": true,
    "mine": true,
    "reactions": true,
    "thinkingEmotion": "🤔Thinking",
    "doneEmotion": "🥳Done"
  }
]
```

Fields per account:

| Field | Required | Meaning |
|---|---|---|
| `name` | recommended | Display name of the channel in Alma. Defaults to `DingTalk <n>` when omitted. |
| `clientId` | yes | DingTalk app Client ID (AppKey). Also used to build the stable Alma channel id. |
| `clientSecret` | yes | DingTalk app Client Secret (AppSecret). Never written to logs. |
| `enabled` | no | Boolean, defaults to `true`. Set `false` to keep an account in the list without connecting. |
| `autoAllow` | no | Boolean, defaults to `false`. When `true`, a new group or private chat that Alma reports as `waiting` is added to Alma's allow list automatically and the message is re-submitted, without clicking Allow. |
| `bot` | no | Alma bot id/slug bound to chats added by auto-allow (the value shown for the bot in Alma, e.g. `"hr"`, `"zhaopin"`). Empty or omitted = the default bot. |
| `answer` | no | `"mention"` (default) or `"always"`: for groups added by auto-allow, reply only when the bot is @-mentioned or to every message. Private chats ignore this field (stored as `"always"`). |
| `tools` | no | Boolean, defaults to `false`. Lets the bot use its tools in auto-allowed chats of this account. |
| `mine` | no | Boolean, defaults to `false`. Private chats only: `true` marks auto-allowed private chats as **This is me** so the bot answers with its full identity, memory and workspace. Always `false` for groups. |
| `reactions` | no | Boolean, defaults to `true`. Emoji reaction on the user's message while Alma works (thinking) and when the reply is sent (done). `false` disables reactions completely — no access token or emotion API calls are made for this account. |
| `thinkingEmotion` | no | Text emotion name put on a queued message while Alma works. Default `"🤔Thinking"`. |
| `doneEmotion` | no | Text emotion name replacing it once the first reply part is sent. Default `"🥳Done"`. |

Auto-allowed rows are written to Alma's `pluginChannels.chats` as
`{"channel":"plugin:dingtalk-channel:<channelId>","channelName":"<name>","chat":"<channelId>/<chatId>","name":"<chat or sender name>","kind":"group|private","bot":"<bot or empty>","answer":"mention|always","tools":true|false,"mine":true|false}`.
The `chat` value is Alma's composite chat key (`<account>/<chatId>`), matching what Alma's `pluginchannels` checks `receive()` against. Already-allowed chats keep their manual settings; the plugin only adds entries for chats Alma reports as waiting.

Click **Save**. The plugin restarts all connections and channels whenever settings change. Invalid JSON or incomplete entries are logged and skipped; other valid accounts keep working.

> The configuration dialog shows the text as a multiline field, so you can paste and edit the JSON directly. The channel id is derived from `clientId`, so renaming an account or reordering the array keeps Alma's allowed-chat settings intact.

### 2. Allow chats and bind a bot to each chat

After the plugin is enabled and connected:

1. In DingTalk, send a message to each bot:
   - in a group: `@BotName your message`,
   - privately: any message.
2. Nobody is answered before you allow the chat. Each chat that writes appears in **Settings → Channels → Plugins** (listed under the channel whose `name` is the account `name`), with status *waiting*.
3. For each chat, allow it, then:
   - pick the Alma **bot** that should answer in that chat (so the *Recruiting* group can use a different bot than the *HR* group),
   - for groups, choose whether the bot answers **every message** or **only when mentioned**,
   - for your own private chat with a bot, pick **This is me** if you want the full Alma experience (memories, profile, etc.).
4. A message that arrived before the chat was allowed is **not** answered later — send it again.
5. Send `/new` in a chat to start its conversation over.

The plugin logs a hint whenever `receive()` returns `waiting`. Allowed chats stay configured across plugin restarts and settings changes.

### 3. Auto-allow and privacy

With `"autoAllow": true` on an account, you do **not** need to approve each chat manually:

1. The first message from a new group or private chat makes Alma return `waiting`.
2. The plugin appends the chat to `pluginChannels.chats` (bot, answer, tools, mine from that account's settings) through the local settings API and logs `auto-allowed chat <chatId> (<kind>) -> bot <bot or default>`.
3. The same message is submitted again as `<id>-a` and is answered; later messages from that chat go straight through. Managed chats can still be edited or removed in **Settings → Channels → Plugins**.

> [!WARNING]
> **Auto-allow removes manual approval for the whole account.** Any group where someone can `@` the bot, and any private chat that can message the bot, is allowed automatically the first time it writes. Anyone in those chats can then talk to the configured Alma bot.
>
> - `mine: true` makes **every** auto-allowed private chat of that account count as **you** ("This is me"): the bot then uses its identity, memory and workspace there. Enable it only for a bot that only you can message privately.
> - `tools: true` lets the bot run commands and read files on this computer for whoever writes in those chats (as Alma's own warning says). Keep it off unless the group is trusted, or pair it with `answer: "mention"` and a private-only bot.
> - For shared groups, `answer: "mention"` (the default) limits replies to messages that `@` the bot. Leave `autoAllow` off (the default) when you want to approve every chat and choose its bot by hand.
> - A failed settings write is logged (`auto-allow failed for chat ...`) and the message stays unanswered; later messages retry automatically.

### 4. Emoji reactions

On by default for every account (`"reactions": true`). When someone writes to the bot:

1. If Alma accepts the message (`receive()` returns `queued`), the plugin puts `thinkingEmotion` — default `🤔Thinking` — on that DingTalk message: `POST /v1.0/robot/emotion/reply`.
2. When Alma sends the first part of the answer (`send()` with `replyTo`), the plugin recalls the thinking emotion (`POST /v1.0/robot/emotion/recall` with the same emotion) and puts `doneEmotion` — default `🥳Done` — on the same message.
3. Later parts of a split reply carry no `replyTo` and make no emotion calls. Messages that are not answered (`waiting` without auto-allow, `ignored`, `duplicate`, `busy`) get no reaction.

The calls follow Alma's own DingTalk integration ([yetone/alma PR #459](https://github.com/yetone/alma/pull/459)): `emotionType: 2` is a text emotion, `textEmotion` repeats the name with `emotionId: "2659900"` and `backgroundId: "im_bg_1"`, `robotCode` is the app's `clientId`, `openMsgId` is the DingTalk `msgId` and `openConversationId` is `conversationId`. Recall reuses the same `openMsgId` / `openConversationId` / `emotionName` (the API answer `{"result":true}` carries no separate credential). Reactions use a robot access token from `POST /v1.0/oauth2/accessToken` with `{appKey, appSecret}`, cached until shortly before expiry and shared by concurrent calls. `thinkingEmotion` / `doneEmotion` are passed verbatim, so they must be text emotion names DingTalk accepts; keep the defaults unless you know a supported one. Every reaction call is fire-and-forget: errors are logged (with the message id and HTTP status) and never stop a message from reaching Alma or a reply from being sent. Set `"reactions": false` on an account to disable all of this for it — no token request is made either.

> Note: the thinking reaction is removed only when a reply is sent. If Alma never calls `send()` for a message (for example the turn ended without an answer, or the session webhook had expired), `🤔Thinking` stays on the user's message.

---

## Limitations

- **Plain text only.** The Alma Channel API currently carries plain text only, so images, files, cards, rich text and proactive (unsolicited) messages are not supported. See [yetone/alma#512](https://github.com/yetone/alma/issues/512). Non-text DingTalk messages are acknowledged and skipped.
- **Replies need a recent incoming message.** DingTalk lets a Stream bot reply only through the `sessionWebhook` of a message it received, and that webhook expires (normally 1.5 hours). If an Alma answer takes longer than the webhook's lifetime, or the webhook is rejected, the reply fails and is logged; the chat has to send a new message to refresh the webhook.
- **No proactive push.** The plugin cannot start a new message in a chat; it can only reply to chats that recently messaged the bot.
- **Mention stripping is heuristic.** DingTalk prefixes group text with `@<robot name> `. The robot's display name is not part of the Stream payload, so the plugin removes the first leading `@token` plus whitespace. A bot name containing spaces would lose only its first word (for example `@HR Assistant hi` becomes `Assistant hi`). Use a bot name without spaces if you rely on `@`-mention text.
- **One Stream connection per app.** One DingTalk app should be connected by one Alma instance; each account entry becomes one Alma channel. Duplicate `clientId` entries are skipped with a warning.
- **Long-message limit.** `maxLength` is set to `18000` UTF-16 units per message. DingTalk documents text messages up to about 20,000 characters; the margin covers splitting and emoji. Alma splits long answers to this length automatically.
- **Credentials live in Alma plugin settings.** `clientSecret` is stored as part of Alma's plugin settings (and is visible in the editable Accounts field). Do not share your settings export; logs never contain the secret or the Stream ticket.
- **Emoji reactions are best-effort.** DingTalk's text emotions are limited to its supported names (defaults `🤔Thinking` / `🥳Done`, from Alma PR #459); custom `thinkingEmotion` / `doneEmotion` values may be rejected and are only logged. A thinking reaction stays in place when Alma never sends a reply (turn failed, no answer, or the sessionWebhook had already expired). The reactions API adds outbound calls to `api.dingtalk.com` (token + emotion endpoints) on top of the Stream connection.
- **No tool/command UI.** This plugin only registers channels; configuration is done in Settings.

---

## Logs and privacy

All diagnostic output goes through Alma's plugin logger (`logger.info/warn/error`):

- account connection state (`connecting`, `connected`, `CONNECTED`, `REGISTERED`, reconnect delays, closes),
- every received message's outcome (`queued` / `waiting` / `ignored` / `duplicate` / `busy`) and skip reasons,
- webhook reply success, expiry, HTTP errors and DingTalk `errcode`/`errmsg`,
- auto-allow results (`auto-allowed chat <chatId> (<kind>) -> bot <bot or default>`, already-allowed skips, and the reason when reading/writing Alma's settings fails),
- emoji reaction failures (`thinking reaction failed for message <msgId>: ...`, `recall reaction failed ...`, `done reaction failed ...`).

`clientSecret`, the Stream `ticket` and the robot access token are never logged, and webhook URLs (which contain session credentials) are never logged in full. Errors include only the chat id, HTTP status and DingTalk error codes. Auto-allow talks only to Alma's local settings API (`http://127.0.0.1:${ALMA_PORT:-23001}/api/settings`); reactions use `https://api.dingtalk.com` (`/v1.0/oauth2/accessToken`, `/v1.0/robot/emotion/reply|recall`).

---

## Project layout

```
manifest.json            Alma plugin manifest (type: integration, channels:register, network:localhost)
main.js                  Plugin entry: activate() → per-account channels + Stream clients + auto-allow
lib/accounts.js          Parse/validate the accounts JSON, stable channel ids and channel keys
lib/auto-allow.js        Add waiting chats to Alma's pluginChannels.chats via the local settings API
lib/stream.js            Zero-dependency DingTalk Stream client (open, WS, ACK, reconnect)
lib/message.js           DingTalk robot message → Alma ChannelMessage (@ mention stripping)
lib/reactions.js         🤔Thinking / 🥳Done emoji reactions and cached robot access token
lib/webhook.js           sessionWebhook cache and text reply sender
test/*.test.js           node:test suites
test-support/            Local fake DingTalk gateway/WebSocket/webhook/token/emotion API, fake Alma context and settings API
```

---

## Tests

Zero dependencies. Requires Node.js ≥ 22 (built-in WebSocket and `fetch`).

```bash
node --test        # or: npm test
```

The tests start a local fake DingTalk Stream gateway (`POST /v1.0/gateway/connections/open`), a minimal WebSocket server implementing RFC 6455, a fake sessionWebhook endpoint, fake `accessToken` and `robot/emotion/reply|recall` endpoints, and a fake Alma settings API (`GET`/`PUT /api/settings` with deep-merge). No real DingTalk credentials or network access are used. Covered:

- account parsing, validation, stable channel ids, secret never logged, normalization of `autoAllow`/`bot`/`answer`/`tools`/`mine`/`reactions`/`thinkingEmotion`/`doneEmotion`;
- robot message mapping (group/private, senderStaffId fallback, `@` stripping, `mentioned`);
- open request and subscription payload, WebSocket ticket, SYSTEM `ping` reply, `KEEPALIVE` silence, CALLBACK/EVENT ACK payloads, other-topic handling;
- `receive()` calls per account and ACK for each message;
- `send()` posting to the cached sessionWebhook, cache per chat, expiry, DingTalk `errcode`, HTTP failure;
- reconnect after socket close, exponential backoff on gateway failure, reset after a healthy connection, no reconnect after `stop()`;
- auto-allow: `waiting` → `GET /api/settings` → `PUT` full `pluginChannels.chats` array → second `receive()` with id `<id>-a` → `queued`; group vs private field mapping (`bot`, `answer`, `tools`, `mine`); already-allowed entries not rewritten; `autoAllow: false` making no settings calls; concurrent messages from one chat sharing a single write; failed `PUT` logged without crashing and retried on later messages;
- reactions: queued message → `reply` with `🤔Thinking` using the right `msgId`, `openConversationId`, `robotCode` and bearer header; `send()` with `replyTo` → `recall` thinking + `reply` `🥳Done`; later parts without `replyTo` skipped; custom `thinkingEmotion`/`doneEmotion`; `reactions: false` making no token/emotion calls; waiting messages getting no reaction; token fetched once and shared, refreshed before expiry; emotion/token API failures logged without blocking receive or send; auto-allow `-a` replyTo mapped back to the DingTalk `msgId`;
- settings change restarting connections/channels, invalid JSON closing everything, `dispose()` closing sockets and disposing channels.

---

## Releases and community

- **Source repository:** <https://github.com/page-xia/alma-dingtalk-channel> (branch `main`). Install it from GitHub as described in [Option A](#option-a--install-from-github).
- **Marketplace:** a pull request to [`yetone/alma-plugins`](https://github.com/yetone/alma-plugins) adding `plugins/dingtalk-channel/` and a matching `registry.json` entry (id `dingtalk-channel`, type `["integration"]`, repository `https://github.com/page-xia/alma-dingtalk-channel`, path `plugins/dingtalk-channel`) is handled separately. Alma reads the registry from `https://raw.githubusercontent.com/yetone/alma-plugins/main/registry.json`; once merged, the plugin is installable from the marketplace.
- **Versioning:** keep `version` in `manifest.json` and `package.json` in sync (currently `1.2.0`) and tag releases as `vX.Y.Z`.
- **Cache-busting for re-enable:** when Alma re-enables a JS plugin it reloads only the entry point (`import('main.js?t=<now>')`); relative imports inside the plugin stay in Node's ESM module cache. `main.js` and `lib/stream.js` therefore import local files with a version query string (currently `?v=1.2.0`). **When bumping the version, update the `?v=` strings in `main.js` and `lib/stream.js` too** — a re-enable relies on that change to load the new modules.

---

## License

[MIT](./LICENSE)

---

## 中文说明

### 这是什么

一个通用的 Alma 钉钉渠道插件：通过钉钉 **Stream 模式**接入**多条钉钉应用（机器人）**。每条启用的应用在 Alma 中注册为一个独立渠道，因此一个 Alma 实例可以同时接「数字招聘助理」「数字HR助理」等多个钉钉机器人，并在 **Settings → Channels → Plugins** 中分别授权群聊、给每个群绑定不同的 Alma Bot。

零 npm 依赖，只用 Node 自带的 `fetch`、`WebSocket`（要求 Node ≥ 22），权限为 `channels:register` 与 `network:localhost`（可选自动放行时访问本机 Alma 设置 API），要求 Alma ≥ 0.4.3123。支持按账号配置自动放行（`autoAllow`）和消息表情回复（默认开启：处理中贴 `🤔Thinking`，回复发出后撤回并换成 `🥳Done`）。

### 安装

仓库地址：<https://github.com/page-xia/alma-dingtalk-channel>

- **从 GitHub 安装**：在 Alma 打开 **Settings → Plugins → Install → Git Repository URL**，填入 `https://github.com/page-xia/alma-dingtalk-channel`；或者直接
  `git clone https://github.com/page-xia/alma-dingtalk-channel.git ~/.config/alma/plugins/dingtalk-channel`。
  然后在 **Settings → Plugins** 点击 **Refresh**，启用 **DingTalk Channels** 并确认已授予 `channels:register` 权限。
- **通过 alma-plugins 市场安装**：本仓库已准备提交到 [`yetone/alma-plugins`](https://github.com/yetone/alma-plugins)（`plugins/dingtalk-channel/` + `registry.json`），合并后会出现在 **Settings → Plugins → Marketplace** 中，可一键安装；该 PR 单独处理。

### 配置多条钉钉应用

先在钉钉开发者后台为每个应用添加「机器人」能力，消息接收方式选 **Stream 模式**，并发布应用。然后在 Alma 的 **Settings → Plugins → DingTalk Channels → Configuration** 中，把 **Accounts** 多行文本框填成 JSON 数组（Alma 的设置对话框不会渲染 `array`/`object` 类型，所以这里用字符串存 JSON）：

```json
[
  {
    "name": "数字招聘助理",
    "clientId": "dingxxxxxxxx",
    "clientSecret": "secret-1",
    "autoAllow": true,
    "bot": "zhaopin",
    "answer": "mention"
  },
  {
    "name": "数字HR助理",
    "clientId": "dingyyyyyyyy",
    "clientSecret": "secret-2",
    "autoAllow": true,
    "bot": "hr",
    "answer": "mention",
    "tools": true,
    "mine": true,
    "reactions": true,
    "thinkingEmotion": "🤔Thinking",
    "doneEmotion": "🥳Done"
  }
]
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 建议 | 渠道显示名，不填默认 `DingTalk <n>` |
| `clientId` | 是 | 钉钉应用 Client ID（AppKey），同时用于生成稳定的 Alma channel id |
| `clientSecret` | 是 | 钉钉应用 Client Secret（AppSecret），绝不会写入日志 |
| `enabled` | 否 | 默认 `true`；`false` 可保留配置但暂不连接 |
| `autoAllow` | 否 | 默认 `false`；`true` 时，该账号收到 `waiting` 的新群聊/私聊会自动加入 Alma 允许列表并重新投递消息，无需手工授权 |
| `bot` | 否 | 自动放行时绑定的 Alma Bot id/slug（如 `"hr"`、`"zhaopin"`）；留空 = 默认 Bot |
| `answer` | 否 | `"mention"`（默认）或 `"always"`；群聊仅 @ 时回复或每条都回复；私聊忽略此字段（写入为 `"always"`） |
| `tools` | 否 | 默认 `false`；允许自动放行的聊天里的 Bot 使用工具 |
| `mine` | 否 | 默认 `false`；仅对私聊有意义，`true` = 这是用户本人的私聊（This is me），Bot 以完整身份/记忆/工作区回答；群聊永远为 `false` |
| `reactions` | 否 | 默认 `true`；收到消息后贴「处理中」表情、回复发出后换成「完成」表情。设为 `false` 完全关闭该账号的表情回复（也不会请求 accessToken） |
| `thinkingEmotion` | 否 | 处理中使用的钉钉文本表情名，默认 `"🤔Thinking"` |
| `doneEmotion` | 否 | 回复发出后替换使用的表情名，默认 `"🥳Done"` |

实现上：`autoAllow: true` 后，Alma 返回 `waiting` 时插件会读取 `GET http://127.0.0.1:${ALMA_PORT:-23001}/api/settings` 里的 `pluginChannels.chats`，追加一条 `{channel: "plugin:dingtalk-channel:<channelId>", channelName, chat: "<channelId>/<chatId>", name, kind, bot, answer, tools, mine}`，再用 `PUT /api/settings` 写回完整数组（Alma 会深度合并，其他设置不变），最后用同一个消息、新 id `<id>-a` 再调一次 `receive()` 把它送进回答流程。同一聊天并发来多条只写一次；已存在的条目不重复写；PUT 失败只记日志，后续消息会重试。

保存后插件会自动重启全部连接与渠道；配置写错只会记录日志并跳过出错项，不影响其它账号。

### 授权群聊、绑定不同 Bot

1. 在钉钉里给机器人发消息（群里 `@机器人`，或私聊）；
2. 未授权的群/私聊不会被回复，首次来消息后会出现在 **Settings → Channels → Plugins**；
3. 在对应渠道下允许该群/私聊，选择回答它的 Alma Bot，群聊还可选「每条都回复」或「仅被 @ 时回复」；自己私聊机器人时可勾选 **This is me**；
4. 授权前收到的消息不会补答，需重新发送；发送 `/new` 可重置该会话。

### 自动放行与隐私提醒

账号配置了 `"autoAllow": true` 时，新群聊/私聊首次来消息会自动放行并按配置绑定 `bot` / `answer` / `tools` / `mine`，不需要手工点授权；日志会输出 `auto-allowed chat <chatId> (<kind>) -> bot <bot 或 default>`。之后仍可在 **Settings → Channels → Plugins** 里修改或删除该聊天。

> [!WARNING]
> **自动放行会解除整个账号的人工审批。** 任何能 `@` 机器人的群、任何能给机器人发私信的私聊，第一次发言都会被自动放行并交给配置的 Bot 回答。
>
> - `mine: true` 会让该账号**所有**自动放行的私聊都被当作「你本人」：Bot 会使用完整身份、记忆和工作区。只应对只有你能私聊的机器人开启。
> - `tools: true` 会让能发消息的人让 Bot 在这台电脑上执行命令、读取文件；共享群建议保持 `false`，或配合 `answer: "mention"` 使用。
> - 共享群建议用 `answer: "mention"`（默认，仅被 @ 时回复）；需要逐个人工审批时保持 `autoAllow: false`（默认）。
> - 写入设置失败时会记录 `auto-allow failed for chat ...` 及原因，该条消息保持未回答，后续消息会自动重试。

### 表情回复

每个账号默认开启（`"reactions": true`），流程参考 Alma 自带钉钉集成（[yetone/alma PR #459](https://github.com/yetone/alma/pull/459)）：

1. 消息被 Alma 接受（`receive()` 返回 `queued`）后，立刻调用 `POST https://api.dingtalk.com/v1.0/robot/emotion/reply` 给该条钉钉消息贴 `thinkingEmotion`（默认 `🤔Thinking`）。
2. Alma 发送回复第一段时（`send()` 带 `replyTo`；Alma 只在第一段带），先 `POST /v1.0/robot/emotion/recall` 撤回 `thinkingEmotion`，再 `POST /v1.0/robot/emotion/reply` 贴 `doneEmotion`（默认 `🥳Done`）。后续分段没有 `replyTo`，直接跳过。
3. 不会被回答的消息（`waiting` 且未开自动放行、`ignored`、`duplicate`、`busy`）不贴表情。

请求体与 PR 一致：`{robotCode: clientId, openMsgId: msgId, openConversationId: conversationId, emotionType: 2, emotionName, textEmotion: {emotionId: "2659900", emotionName, text, backgroundId: "im_bg_1"}}`，header 带 `x-acs-dingtalk-access-token`。accessToken 通过 `POST /v1.0/oauth2/accessToken`（body `{appKey, appSecret}`）获取并缓存到过期前 5 分钟再刷新，并发调用共享同一次获取。撤回沿用同一个 `openMsgId` / `openConversationId` / `emotionName`（PR 实现中接口返回 `{"result":true}`，没有单独的凭证字段）。所有表情调用都是 fire-and-forget：失败只记日志（`thinking reaction failed ...` / `recall reaction failed ...` / `done reaction failed ...`），不影响消息进入 Alma 或回复发送。`thinkingEmotion` / `doneEmotion` 原样传给钉钉，必须是钉钉支持的文本表情名，除非确认支持否则保持默认值。

> 注意：只有真正发出回复时才会撤回「处理中」表情。如果 Alma 从未对该消息调用 `send()`（例如本轮没有产出回答、或 `sessionWebhook` 已过期导致发送失败），用户消息上的 `🤔Thinking` 会保留。

### 限制

- 目前 Alma Channel API 只支持**纯文本**：图片、文件、卡片、富文本和主动推送暂不支持（见 yetone/alma#512）；非文本消息会 ACK 后跳过。
- 回复只能发到最近一条消息携带的 `sessionWebhook`，该地址约 1.5 小时过期；过期或失效时会记录日志并让发送失败，等群/私聊再发一条新消息即可刷新。
- 群消息开头的 `@机器人名` 会被去掉；机器人显示名本身带空格时只能按第一个词截断，建议机器人名不要带空格。
- `maxLength` 设为 18000（钉钉文本消息上限约 2 万字符，留出余量），超长回复由 Alma 自动分段。
- `clientSecret` 保存在 Alma 插件设置里（配置框可见），日志中绝不会输出 secret 和 Stream ticket；不要在分享设置导出时泄露。
- 表情回复是尽力而为：钉钉文本表情名受接口支持列表限制（默认值来自 Alma PR #459），自定义 `thinkingEmotion` / `doneEmotion` 可能被拒并只记日志；Alma 没有调用 `send()` 的消息（回答失败、无回答、webhook 过期）不会撤回 `🤔Thinking`；表情功能会在 Stream 连接之外额外请求 `api.dingtalk.com` 的 token 与 emotion 接口。

### 测试

```bash
node --test
```

测试全部本地运行：假钉钉网关、假 WebSocket 服务、假 sessionWebhook、假 `accessToken` 与 `robot/emotion/reply|recall` 接口、假 Alma 设置 API（`GET`/`PUT /api/settings`，模拟深度合并），不需要真实钉钉凭据。覆盖 open→订阅→收消息→`receive()` 映射、群/私聊、sender、去 @、mentioned、ACK、webhook 回复/缓存/过期/失败、断线退避重连、settings 变化重启、dispose，自动放行（`waiting` → 写 `pluginChannels.chats` → 用 `<id>-a` 重投为 `queued`、字段映射、不重复写、并发只写一次、PUT 失败可重试），以及表情回复：`queued` → 用正确 `msgId`/token 调 `reply` 贴 `🤔Thinking`、`send` 带 `replyTo` → `recall` + `reply` `🥳Done`、无 `replyTo` 跳过、自定义表情名、`reactions: false` 不调 token/emotion 接口、`waiting` 不贴表情、token 获取与缓存/过期前刷新、表情接口报错不影响主流程、autoAllow `-a` 的 `replyTo` 能映射回原钉钉 `msgId`。

### 发布与许可

- **源码仓库**：<https://github.com/page-xia/alma-dingtalk-channel>（分支 `main`），按上方「从 GitHub 安装」使用。
- **社区市场**：提交到 [`yetone/alma-plugins`](https://github.com/yetone/alma-plugins) 的 PR（`plugins/dingtalk-channel/` + `registry.json` 条目）单独处理，合并后可在 Alma 的 Marketplace 中一键安装。
- **版本**：`manifest.json` 与 `package.json` 的 `version` 保持一致（当前 `1.2.0`），发布时打 `vX.Y.Z` tag。
- **重新启用的 cache-busting**：Alma 重新启用 JS 插件时只给入口加时间戳（`import('main.js?t=<now>')`），插件内部的相对 import 仍会命中 Node ESM 缓存。因此 `main.js` 和 `lib/stream.js` 的相对 import 都带版本查询串（当前 `?v=1.2.0`）。**发版改版本号时，务必同步修改 `main.js` 与 `lib/stream.js` 里的 `?v=`**，插件重新启用依赖这个版本号变化来加载新模块。

许可：MIT。
