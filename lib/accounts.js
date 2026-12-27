import { createHash } from 'node:crypto';

export const PLUGIN_ID = 'dingtalk-channel';

// Alma requires channel ids to be 1-64 letters, digits, "-" or "_"
// (electron/plugins/channels.ts).
const CHANNEL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Stable channel id for a DingTalk app. Using the clientId keeps the id (and
 * therefore Alma's allowed-chat settings) unchanged across restarts and
 * regardless of the account's display name or position in the list.
 */
export function channelIdFor(clientId) {
    if (CHANNEL_ID_RE.test(clientId)) return clientId;
    return `acct-${createHash('sha256').update(clientId).digest('hex').slice(0, 16)}`;
}

/** The key Alma uses for this plugin's channel: plugin:<pluginId>:<channelId>. */
export function channelKeyFor(channelId) {
    return `plugin:${PLUGIN_ID}:${channelId}`;
}

/**
 * Parse the `accounts` setting.
 *
 * Alma's configuration dialog only renders boolean, string and number
 * properties (array/object are skipped), so `accounts` is a string holding a
 * JSON array:
 *
 *   [{"name":"数字招聘助理","clientId":"ding...","clientSecret":"...",
 *     "autoAllow":true,"bot":"zhaopin","answer":"mention","tools":false,"mine":false,
 *     "reactions":true,"thinkingEmotion":"🤔Thinking","doneEmotion":"🥳Done"}]
 *
 * Each entry may also carry `"enabled": false` to keep it around without
 * connecting. Never log the secret.
 */
export function parseAccounts(raw, logger = console) {
    if (raw == null || raw === '') return [];
    let list;
    if (Array.isArray(raw)) {
        list = raw;
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return [];
        try {
            list = JSON.parse(trimmed);
        } catch (error) {
            logger.error(`accounts is not valid JSON: ${error.message}`);
            return [];
        }
        if (!Array.isArray(list)) {
            logger.error('accounts must be a JSON array of objects, e.g. [{"name":"...","clientId":"...","clientSecret":"..."}]');
            return [];
        }
    } else {
        logger.error('accounts must be a JSON array string');
        return [];
    }
    return collect(list, logger);
}

function collect(list, logger) {
    const out = [];
    const seen = new Set();
    list.forEach((item, index) => {
        const where = `accounts[${index}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            logger.error(`${where}: expected an object`);
            return;
        }
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : `DingTalk ${index + 1}`;
        if (item.enabled === false) {
            logger.info(`${where} (${name}): disabled, skipped`);
            return;
        }
        const clientId = typeof item.clientId === 'string' ? item.clientId.trim() : '';
        const clientSecret = typeof item.clientSecret === 'string' ? item.clientSecret.trim() : '';
        if (!clientId) {
            logger.error(`${where} (${name}): missing clientId`);
            return;
        }
        if (!clientSecret) {
            logger.error(`${where} (${name}): missing clientSecret`);
            return;
        }
        const channelId = channelIdFor(clientId);
        if (seen.has(channelId)) {
            logger.warn(`${where} (${name}): duplicate clientId, skipped`);
            return;
        }
        seen.add(channelId);

        const rawAnswer = typeof item.answer === 'string' ? item.answer.trim() : '';
        let answer = 'mention';
        if (rawAnswer === 'always') {
            answer = 'always';
        } else if (rawAnswer && rawAnswer !== 'mention') {
            logger.warn(`${where} (${name}): answer must be "mention" or "always", using "mention"`);
        }

        out.push({
            name,
            clientId,
            clientSecret,
            channelId,
            autoAllow: item.autoAllow === true,
            bot: typeof item.bot === 'string' ? item.bot.trim() : '',
            answer,
            tools: item.tools === true,
            mine: item.mine === true,
            // Reactions are on unless explicitly switched off.
            reactions: item.reactions !== false,
            thinkingEmotion: typeof item.thinkingEmotion === 'string' && item.thinkingEmotion.trim()
                ? item.thinkingEmotion.trim()
                : '🤔Thinking',
            doneEmotion: typeof item.doneEmotion === 'string' && item.doneEmotion.trim()
                ? item.doneEmotion.trim()
                : '🥳Done',
        });
    });
    return out;
}
