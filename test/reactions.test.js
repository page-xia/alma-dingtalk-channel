import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_DONE_EMOTION,
    DEFAULT_THINKING_EMOTION,
    DingTalkReactionApi,
} from '../lib/reactions.js';
import { channelKeyFor, parseAccounts } from '../lib/accounts.js';
import { startPlugin } from '../main.js';
import { FakeDingTalkServer } from '../test-support/fake-dingtalk.js';
import { FakeAlmaApi } from '../test-support/fake-alma-api.js';
import { createFakeAlma, robotFrame, robotMessage, sleep, waitFor } from '../test-support/fake-alma.js';

function captureLogger() {
    const lines = [];
    const push = (...args) => lines.push(args.join(' '));
    return {
        logger: { info: push, warn: push, error: push, debug() {} },
        text: () => lines.join('\n'),
    };
}

const PR_BODY = (msgId, conversationId, name) => ({
    robotCode: 'ding-hr',
    openMsgId: msgId,
    openConversationId: conversationId,
    emotionType: 2,
    emotionName: name,
    textEmotion: {
        emotionId: '2659900',
        emotionName: name,
        text: name,
        backgroundId: 'im_bg_1',
    },
});

async function setupReactions(t, { accounts, initialSettings = {}, withAlmaApi = false }) {
    const dingtalk = await new FakeDingTalkServer().listen();
    const almaApi = withAlmaApi ? await new FakeAlmaApi(initialSettings).listen() : null;
    const alma = createFakeAlma(JSON.stringify(accounts));
    const handle = startPlugin(alma.context, {
        openUrl: dingtalk.openUrl,
        dingtalkApiBase: dingtalk.url,
        almaUrl: almaApi?.url,
        reconnectBaseMs: 20,
        reconnectMaxMs: 100,
        random: () => 0,
    });
    t.after(async () => {
        handle.dispose();
        await dingtalk.close();
        await almaApi?.close();
    });
    await waitFor(() => dingtalk.wsConnections.length === accounts.length, { label: 'connections' });
    return { dingtalk, alma, almaApi, handle };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test('parseAccounts reads reactions, thinkingEmotion and doneEmotion with defaults', () => {
    const { logger } = captureLogger();
    const accounts = parseAccounts(JSON.stringify([
        { name: '默认', clientId: 'ding-default', clientSecret: 's-1' },
        { name: '自定义', clientId: 'ding-custom', clientSecret: 's-2', reactions: false, thinkingEmotion: ' 🤔 ', doneEmotion: '🥳' },
        { name: '空值', clientId: 'ding-empty', clientSecret: 's-3', reactions: 'no', thinkingEmotion: '  ', doneEmotion: '' },
    ]), logger);
    assert.equal(accounts[0].reactions, true);
    assert.equal(accounts[0].thinkingEmotion, '🤔Thinking');
    assert.equal(accounts[0].doneEmotion, '🥳Done');
    assert.equal(accounts[1].reactions, false);
    assert.equal(accounts[1].thinkingEmotion, '🤔');
    assert.equal(accounts[1].doneEmotion, '🥳');
    // Only an explicit false turns reactions off; blank emotions fall back to the defaults.
    assert.equal(accounts[2].reactions, true);
    assert.equal(accounts[2].thinkingEmotion, '🤔Thinking');
    assert.equal(accounts[2].doneEmotion, '🥳Done');
    assert.equal(DEFAULT_THINKING_EMOTION, '🤔Thinking');
    assert.equal(DEFAULT_DONE_EMOTION, '🥳Done');
});

test('DingTalkReactionApi posts the PR #459 emotion bodies with a cached access token', async (t) => {
    const server = await new FakeDingTalkServer().listen();
    t.after(() => server.close());
    const api = new DingTalkReactionApi({
        name: '测试',
        clientId: 'ding-id',
        clientSecret: 'sec-1',
        apiBase: server.url,
    });
    const replyResult = await api.reply('msg1', 'conv1', '🤔Thinking');
    await api.recall('msg2', 'conv1', '🥳Done');
    await api.reply('msg3', 'conv1', '🤔Thinking');

    assert.deepEqual(replyResult, { result: true });
    assert.equal(server.tokenRequests.length, 1, 'token is fetched once and cached');
    assert.equal(server.tokenRequests[0].method, 'POST');
    assert.equal(server.tokenRequests[0].path, '/v1.0/oauth2/accessToken');
    assert.match(server.tokenRequests[0].headers['content-type'], /application\/json/);
    assert.deepEqual(server.tokenRequests[0].body, { appKey: 'ding-id', appSecret: 'sec-1' });

    assert.equal(server.emotionRequests.length, 3);
    const [think, recall, done] = server.emotionRequests;
    assert.equal(think.path, '/v1.0/robot/emotion/reply');
    assert.equal(recall.path, '/v1.0/robot/emotion/recall');
    assert.equal(done.path, '/v1.0/robot/emotion/reply');
    assert.deepEqual(think.body, {
        robotCode: 'ding-id',
        openMsgId: 'msg1',
        openConversationId: 'conv1',
        emotionType: 2,
        emotionName: '🤔Thinking',
        textEmotion: { emotionId: '2659900', emotionName: '🤔Thinking', text: '🤔Thinking', backgroundId: 'im_bg_1' },
    });
    assert.deepEqual(recall.body, {
        robotCode: 'ding-id',
        openMsgId: 'msg2',
        openConversationId: 'conv1',
        emotionType: 2,
        emotionName: '🥳Done',
        textEmotion: { emotionId: '2659900', emotionName: '🥳Done', text: '🥳Done', backgroundId: 'im_bg_1' },
    });
    for (const request of server.emotionRequests) {
        assert.equal(request.headers['x-acs-dingtalk-access-token'], 'fake-access-token-1');
        assert.match(request.headers['content-type'], /application\/json/);
    }
});

test('DingTalkReactionApi shares one token request at a time and refreshes it before expiry', async (t) => {
    const server = await new FakeDingTalkServer().listen();
    t.after(() => server.close());
    let now = 1_000_000;
    const api = new DingTalkReactionApi({
        name: '测试',
        clientId: 'ding-id',
        clientSecret: 'sec-1',
        apiBase: server.url,
        now: () => now,
    });
    await Promise.all([
        api.reply('a', 'conv1', '🤔Thinking'),
        api.reply('b', 'conv1', '🤔Thinking'),
    ]);
    assert.equal(server.tokenRequests.length, 1, 'concurrent calls share one token fetch');

    // 7200 s token: still valid just before the 5 minute refresh margin.
    now += 7200 * 1000 - 5 * 60 * 1000 - 1;
    await api.reply('c', 'conv1', '🤔Thinking');
    assert.equal(server.tokenRequests.length, 1);

    // Past the margin: a new token is fetched.
    now += 2;
    await api.reply('d', 'conv1', '🤔Thinking');
    assert.equal(server.tokenRequests.length, 2);
    assert.equal(server.emotionRequests.at(-1).headers['x-acs-dingtalk-access-token'], 'fake-access-token-2');
});

test('DingTalkReactionApi rejects with the reason when the token or emotion API fails', async (t) => {
    const server = await new FakeDingTalkServer().listen();
    t.after(() => server.close());
    const api = new DingTalkReactionApi({
        name: '测试',
        clientId: 'ding-id',
        clientSecret: 'sec-secret',
        apiBase: server.url,
    });
    server.tokenHandler = () => ({ status: 500, body: { code: 'Fail', message: 'token down' } });
    await assert.rejects(api.reply('msg1', 'conv1', '🤔Thinking'), /accessToken answered HTTP 500/);

    server.tokenHandler = null;
    server.emotionHandler = () => ({ status: 200, body: { result: false } });
    await assert.rejects(api.reply('msg1', 'conv1', '🤔Thinking'), /emotion reply was refused/);

    server.emotionHandler = () => ({ status: 500, body: { code: 'Fail', message: 'emotion down' } });
    await assert.rejects(api.recall('msg1', 'conv1', '🥳Done'), /emotion recall answered HTTP 500/);
});

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

test('a queued message gets the thinking reaction; send with replyTo recalls it and adds the done reaction', async (t) => {
    const { dingtalk, alma } = await setupReactions(t, {
        accounts: [{ name: '数字HR助理', clientId: 'ding-hr', clientSecret: 'secret-hr' }],
    });
    const ch = alma.channels[0];
    const conn = dingtalk.connectionFor('ding-hr');
    conn.sendJson(robotFrame(robotMessage({
        msgId: 'm-1',
        conversationId: 'cid-group',
        sessionWebhook: `${dingtalk.url}/webhook/g`,
        sessionWebhookExpiredTime: Date.now() + 600_000,
    }), { messageId: 'f-1' }));

    await waitFor(() => ch.receiveCalls.length === 1 && dingtalk.emotionRequests.length === 1, { label: 'thinking reaction' });
    assert.equal(dingtalk.tokenRequests.length, 1);
    assert.deepEqual(dingtalk.tokenRequests[0].body, { appKey: 'ding-hr', appSecret: 'secret-hr' });
    const think = dingtalk.emotionRequests[0];
    assert.equal(think.path, '/v1.0/robot/emotion/reply');
    assert.equal(think.headers['x-acs-dingtalk-access-token'], 'fake-access-token-1');
    assert.deepEqual(think.body, PR_BODY('m-1', 'cid-group', '🤔Thinking'));

    await ch.def.send({ account: 'ding-hr', chatId: 'cid-group', kind: 'group', text: '答复第一部分', replyTo: 'm-1' });
    await waitFor(() => dingtalk.emotionRequests.length === 3, { label: 'recall + done reactions' });
    const recall = dingtalk.emotionRequests[1];
    const done = dingtalk.emotionRequests[2];
    assert.equal(recall.path, '/v1.0/robot/emotion/recall');
    assert.deepEqual(recall.body, PR_BODY('m-1', 'cid-group', '🤔Thinking'));
    assert.equal(done.path, '/v1.0/robot/emotion/reply');
    assert.deepEqual(done.body, PR_BODY('m-1', 'cid-group', '🥳Done'));
    assert.equal(recall.headers['x-acs-dingtalk-access-token'], 'fake-access-token-1');
    assert.equal(done.headers['x-acs-dingtalk-access-token'], 'fake-access-token-1');
    assert.equal(dingtalk.tokenRequests.length, 1, 'token is cached across thinking, recall and done');
    assert.equal(dingtalk.webhookRequests.length, 1);

    // Later split parts carry no replyTo: no further emotion calls.
    await ch.def.send({ chatId: 'cid-group', kind: 'group', text: '答复第二部分' });
    assert.equal(dingtalk.webhookRequests.length, 2);
    await sleep(60);
    assert.equal(dingtalk.emotionRequests.length, 3);

    const logs = alma.logText();
    assert.match(logs, /message m-1 from 张三 in group chat cid-group: queued/);
    assert.equal(logs.includes('secret-hr'), false);
});

test('custom thinkingEmotion and doneEmotion are used verbatim', async (t) => {
    const { dingtalk, alma } = await setupReactions(t, {
        accounts: [{
            name: '自定义表情', clientId: 'ding-custom', clientSecret: 'secret-c',
            reactions: true, thinkingEmotion: '🤔', doneEmotion: '🥳',
        }],
    });
    const ch = alma.channels[0];
    dingtalk.connectionFor('ding-custom').sendJson(robotFrame(
        robotMessage({ msgId: 'm-custom', conversationId: 'cid-c', sessionWebhook: `${dingtalk.url}/webhook/c`, sessionWebhookExpiredTime: Date.now() + 600_000 }),
        { messageId: 'f-custom' },
    ));
    await waitFor(() => dingtalk.emotionRequests.length === 1, { label: 'thinking reaction' });
    assert.equal(dingtalk.emotionRequests[0].body.emotionName, '🤔');
    assert.equal(dingtalk.emotionRequests[0].body.textEmotion.text, '🤔');
    await ch.def.send({ chatId: 'cid-c', kind: 'group', text: 'ok', replyTo: 'm-custom' });
    await waitFor(() => dingtalk.emotionRequests.length === 3, { label: 'recall + done reactions' });
    assert.equal(dingtalk.emotionRequests[1].body.emotionName, '🤔');
    assert.equal(dingtalk.emotionRequests[2].body.emotionName, '🥳');
    assert.equal(dingtalk.emotionRequests[2].body.textEmotion.text, '🥳');
});

test('reactions: false makes no token or emotion calls', async (t) => {
    const { dingtalk, alma } = await setupReactions(t, {
        accounts: [{
            name: '不贴表情', clientId: 'ding-off', clientSecret: 'secret-o',
            reactions: false,
        }],
    });
    const ch = alma.channels[0];
    dingtalk.connectionFor('ding-off').sendJson(robotFrame(
        robotMessage({ msgId: 'm-off', conversationId: 'cid-off', sessionWebhook: `${dingtalk.url}/webhook/off`, sessionWebhookExpiredTime: Date.now() + 600_000 }),
        { messageId: 'f-off' },
    ));
    await waitFor(() => alma.logText().includes('message m-off from 张三 in group chat cid-off: queued'), { label: 'message queued' });
    await ch.def.send({ chatId: 'cid-off', kind: 'group', text: 'reply', replyTo: 'm-off' });
    await sleep(60);
    assert.equal(dingtalk.webhookRequests.length, 1);
    assert.equal(dingtalk.tokenRequests.length, 0);
    assert.equal(dingtalk.emotionRequests.length, 0);
});

test('waiting messages that Alma will not answer get no thinking reaction', async (t) => {
    const { dingtalk, alma } = await setupReactions(t, {
        accounts: [{ name: '等待授权', clientId: 'ding-wait', clientSecret: 'secret-w' }],
    });
    const ch = alma.channels[0];
    ch.receiveResult = 'waiting';
    dingtalk.connectionFor('ding-wait').sendJson(robotFrame(
        robotMessage({ msgId: 'm-wait', conversationId: 'cid-wait' }),
        { messageId: 'f-wait' },
    ));
    await waitFor(() => alma.logText().includes('allow this chat in Settings → Channels → Plugins'), { label: 'waiting hint' });
    await sleep(60);
    assert.equal(dingtalk.tokenRequests.length, 0);
    assert.equal(dingtalk.emotionRequests.length, 0);
});

test('emotion API failures are logged and do not block receiving or replying', async (t) => {
    const { dingtalk, alma } = await setupReactions(t, {
        accounts: [{ name: '数字HR助理', clientId: 'ding-hr', clientSecret: 'secret-hr' }],
    });
    const ch = alma.channels[0];
    dingtalk.emotionHandler = ({ count }) => (count === 1 ? { status: 500, body: { code: 'Fail', message: 'emotion down' } } : undefined);
    dingtalk.connectionFor('ding-hr').sendJson(robotFrame(
        robotMessage({ msgId: 'm-err', conversationId: 'cid-group', sessionWebhook: `${dingtalk.url}/webhook/e`, sessionWebhookExpiredTime: Date.now() + 600_000 }),
        { messageId: 'f-err' },
    ));
    await waitFor(() => dingtalk.emotionRequests.length === 1, { label: 'failed thinking reaction' });
    await waitFor(() => alma.logText().includes('thinking reaction failed for message m-err: emotion reply answered HTTP 500'), { label: 'failure log' });
    assert.equal(ch.receiveCalls.length, 1, 'the message still reached Alma');
    assert.match(alma.logText(), /message m-err from 张三 in group chat cid-group: queued/);

    // Sending the reply still works; recall and done are attempted afterwards.
    await ch.def.send({ chatId: 'cid-group', kind: 'group', text: '仍然能回复', replyTo: 'm-err' });
    assert.equal(dingtalk.webhookRequests.length, 1);
    await waitFor(() => dingtalk.emotionRequests.length === 3, { label: 'recall + done after failed think' });
    assert.equal(dingtalk.emotionRequests[1].path, '/v1.0/robot/emotion/recall');
    assert.equal(dingtalk.emotionRequests[2].path, '/v1.0/robot/emotion/reply');
    assert.equal(dingtalk.emotionRequests[2].body.emotionName, '🥳Done');
    assert.equal(alma.logText().includes('secret-hr'), false);
});

test('autoAllow re-submitted message (-a id) still resolves replyTo to the DingTalk message for reactions', async (t) => {
    const { dingtalk, alma, almaApi } = await setupReactions(t, {
        accounts: [{
            name: '数字HR助理', clientId: 'ding-hr', clientSecret: 'secret-hr',
            autoAllow: true, bot: 'hr',
        }],
        withAlmaApi: true,
    });
    const ch = alma.channels[0];
    const chatKey = 'ding-hr/cid-group';
    ch.receiveHandler = () => (almaApi.isChatAllowed(channelKeyFor('ding-hr'), chatKey) ? 'queued' : 'waiting');
    dingtalk.connectionFor('ding-hr').sendJson(robotFrame(
        robotMessage({ msgId: 'm-auto', conversationId: 'cid-group', sessionWebhook: `${dingtalk.url}/webhook/a`, sessionWebhookExpiredTime: Date.now() + 600_000 }),
        { messageId: 'f-auto' },
    ));
    await waitFor(() => ch.receiveCalls.length === 2, { label: 'waiting + retry receive' });
    assert.deepEqual(ch.receiveCalls.map((m) => m.id), ['m-auto', 'm-auto-a']);
    await waitFor(() => dingtalk.emotionRequests.length === 1, { label: 'thinking reaction' });
    assert.equal(dingtalk.emotionRequests[0].body.openMsgId, 'm-auto', 'reaction goes on the DingTalk msgId, not the -a id');

    // Alma answers the accepted "-a" message, so replyTo is "m-auto-a".
    await ch.def.send({ chatId: 'cid-group', kind: 'group', text: '答复', replyTo: 'm-auto-a' });
    await waitFor(() => dingtalk.emotionRequests.length === 3, { label: 'recall + done reactions' });
    assert.equal(dingtalk.emotionRequests[1].path, '/v1.0/robot/emotion/recall');
    assert.equal(dingtalk.emotionRequests[1].body.openMsgId, 'm-auto');
    assert.equal(dingtalk.emotionRequests[2].body.openMsgId, 'm-auto');
    assert.equal(dingtalk.emotionRequests[2].body.emotionName, '🥳Done');
    assert.equal(dingtalk.tokenRequests.length, 1);
});
