// Alma re-enables a JS plugin with import('main.js?t=<now>'), which bypasses
// Node's ESM cache only for this entry file. Relative imports need their own
// cache-buster: bump ?v= together with the version in manifest.json/package.json.
import { channelKeyFor, parseAccounts } from './lib/accounts.js?v=1.2.0';
import { AutoAllow } from './lib/auto-allow.js?v=1.2.0';
import { mapRobotMessage } from './lib/message.js?v=1.2.0';
import { DingTalkReactionApi, ReactionManager } from './lib/reactions.js?v=1.2.0';
import { DingTalkStreamClient } from './lib/stream.js?v=1.2.0';
import { MAX_TEXT_LENGTH, SessionWebhookStore } from './lib/webhook.js?v=1.2.0';

/**
 * Alma plugin entry point. One Alma channel is registered per enabled
 * DingTalk app so the user can allow different chats and bind different bots
 * to each app in Settings → Channels → Plugins.
 */
export async function activate(context) {
    return startPlugin(context);
}

function chatTitle(message) {
    if (message.chatName) return message.chatName;
    if (message.kind === 'private' && message.sender?.name) return message.sender.name;
    return String(message.chatId);
}

/**
 * `options` is only for tests (fake gateway URL, fake Alma API URL, fast
 * reconnect timers); Alma calls activate() without it.
 */
export function startPlugin({ channels, settings, logger }, options = {}) {
    let current = null;
    let disposed = false;

    function stopCurrent() {
        if (!current) return;
        const old = current;
        current = null;
        for (const client of old.clients) {
            try {
                client.stop();
            } catch (error) {
                logger.warn(`could not stop a DingTalk connection: ${error?.message || error}`);
            }
        }
        for (const channel of old.channels) {
            try {
                channel.dispose();
            } catch (error) {
                logger.warn(`could not dispose a channel: ${error?.message || error}`);
            }
        }
        old.webhooks.clear();
        old.reactions.clear();
    }

    function start() {
        if (disposed) return;
        stopCurrent();
        const accounts = parseAccounts(settings.get('accounts', '[]'), logger);
        const state = {
            clients: [],
            channels: [],
            webhooks: new SessionWebhookStore({ logger, fetchImpl: options.fetchImpl, now: options.now }),
            autoAllow: new AutoAllow({ baseUrl: options.almaUrl, logger, fetchImpl: options.fetchImpl }),
            reactions: new ReactionManager({ logger }),
        };
        current = state;
        if (accounts.length === 0) {
            logger.info('no enabled DingTalk accounts configured (Settings → Plugins → DingTalk Channels → Configuration)');
            return;
        }

        for (const account of accounts) {
            const channelKey = channelKeyFor(account.channelId);
            if (account.reactions) {
                state.reactions.addChannel(account.channelId, {
                    api: new DingTalkReactionApi({
                        name: account.name,
                        clientId: account.clientId,
                        clientSecret: account.clientSecret,
                        apiBase: options.dingtalkApiBase,
                        fetchImpl: options.fetchImpl,
                    }),
                    name: account.name,
                    thinking: account.thinkingEmotion,
                    done: account.doneEmotion,
                });
            }
            let channel;
            try {
                channel = channels.register({
                    id: account.channelId,
                    name: account.name,
                    maxLength: MAX_TEXT_LENGTH,
                    async send(message) {
                        logger.info(`[${account.name}] sending reply to ${message.kind} chat ${message.chatId} (${message.text.length} chars)`);
                        await state.webhooks.send(account.channelId, String(message.chatId), message.text);
                        // Alma puts replyTo only on the first part of a reply;
                        // later parts leave the reaction as it is.
                        if (message.replyTo) {
                            state.reactions.markDone({ channelId: account.channelId, replyTo: message.replyTo });
                        }
                    },
                });
            } catch (error) {
                logger.error(`[${account.name}] could not register channel "${account.channelId}": ${error?.message || error}`);
                continue;
            }
            state.channels.push(channel);

            const client = new DingTalkStreamClient({
                name: account.name,
                clientId: account.clientId,
                clientSecret: account.clientSecret,
                logger,
                openUrl: options.openUrl,
                fetchImpl: options.fetchImpl,
                WebSocketImpl: options.WebSocketImpl,
                reconnectBaseMs: options.reconnectBaseMs,
                reconnectMaxMs: options.reconnectMaxMs,
                random: options.random,
                onRobotMessage: async (raw, frame) => {
                    if (raw && typeof raw === 'object' && raw.conversationId && typeof raw.sessionWebhook === 'string') {
                        state.webhooks.put(account.channelId, String(raw.conversationId), raw.sessionWebhook, raw.sessionWebhookExpiredTime);
                    }
                    const mapped = mapRobotMessage(raw, account.channelId);
                    if (mapped.skipped) {
                        logger.warn(`[${account.name}] skipped robot message ${raw?.msgId ?? frame?.headers?.messageId ?? '?'}: ${mapped.skipped}`);
                        return;
                    }
                    const message = mapped.message;
                    try {
                        let acceptedId = message.id;
                        let result = await channel.receive(message);
                        if (result === 'waiting' && account.autoAllow) {
                            const allowed = await state.autoAllow.ensureAllowed({
                                channelKey,
                                channelName: account.name,
                                // Alma keys a waiting chat as "<account>/<chatId>",
                                // where account is the ChannelMessage.account we sent.
                                chat: `${account.channelId}/${message.chatId}`,
                                chatId: message.chatId,
                                kind: message.kind,
                                name: chatTitle(message),
                                bot: account.bot,
                                answer: account.answer,
                                tools: account.tools,
                                mine: account.mine,
                            });
                            if (allowed) {
                                // Alma recorded the first id as seen without answering it,
                                // so hand the same message over under a fresh id.
                                const retry = { ...message, id: `${message.id}-a` };
                                result = await channel.receive(retry);
                                acceptedId = retry.id;
                                logger.info(`[${account.name}] message ${message.id} re-submitted as ${retry.id} after auto-allow: ${result}`);
                            }
                        }
                        const sender = message.sender.name || message.sender.id;
                        logger.info(`[${account.name}] message ${message.id} from ${sender} in ${message.kind} chat ${message.chatId}: ${result}`);
                        if (result === 'queued') {
                            // Only messages Alma will answer get the thinking reaction.
                            // The accepted id may be "<id>-a" after auto-allow; both
                            // resolve to the same DingTalk message for replyTo.
                            state.reactions.thinking({
                                channelId: account.channelId,
                                msgId: message.id,
                                conversationId: message.chatId,
                                ids: [message.id, acceptedId],
                            });
                        }
                        if (result === 'waiting') {
                            logger.info(`[${account.name}] allow this chat in Settings → Channels → Plugins, then send the message again`);
                        }
                    } catch (error) {
                        logger.warn(`[${account.name}] receive() failed for message ${message.id}: ${error?.message || error}`);
                    }
                },
            });
            state.clients.push(client);
            client.start();
        }
        logger.info(`started ${accounts.length} DingTalk account(s): ${accounts.map(a => a.name).join(', ')}`);
    }

    const watch = settings.onDidChange?.(() => {
        if (disposed) return;
        logger.info('settings changed; restarting DingTalk connections');
        start();
    });
    start();

    return {
        dispose() {
            if (disposed) return;
            disposed = true;
            try {
                watch?.dispose?.();
            } catch {
                // Nothing left to unwatch.
            }
            stopCurrent();
            logger.info('DingTalk channels disposed');
        },
    };
}
