"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.head = exports.get = exports.scpaping = void 0;
const { once } = require("node:events");
const status_error_1 = require("./status-error");
const encoding_1 = require("./encoding");
const cheerio = require("cheerio");
const requestContext = require("./request-context");
const ipaddr = require("ipaddr.js");
const PrivateIp = value => ipaddr.process(value).range() !== "unicast";
const RESPONSE_TIMEOUT = 20 * 1000;
const OPERATION_TIMEOUT = 60 * 1000;
const MAX_RESPONSE_SIZE = 10 * 1024 * 1024;
const BOT_UA = "SummalyBot/2.7.0";
function scpaping(url, opts) {
    return __awaiter(this, void 0, void 0, function* () {
        const response = yield getResponse({
            url,
            method: 'GET',
            headers: {
                'accept': 'text/html,application/xhtml+xml',
                'user-agent': BOT_UA,
                'accept-language': opts === null || opts === void 0 ? void 0 : opts.lang
            },
            typeFilter: /^(text\/html|application\/xhtml\+xml)/,
        });
        // テスト用
        const allowPrivateIp = !!requestContext.getStore() || process.env.SUMMALY_ALLOW_PRIVATE_IP === 'true';
        if (!allowPrivateIp && response.ip && PrivateIp(response.ip)) {
            throw new status_error_1.StatusError(`Private IP rejected ${response.ip}`, 400, 'Private IP Rejected');
        }
        const encoding = (0, encoding_1.detectEncoding)(response.rawBody);
        const body = (0, encoding_1.toUtf8)(response.rawBody, encoding);
        const $ = cheerio.load(body);
        return {
            body,
            $,
            response,
        };
    });
}
exports.scpaping = scpaping;
function get(url) {
    return __awaiter(this, void 0, void 0, function* () {
        const res = yield getResponse({
            url,
            method: 'GET',
            headers: {
                'accept': '*/*',
            }
        });
        return yield res.body;
    });
}
exports.get = get;
function head(url) {
    return __awaiter(this, void 0, void 0, function* () {
        const res = yield getResponse({
            url,
            method: 'HEAD',
            headers: {
                'accept': '*/*',
            }
        });
        return yield res;
    });
}
exports.head = head;
async function getResponse(args) {
    const { default: got } = await import("got");
    const req = got.stream(args.url, {
        method: args.method,
        headers: args.headers,
        signal: AbortSignal.timeout(OPERATION_TIMEOUT),
        timeout: {
            lookup: RESPONSE_TIMEOUT,
            connect: RESPONSE_TIMEOUT,
            secureConnect: RESPONSE_TIMEOUT,
            socket: RESPONSE_TIMEOUT,
            response: RESPONSE_TIMEOUT,
            send: RESPONSE_TIMEOUT,
            request: OPERATION_TIMEOUT,
        },
        agent: requestContext.getStore(),
        http2: false,
        retry: { limit: 0 },
        throwHttpErrors: false,
    });
    try {
        const [res] = await once(req, "response");
        if (!res.ok) {
            throw new status_error_1.StatusError(`${res.statusCode} ${res.statusMessage}`, res.statusCode, res.statusMessage);
        }
        if (args.typeFilter && !res.headers["content-type"]?.match(args.typeFilter)) {
            throw new Error(`Rejected by type filter ${res.headers["content-type"]}`);
        }
        // Got removes Content-Length from decoded headers. Inspect the wire headers first.
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
            if (res.rawHeaders[i].toLowerCase() !== "content-length") continue;
            if (Number(res.rawHeaders[i + 1]) > MAX_RESPONSE_SIZE) {
                throw new Error("maxSize exceeded on response");
            }
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_RESPONSE_SIZE) throw new Error("maxSize exceeded on download");
            chunks.push(chunk);
        }
        res.rawBody = Buffer.concat(chunks, size);
        res.body = res.rawBody.toString("utf8");
        return res;
    } finally {
        req.destroy();
    }
}
