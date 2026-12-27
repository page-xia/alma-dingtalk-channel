import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildChatEntry, extractChats } from '../lib/auto-allow.js';
import { channelKeyFor, parseAccounts } from '../lib/accounts.js';
import { startPlugin } from '../main.js';
import { FakeDingTalkServer } from '../test-support/fake-dingtalk.js';
import { FakeAlmaApi } from '../test-support/fake-alma-api.js';
import { createFakeAlma, robotFrame, robotMessage, sleep, waitFor } from '../test-support/fake-alma.js';

const RECRUIT_KEY = channelKeyFor('ding-recruit');
const HR_KEY = channelKeyFor('ding-hr');

function captureLogger() {
    const lines = [];
    const push = (...args) => lines.push(args.join(' '));
    return {
        logger: { info: push, warn: push, error: push, debug() {} },
        text: () => lines.join('\n'),
    };
}

async function setupAuto(t, { accounts, initialSettings = {} }) {
    const dingtalk = await new FakeDingTalkServer().listen();
    const almaApi = await new FakeAlmaApi(initialSettings).listen();
    const alma = createFakeAlma(JSON.stringify(accounts));
    const handle = startPlugin(alma.context, {
        openUrl: dingtalk.openUrl,
        dingtalkApiBase: dingtalk.url,
        almaUrl: almaApi.url,
        reconnectBaseMs: 20,
        reconnectMaxMs: 100,
        random: () => 0,
    });
    t.after(async () => {
        handle.dispose();
        await dingtalk.close();
        await almaApi.close();
    });
    await waitFor(() => dingtalk.wsConnections.length === accounts.length, { label: 'stream connections' });
    return { dingtalk, almaApi, alma, handle };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test('buildChatEntry maps account options for groups and private chats', () => {
    const base = {
        channelKey: RECRUIT_KEY,
        channelName: '数字招聘助理',
        chat: 'ding-recruit/cid-group',
        chatId: 'cid-group',
        name: '招聘群',
        kind: 'group',
        bot: 'zhaopin',
        answer: 'mention',
        tools: true,
        mine: true,
    };
    assert.deepEqual(buildChatEntry(base), {
        channel: 'plugin:dingtalk-channel:ding-recruit',
        channelName: '数字招聘助理',
        chat: 'ding-recruit/cid-group',
        name: '招聘群',
        kind: 'group',
        bot: 'zhaopin',
        answer: 'mention',
        tools: true,
        mine: false, // a group is never "mine"
    });
    assert.equal(buildChatEntry({ ...base, answer: 'always' }).answer, 'always');
    assert.equal(buildChatEntry({ ...base, answer: 'nonsense' }).answer, 'mention');

    const priv = buildChatEntry({
        ...base,
        channelKey: HR_KEY,
        channelName: '数字HR助理',
        chat: 'ding-hr/cid-private',
        chatId: 'cid-private',
        name: '李四',
        kind: 'private',
        bot: 'hr',
        answer: 'mention',
        tools: true,
        mine: true,
    });
    assert.deepEqual(priv, {
        channel: 'plugin:dingtalk-channel:ding-hr',
        channelName: '数字HR助理',
        chat: 'ding-hr/cid-private',
        name: '李四',
        kind: 'private',
        bot: 'hr',
        answer: 'always', // private chats ignore the answer setting
        tools: true,
        mine: true,
    });

    const privDefaults = buildChatEntry({ ...base, kind: 'private', bot: '', tools: false, mine: false });
    assert.equal(privDefaults.bot, '');
    assert.equal(privDefaults.answer, 'always');
    assert.equal(privDefaults.tools, false);
    assert.equal(privDefaults.mine, false);
    assert.equal(buildChatEntry({ ...base, bot: undefined }).bot, '');
});

test('extractChats handles missing and malformed pluginChannels', () => {
    assert.deepEqual(extractChats({}), []);
    assert.deepEqual(extractChats({ pluginChannels: {} }), []);
    assert.deepEqual(extractChats({ pluginChannels: { chats: [] } }), []);
    const rows = [{ channel: 'x', chat: 'y' }];
    assert.equal(extractChats({ pluginChannels: { chats: rows } }), rows);
    assert.throws(() => extractChats({ pluginChannels: { chats: 'nope' } }), /not an array/);
    assert.throws(() => extractChats({ pluginChannels: [] }), /not an object/);
});

test('parseAccounts normalizes autoAllow, bot, answer, tools and mine', () => {
    const { logger, text } = captureLogger();
    const accounts = parseAccounts(JSON.stringify([
        {
            name: '数字招聘助理', clientId: 'ding-recruit', clientSecret: 'secret-a',
            autoAllow: true, bot: ' zhaopin ', answer: 'always', tools: true, mine: true,
        },
        { name: '数字HR助理', clientId: 'ding-hr', clientSecret: 'secret-b' },
        { name: 'BadAnswer', clientId: 'ding-x', clientSecret: 'secret-c', autoAllow: 'yes', answer: 'sometimes', tools: 'true' },
    ]), logger);
    assert.deepEqual(accounts[0], {
        name: '数字招聘助理', clientId: 'ding-recruit', clientSecret: 'secret-a', channelId: 'ding-recruit',
        autoAllow: true, bot: 'zhaopin', answer: 'always', tools: true, mine: true,
        reactions: true, thinkingEmotion: '🤔Thinking', doneEmotion: '🥳Done',
    });
    assert.deepEqual(accounts[1], {
        name: '数字HR助理', clientId: 'ding-hr', clientSecret: 'secret-b', channelId: 'ding-hr',
        autoAllow: false, bot: '', answer: 'mention', tools: false, mine: false,
        reactions: true, thinkingEmotion: '🤔Thinking', doneEmotion: '🥳Done',
    });
    // Non-boolean autoAllow/tools stay false; an unknown answer falls back to mention with a warning.
    assert.equal(accounts[2].autoAllow, false);
    assert.equal(accounts[2].answer, 'mention');
    assert.equal(accounts[2].tools, false);
    assert.match(text(), /answer must be "mention" or "always", using "mention"/);
    assert.equal(text().includes('secret-'), false);
    assert.equal(channelKeyFor('ding-recruit'), 'plugin:dingtalk-channel:ding-recruit');
});

// ---------------------------------------------------------------------------
// Integration tests with a fake Alma settings API
// ---------------------------------------------------------------------------

test('autoAllow adds a new group chat once and re-submits the waiting message as id + "-a"', async (t) => {
    const account = {
        name: '数字招聘助理', clientId: 'ding-recruit', clientSecret: 'secret-recruit',
        autoAllow: true, bot: 'zhaopin', answer: 'mention', tools: false, mine: true,
    };
    const existingRow = { channel: 'plugin:other:ch', chat: 'x/1', kind: 'group' };
    const { dingtalk, almaApi, alma } = await setupAuto(t, {
        accounts: [account],
        initialSettings: { theme: 'dark', pluginChannels: { chats: [existingRow] }, other: { keep: true } },
    });
    const ch = alma.channels[0];
    const chatKey = 'ding-recruit/cid-group';
    ch.receiveHandler = () => (almaApi.isChatAllowed(RECRUIT_KEY, chatKey) ? 'queued' : 'waiting');

    const conn = dingtalk.connectionFor('ding-recruit');
    const msg = robotMessage({
        msgId: 'm-1',
        conversationId: 'cid-group',
        conversationTitle: '招聘群',
        conversationType: '2',
        text: { content: '@数字招聘助理 你好' },
        isInAtList: true,
        sessionWebhook: `${dingtalk.url}/webhook/recruit-group`,
        sessionWebhookExpiredTime: Date.now() + 600_000,
    });
    conn.sendJson(robotFrame(msg, { messageId: 'f-1' }));

    await waitFor(() => ch.receiveCalls.length === 2, { label: 'waiting + re-submitted receive' });
    assert.equal(ch.receiveCalls[0].id, 'm-1');
    assert.equal(ch.receiveCalls[1].id, 'm-1-a');
    assert.deepEqual({ ...ch.receiveCalls[1], id: 'm-1' }, ch.receiveCalls[0]);

    await waitFor(() => almaApi.putRequests.length === 1, { label: 'settings PUT' });
    assert.equal(almaApi.getRequests.length, 1);
    const entry = {
        channel: 'plugin:dingtalk-channel:ding-recruit',
        channelName: '数字招聘助理',
        chat: 'ding-recruit/cid-group',
        name: '招聘群',
        kind: 'group',
        bot: 'zhaopin',
        answer: 'mention',
        tools: false,
        mine: false,
    };
    assert.deepEqual(almaApi.putRequests[0].body, {
        pluginChannels: { chats: [existingRow, entry] },
    });
    assert.deepEqual(almaApi.settings.pluginChannels.chats, [existingRow, entry]);
    assert.equal(almaApi.settings.theme, 'dark', 'other settings are preserved');
    assert.deepEqual(almaApi.settings.other, { keep: true });

    const logs = alma.logText();
    assert.match(logs, /auto-allowed chat cid-group \(group\) -> bot zhaopin/);
    assert.match(logs, /message m-1 re-submitted as m-1-a after auto-allow: queued/);
    assert.match(logs, /message m-1 from 张三 in group chat cid-group: queued/);
    assert.equal(logs.includes('secret-recruit'), false);

    // The ACK still goes out, and a later message from the allowed chat goes straight to queued.
    await waitFor(() => conn.messages.some((m) => m?.headers?.messageId === 'f-1'), { label: 'ack f-1' });
    conn.sendJson(robotFrame({
        ...msg,
        msgId: 'm-2',
        text: { content: '@数字招聘助理 第二条' },
    }, { messageId: 'f-2' }));
    await waitFor(() => alma.logText().includes('message m-2 from 张三 in group chat cid-group: queued'), { label: 'second message queued' });
    assert.equal(ch.receiveCalls.length, 3);
    assert.equal(ch.receiveCalls[2].id, 'm-2');
    assert.equal(almaApi.putRequests.length, 1, 'existing allowed chat is not written again');
    assert.equal(almaApi.getRequests.length, 1);
    assert.equal(almaApi.settings.pluginChannels.chats.length, 2);
});

test('autoAllow maps private chat fields: bot, answer always, tools and mine from the account', async (t) => {
    const account = {
        name: '数字HR助理', clientId: 'ding-hr', clientSecret: 'secret-hr',
        autoAllow: true, bot: 'hr', answer: 'mention', tools: true, mine: true,
    };
    const { dingtalk, almaApi, alma } = await setupAuto(t, { accounts: [account] });
    const ch = alma.channels[0];
    const chatKey = 'ding-hr/cid-private';
    ch.receiveHandler = () => (almaApi.isChatAllowed(HR_KEY, chatKey) ? 'queued' : 'waiting');

    const conn = dingtalk.connectionFor('ding-hr');
    conn.sendJson(robotFrame(robotMessage({
        msgId: 'p-1',
        conversationId: 'cid-private',
        conversationTitle: undefined,
        conversationType: '1',
        text: { content: '帮我查一下年假' },
        senderStaffId: undefined,
        senderId: 'sid-2',
        senderNick: '李四',
        isInAtList: false,
        sessionWebhook: `${dingtalk.url}/webhook/hr-private`,
        sessionWebhookExpiredTime: Date.now() + 600_000,
    }), { messageId: 'f-p1' }));

    await waitFor(() => ch.receiveCalls.length === 2, { label: 'private waiting + retry' });
    assert.deepEqual(ch.receiveCalls.map((m) => m.id), ['p-1', 'p-1-a']);
    await waitFor(() => almaApi.putRequests.length === 1, { label: 'settings PUT' });
    assert.deepEqual(almaApi.putRequests[0].body, {
        pluginChannels: {
            chats: [{
                channel: 'plugin:dingtalk-channel:ding-hr',
                channelName: '数字HR助理',
                chat: 'ding-hr/cid-private',
                name: '李四',
                kind: 'private',
                bot: 'hr',
                answer: 'always',
                tools: true,
                mine: true,
            }],
        },
    });
    assert.match(alma.logText(), /auto-allowed chat cid-private \(private\) -> bot hr/);

    // Private chats without a bot/title fall back to the default bot and the sender's name.
    const second = await setupAuto(t, {
        accounts: [{ name: '默认账号', clientId: 'ding-default', clientSecret: 'secret-d', autoAllow: true }],
    });
    const ch2 = second.alma.channels[0];
    const key2 = 'ding-default/cid-p2';
    ch2.receiveHandler = () => (second.almaApi.isChatAllowed(channelKeyFor('ding-default'), key2) ? 'queued' : 'waiting');
    second.dingtalk.connectionFor('ding-default').sendJson(robotFrame(robotMessage({
        msgId: 'p-2',
        conversationId: 'cid-p2',
        conversationTitle: undefined,
        conversationType: '1',
        text: { content: '你好' },
        senderStaffId: undefined,
        senderId: 'sid-3',
        senderNick: '王五',
        isInAtList: false,
        sessionWebhook: `${second.dingtalk.url}/webhook/d-private`,
        sessionWebhookExpiredTime: Date.now() + 600_000,
    }), { messageId: 'f-p2' }));
    await waitFor(() => second.almaApi.putRequests.length === 1, { label: 'default bot PUT' });
    assert.deepEqual(second.almaApi.putRequests[0].body.pluginChannels.chats[0], {
        channel: 'plugin:dingtalk-channel:ding-default',
        channelName: '默认账号',
        chat: 'ding-default/cid-p2',
        name: '王五',
        kind: 'private',
        bot: '',
        answer: 'always',
        tools: false,
        mine: false,
    });
    assert.match(second.alma.logText(), /auto-allowed chat cid-p2 \(private\) -> bot default/);
});

test('autoAllow false (default) keeps manual approval and never calls the settings API', async (t) => {
    const account = { name: '数字招聘助理', clientId: 'ding-recruit', clientSecret: 'secret-recruit' };
    const { dingtalk, almaApi, alma } = await setupAuto(t, {
        accounts: [account],
        initialSettings: { pluginChannels: { chats: [] } },
    });
    const ch = alma.channels[0];
    ch.receiveResult = 'waiting';
    const conn = dingtalk.connectionFor('ding-recruit');
    conn.sendJson(robotFrame(robotMessage({ msgId: 'm-wait', conversationId: 'cid-group' }), { messageId: 'f-wait' }));
    await waitFor(() => alma.logText().includes('allow this chat in Settings → Channels → Plugins'), { label: 'waiting hint' });
    await sleep(80);
    assert.equal(ch.receiveCalls.length, 1);
    assert.equal(almaApi.requests.length, 0, 'no GET or PUT without autoAllow');
    assert.deepEqual(almaApi.settings.pluginChannels.chats, []);
    assert.equal(alma.logText().includes('auto-allowed'), false);
});

test('autoAllow does not write the entry again when the chat is already in settings', async (t) => {
    const existing = {
        channel: 'plugin:dingtalk-channel:ding-recruit',
        channelName: '数字招聘助理',
        chat: 'ding-recruit/cid-group',
        name: '招聘群',
        kind: 'group',
        bot: 'zhaopin',
        answer: 'mention',
        tools: false,
        mine: false,
    };
    const { dingtalk, almaApi, alma } = await setupAuto(t, {
        accounts: [{
            name: '数字招聘助理', clientId: 'ding-recruit', clientSecret: 'secret-recruit',
            autoAllow: true, bot: 'zhaopin',
        }],
        initialSettings: { pluginChannels: { chats: [existing] } },
    });
    const ch = alma.channels[0];
    // A stale "waiting" result (e.g. the settings write just landed elsewhere): the
    // in-flight check re-reads settings and must not append a duplicate row.
    ch.receiveHandler = (message) => (message.id.endsWith('-a') ? 'queued' : 'waiting');
    dingtalk.connectionFor('ding-recruit').sendJson(robotFrame(
        robotMessage({ msgId: 'm-dup', conversationId: 'cid-group', conversationTitle: '招聘群' }),
        { messageId: 'f-dup' },
    ));
    await waitFor(() => ch.receiveCalls.length === 2, { label: 're-submit after existing entry' });
    assert.deepEqual(ch.receiveCalls.map((m) => m.id), ['m-dup', 'm-dup-a']);
    assert.equal(almaApi.putRequests.length, 0, 'already allowed chat must not be written');
    assert.equal(almaApi.getRequests.length, 1);
    assert.deepEqual(almaApi.settings.pluginChannels.chats, [existing]);
    assert.match(alma.logText(), /chat cid-group \(group\) is already allowed/);
    assert.match(alma.logText(), /message m-dup re-submitted as m-dup-a after auto-allow: queued/);
});

test('concurrent messages from the same new chat add the entry only once', async (t) => {
    const { dingtalk, almaApi, alma } = await setupAuto(t, {
        accounts: [{
            name: '数字招聘助理', clientId: 'ding-recruit', clientSecret: 'secret-recruit',
            autoAllow: true, bot: 'zhaopin',
        }],
    });
    const ch = alma.channels[0];
    const chatKey = 'ding-recruit/cid-group';
    ch.receiveHandler = () => (almaApi.isChatAllowed(RECRUIT_KEY, chatKey) ? 'queued' : 'waiting');
    // Slow the FIRST write down so both messages have to share the in-flight promise.
    almaApi.putHandler = async () => {
        await sleep(50);
        return undefined;
    };
    const conn = dingtalk.connectionFor('ding-recruit');
    conn.sendJson(robotFrame(robotMessage({ msgId: 'm-c1', conversationId: 'cid-group', conversationTitle: '招聘群' }), { messageId: 'f-c1' }));
    conn.sendJson(robotFrame(robotMessage({ msgId: 'm-c2', conversationId: 'cid-group', conversationTitle: '招聘群' }), { messageId: 'f-c2' }));

    await waitFor(() => ch.receiveCalls.length === 4, { label: 'both messages re-submitted' });
    const ids = ch.receiveCalls.map((m) => m.id).sort();
    assert.deepEqual(ids, ['m-c1', 'm-c1-a', 'm-c2', 'm-c2-a']);
    const logs = alma.logText();
    assert.match(logs, /message m-c1 re-submitted as m-c1-a after auto-allow: queued/);
    assert.match(logs, /message m-c2 re-submitted as m-c2-a after auto-allow: queued/);
    await sleep(80); // let any stray second write happen
    assert.equal(almaApi.getRequests.length, 1, 'one GET for both concurrent messages');
    assert.equal(almaApi.putRequests.length, 1, 'one PUT for both concurrent messages');
    assert.equal(almaApi.settings.pluginChannels.chats.length, 1);
});

test('a failed settings write is logged, does not crash, and later messages can still be allowed', async (t) => {
    const { dingtalk, almaApi, alma } = await setupAuto(t, {
        accounts: [{
            name: '数字HR助理', clientId: 'ding-hr', clientSecret: 'secret-hr',
            autoAllow: true, bot: 'hr',
        }],
    });
    const ch = alma.channels[0];
    const chatKey = 'ding-hr/cid-group';
    ch.receiveHandler = () => (almaApi.isChatAllowed(HR_KEY, chatKey) ? 'queued' : 'waiting');
    almaApi.putHandler = ({ count }) => (count === 1 ? { status: 500, body: { error: 'boom' } } : undefined);
    const conn = dingtalk.connectionFor('ding-hr');

    conn.sendJson(robotFrame(robotMessage({ msgId: 'm-f1', conversationId: 'cid-group' }), { messageId: 'f-f1' }));
    await waitFor(() => alma.logText().includes('auto-allow failed for chat cid-group (group)'), { label: 'failure log' });
    assert.match(alma.logText(), /PUT \/api\/settings answered HTTP 500/);
    assert.equal(ch.receiveCalls.length, 1, 'no re-submit when the settings write failed');
    assert.deepEqual(almaApi.settings.pluginChannels?.chats ?? [], []);
    assert.match(alma.logText(), /allow this chat in Settings → Channels → Plugins/);
    assert.equal(alma.logText().includes('secret-hr'), false);

    // The plugin is still running; the next message retries and succeeds.
    conn.sendJson(robotFrame(robotMessage({ msgId: 'm-f2', conversationId: 'cid-group' }), { messageId: 'f-f2' }));
    await waitFor(() => alma.logText().includes('message m-f2 re-submitted as m-f2-a after auto-allow: queued'), { label: 'retry succeeds' });
    assert.equal(ch.receiveCalls.length, 3);
    assert.equal(almaApi.putRequests.length, 2);
    assert.equal(almaApi.settings.pluginChannels.chats.length, 1);
    assert.match(alma.logText(), /auto-allowed chat cid-group \(group\) -> bot hr/);
});
