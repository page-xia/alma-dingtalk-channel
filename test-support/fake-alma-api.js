import { createServer } from 'node:http';

/** Alma's PUT /api/settings deep-merges the partial body into the settings. */
export function deepMerge(target, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
    const out = target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            out[key] = deepMerge(out[key], value);
        } else {
            out[key] = value;
        }
    }
    return out;
}

/**
 * Local stand-in for Alma's settings API:
 *   GET /api/settings -> the whole settings object
 *   PUT /api/settings -> deep-merge the body, reply 200
 */
export class FakeAlmaApi {
    constructor(initialSettings = {}) {
        this.settings = structuredClone(initialSettings);
        this.requests = [];
        this.putHandler = null; // async ({ body, count }) => { status?, body? } | undefined
        this.getHandler = null; // async ({ count }) => { status?, body? } | undefined
        this.server = createServer((req, res) => {
            this.handle(req, res).catch((error) => {
                res.statusCode = 500;
                res.end(String(error));
            });
        });
    }

    async listen() {
        await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
        this.port = this.server.address().port;
        this.url = `http://127.0.0.1:${this.port}`;
        return this;
    }

    async close() {
        this.server.closeAllConnections?.();
        await new Promise((resolve) => this.server.close(resolve));
    }

    get getRequests() {
        return this.requests.filter((r) => r.method === 'GET');
    }

    get putRequests() {
        return this.requests.filter((r) => r.method === 'PUT');
    }

    isChatAllowed(channelKey, chatKey) {
        const chats = this.settings?.pluginChannels?.chats;
        return Array.isArray(chats)
            && chats.some((row) => row && typeof row === 'object' && row.channel === channelKey && row.chat === chatKey);
    }

    respond(res, status, body) {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
    }

    async handle(req, res) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try {
            body = raw ? JSON.parse(raw) : null;
        } catch {
            // Recorded as null; the handler can reject it.
        }
        if (req.url !== '/api/settings') {
            res.statusCode = 404;
            res.end('not found');
            return;
        }
        if (req.method === 'GET') {
            const record = { method: 'GET', receivedAt: Date.now() };
            this.requests.push(record);
            if (this.getHandler) {
                const out = await this.getHandler({ count: this.getRequests.length });
                if (out) {
                    this.respond(res, out.status ?? 200, out.body ?? {});
                    return;
                }
            }
            this.respond(res, 200, this.settings);
            return;
        }
        if (req.method === 'PUT') {
            const record = { method: 'PUT', body, rawBody: raw, headers: req.headers, receivedAt: Date.now() };
            this.requests.push(record);
            if (this.putHandler) {
                const out = await this.putHandler({ body, count: this.putRequests.length });
                if (out) {
                    record.status = out.status ?? 200;
                    this.respond(res, record.status, out.body ?? {});
                    return;
                }
            }
            this.settings = deepMerge(this.settings, body ?? {});
            record.status = 200;
            this.respond(res, 200, { ok: true });
            return;
        }
        res.statusCode = 405;
        res.end('method not allowed');
    }
}
