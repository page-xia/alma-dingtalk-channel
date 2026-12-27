/**
 * Auto-allow: add a chat that Alma answered with "waiting" to
 * settings.pluginChannels.chats through Alma's local API, so the message can
 * be handed over again without the user clicking Allow in Settings.
 *
 * Alma's pluginchannels package (server-go/internal/pluginchannels/chats.go)
 * reads allowed chats from settings.pluginChannels.chats = [{channel,
 * channelName, chat, name, kind, bot, answer, tools, mine}]:
 *   - channel is "plugin:<pluginId>:<channelId>",
 *   - chat is the chat key Alma checked the message against: "<account>/<chatId>"
 *     (account being the ChannelMessage.account we send, i.e. our channelId).
 * PUT /api/settings deep-merges the body into the stored settings, so sending
 * only {pluginChannels:{chats:[...full list...]}} keeps every other setting.
 */

export function defaultAlmaBaseUrl() {
    const port = process.env.ALMA_PORT || '23001';
    return `http://127.0.0.1:${port}`;
}

/** One pluginChannels.chats row for an auto-allowed chat. */
export function buildChatEntry(input) {
    const isGroup = input.kind === 'group';
    const answer = isGroup && input.answer === 'always' ? 'always' : isGroup ? 'mention' : 'always';
    return {
        channel: input.channelKey,
        channelName: input.channelName,
        chat: input.chat,
        name: input.name,
        kind: isGroup ? 'group' : 'private',
        bot: input.bot || '',
        answer,
        tools: input.tools === true,
        mine: isGroup ? false : input.mine === true,
    };
}

/** The existing allowed-chat rows in a settings object. */
export function extractChats(settings) {
    const section = settings?.pluginChannels;
    if (section == null) return [];
    if (typeof section !== 'object' || Array.isArray(section)) {
        throw new Error('settings.pluginChannels is not an object');
    }
    const chats = section.chats;
    if (chats == null) return [];
    if (!Array.isArray(chats)) {
        throw new Error('settings.pluginChannels.chats is not an array');
    }
    return chats;
}

export class AutoAllow {
    constructor({ baseUrl, logger, fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
        this.baseUrl = String(baseUrl || defaultAlmaBaseUrl()).replace(/\/+$/, '');
        this.logger = logger;
        this.fetchImpl = fetchImpl;
        this.timeoutMs = timeoutMs;
        // chatKey -> promise, so concurrent messages of one chat share one write.
        this.inFlight = new Map();
        // All writes are serialized so two chats' GET -> PUT pairs cannot
        // overwrite each other's addition.
        this.queue = Promise.resolve();
    }

    /**
     * Make sure the chat is in Alma's allow list. Resolves to true when the
     * chat is allowed (already listed or just written), false on failure.
     * Never rejects.
     */
    ensureAllowed(input) {
        const chatKey = `${input.channelKey}\u0000${input.chat}`;
        const running = this.inFlight.get(chatKey);
        if (running) return running;
        const task = this.serialize(() => this.ensureNow(input))
            .catch((error) => {
                this.logger.error(`auto-allow failed for chat ${input.chatId} (${input.kind}): ${error?.message || error}`);
                return false;
            })
            .finally(() => {
                if (this.inFlight.get(chatKey) === task) this.inFlight.delete(chatKey);
            });
        this.inFlight.set(chatKey, task);
        return task;
    }

    serialize(fn) {
        const run = this.queue.then(fn, fn);
        this.queue = run.then(() => undefined, () => undefined);
        return run;
    }

    async ensureNow(input) {
        const settings = await this.getSettings();
        const chats = extractChats(settings);
        const exists = chats.some((row) => (
            row && typeof row === 'object' && !Array.isArray(row)
            && row.channel === input.channelKey && row.chat === input.chat
        ));
        if (exists) {
            this.logger.info(`chat ${input.chatId} (${input.kind}) is already allowed`);
            return true;
        }
        const entry = buildChatEntry(input);
        await this.putChats([...chats, entry]);
        this.logger.info(`auto-allowed chat ${input.chatId} (${input.kind}) -> bot ${entry.bot || 'default'}`);
        return true;
    }

    async getSettings() {
        const url = `${this.baseUrl}/api/settings`;
        let response;
        try {
            response = await this.fetchImpl(url, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            throw new Error(`GET /api/settings failed: ${error?.message || error}`);
        }
        if (!response.ok) {
            throw new Error(`GET /api/settings answered HTTP ${response.status}`);
        }
        let data;
        try {
            data = await response.json();
        } catch {
            throw new Error('GET /api/settings returned invalid JSON');
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error('GET /api/settings did not return an object');
        }
        return data;
    }

    async putChats(chats) {
        const url = `${this.baseUrl}/api/settings`;
        let response;
        try {
            response = await this.fetchImpl(url, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ pluginChannels: { chats } }),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            throw new Error(`PUT /api/settings failed: ${error?.message || error}`);
        }
        let text = '';
        try {
            text = await response.text();
        } catch {
            // Status is checked below.
        }
        if (!response.ok) {
            const detail = text.replace(/\s+/g, ' ').trim().slice(0, 200);
            throw new Error(`PUT /api/settings answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }
    }
}
