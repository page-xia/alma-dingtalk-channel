// Emoji reactions on the user's message: 🤔Thinking when Alma starts working
// on a message, 🥳Done once the answer is sent.
//
// Calls follow Alma's DingTalk integration (yetone/alma PR #459,
// server-go/internal/dingtalk/emotion.go and api.go):
//   POST /v1.0/oauth2/accessToken {appKey, appSecret} -> {accessToken, expireIn}
//   POST /v1.0/robot/emotion/reply | /recall
//     header x-acs-dingtalk-access-token: <access token>
//     body {robotCode, openMsgId, openConversationId, emotionType: 2,
//           emotionName, textEmotion: {emotionId, emotionName, text, backgroundId}}
// Recall reuses the message's openMsgId/openConversationId/emotionName; the
// reply response is kept on the pending reaction state, but no separate
// reaction credential is sent back by the API in Alma's implementation.
// Every call is fire-and-forget: a failure is logged and never breaks
// message delivery.

export const DEFAULT_THINKING_EMOTION = '🤔Thinking';
export const DEFAULT_DONE_EMOTION = '🥳Done';

export const EMOTION_TYPE = 2;
export const TEXT_EMOTION_ID = '2659900';
export const TEXT_EMOTION_BACKGROUND = 'im_bg_1';

const DEFAULT_API_BASE = 'https://api.dingtalk.com';
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

export class DingTalkReactionApi {
    constructor({
        name,
        clientId,
        clientSecret,
        apiBase = DEFAULT_API_BASE,
        fetchImpl = globalThis.fetch,
        now = Date.now,
        timeoutMs = 30_000,
    }) {
        this.name = name;
        this.clientId = clientId;
        this.clientSecret = clientSecret;
        this.apiBase = String(apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
        this.fetchImpl = fetchImpl;
        this.now = now;
        this.timeoutMs = timeoutMs;
        this.token = '';
        this.expiresAt = 0;
        this.tokenInFlight = null;
    }

    /** The robot access token, cached until shortly before it expires. */
    async getToken() {
        if (this.token && this.now() < this.expiresAt) return this.token;
        if (!this.tokenInFlight) {
            this.tokenInFlight = this.fetchToken().finally(() => {
                this.tokenInFlight = null;
            });
        }
        return this.tokenInFlight;
    }

    async fetchToken() {
        let response;
        try {
            response = await this.fetchImpl(`${this.apiBase}/v1.0/oauth2/accessToken`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ appKey: this.clientId, appSecret: this.clientSecret }),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            throw new Error(`accessToken request failed: ${error?.message || error}`);
        }
        const text = await response.text().catch(() => '');
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            // Report the status below.
        }
        if (!response.ok) {
            const detail = text.replace(/\s+/g, ' ').trim().slice(0, 200);
            throw new Error(`accessToken answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }
        const accessToken = data && typeof data.accessToken === 'string' ? data.accessToken : '';
        if (!accessToken) throw new Error('accessToken response has no accessToken');
        const expireIn = Number(data.expireIn);
        const lifeMs = Number.isFinite(expireIn) && expireIn > 0 ? expireIn * 1000 : 2 * 60 * 60 * 1000;
        this.token = accessToken;
        this.expiresAt = this.now() + lifeMs - Math.min(TOKEN_MARGIN_MS, lifeMs / 2);
        return accessToken;
    }

    /** Put a text emotion on a message; resolves with the API's JSON answer. */
    reply(msgId, conversationId, emotionName) {
        return this.emotion('reply', msgId, conversationId, emotionName);
    }

    /** Take a text emotion off a message again. */
    recall(msgId, conversationId, emotionName) {
        return this.emotion('recall', msgId, conversationId, emotionName);
    }

    async emotion(action, msgId, conversationId, name) {
        const token = await this.getToken();
        const body = {
            robotCode: this.clientId,
            openMsgId: msgId,
            openConversationId: conversationId,
            emotionType: EMOTION_TYPE,
            emotionName: name,
            textEmotion: {
                emotionId: TEXT_EMOTION_ID,
                emotionName: name,
                text: name,
                backgroundId: TEXT_EMOTION_BACKGROUND,
            },
        };
        let response;
        try {
            response = await this.fetchImpl(`${this.apiBase}/v1.0/robot/emotion/${action}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    'x-acs-dingtalk-access-token': token,
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            throw new Error(`emotion ${action} request failed: ${error?.message || error}`);
        }
        const text = await response.text().catch(() => '');
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            // Report the status below.
        }
        if (!response.ok) {
            const detail = text.replace(/\s+/g, ' ').trim().slice(0, 200);
            throw new Error(`emotion ${action} answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }
        if (data && typeof data === 'object' && (data.result === false || data.success === false)) {
            throw new Error(`emotion ${action} was refused: ${text.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
        }
        return data;
    }
}

/**
 * Tracks which DingTalk message each Alma message id belongs to, applies the
 * thinking reaction when a message is queued, and swaps it for the done
 * reaction when the first reply part (the one carrying replyTo) is sent.
 */
export class ReactionManager {
    constructor({ logger, maxPending = 500 }) {
        this.logger = logger ?? console;
        this.maxPending = maxPending;
        this.channels = new Map(); // channelId -> { api, name, thinking, done }
        this.pending = new Map(); // `${channelId}\0${almaMessageId}` -> entry
    }

    addChannel(channelId, { api, name, thinking, done }) {
        this.channels.set(channelId, { api, name: name || channelId, thinking, done });
    }

    /**
     * Start the thinking reaction on DingTalk message `msgId` and remember it
     * under the Alma message ids (`ids`: the accepted id plus any alias such
     * as the "-a" re-submitted id) so send({replyTo}) can find it later.
     * Fire-and-forget; never throws.
     */
    thinking({ channelId, msgId, conversationId, ids = [] }) {
        const cfg = this.channels.get(channelId);
        if (!cfg || !msgId || !conversationId) return false;
        const entry = {
            channelId,
            msgId: String(msgId),
            conversationId: String(conversationId),
            finished: false,
            thinkResult: null,
            thinkingPromise: null,
        };
        const keys = new Set([String(msgId), ...ids.filter(Boolean).map(String)]);
        for (const id of keys) {
            this.pending.set(this.key(channelId, id), entry);
        }
        this.trim();
        entry.thinkingPromise = (async () => {
            try {
                entry.thinkResult = await cfg.api.reply(entry.msgId, entry.conversationId, cfg.thinking);
            } catch (error) {
                this.logger.warn(`[${cfg.name}] thinking reaction failed for message ${entry.msgId}: ${error?.message || error}`);
            }
        })();
        return true;
    }

    /**
     * Swap the thinking reaction for the done reaction of the message Alma is
     * replying to. Returns true when a reaction was started; runs in the
     * background and never throws. `replyTo` absent (later split parts) is a
     * no-op.
     */
    markDone({ channelId, replyTo }) {
        if (!replyTo) return false;
        const entry = this.pending.get(this.key(channelId, String(replyTo)));
        if (!entry || entry.finished) return false;
        const cfg = this.channels.get(channelId);
        if (!cfg) return false;
        entry.finished = true;
        for (const [key, value] of [...this.pending]) {
            if (value === entry) this.pending.delete(key);
        }
        void (async () => {
            // Make sure the thinking reaction landed before recalling it.
            try {
                await entry.thinkingPromise;
            } catch {
                // thinkingPromise already logs its own failure.
            }
            try {
                await cfg.api.recall(entry.msgId, entry.conversationId, cfg.thinking);
            } catch (error) {
                this.logger.warn(`[${cfg.name}] recall reaction failed for message ${entry.msgId}: ${error?.message || error}`);
            }
            try {
                await cfg.api.reply(entry.msgId, entry.conversationId, cfg.done);
            } catch (error) {
                this.logger.warn(`[${cfg.name}] done reaction failed for message ${entry.msgId}: ${error?.message || error}`);
            }
        })();
        return true;
    }

    clear() {
        this.pending.clear();
        this.channels.clear();
    }

    key(channelId, id) {
        return `${channelId}\u0000${id}`;
    }

    trim() {
        while (this.pending.size > this.maxPending) {
            const oldest = this.pending.keys().next().value;
            this.pending.delete(oldest);
        }
    }
}
