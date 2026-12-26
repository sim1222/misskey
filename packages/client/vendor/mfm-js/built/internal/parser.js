"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.language = void 0;
const M = __importStar(require(".."));
const P = __importStar(require("./core"));
const util_1 = require("./util");
const regex_1 = __importDefault(require("twemoji-parser/dist/lib/regex"));
const space = P.regexp(/[\u0020\u3000\t]/);
const alphaAndNum = P.regexp(/[a-z0-9]/i);
const newLine = P.alt([P.crlf, P.cr, P.lf]);
function seqOrText(parsers) {
    return new P.Parser((input, index, state) => {
        const accum = [];
        let latestIndex = index;
        for (let i = 0; i < parsers.length; i++) {
            const result = parsers[i].handler(input, latestIndex, state);
            if (!result.success) {
                if (latestIndex === index) {
                    return P.failure();
                }
                else {
                    return P.success(latestIndex, input.slice(index, latestIndex));
                }
            }
            accum.push(result.value);
            latestIndex = result.index;
        }
        return P.success(latestIndex, accum);
    });
}
function trimEnd(text, chars) {
    let end = text.length;
    while (end > 0 && chars.includes(text.charAt(end - 1))) {
        end--;
    }
    return text.slice(0, end);
}
const notLinkLabel = new P.Parser((_input, index, state) => {
    return (!state.linkLabel)
        ? P.success(index, null)
        : P.failure();
});
const nestable = new P.Parser((_input, index, state) => {
    return (state.depth < state.nestLimit)
        ? P.success(index, null)
        : P.failure();
});
function nest(parser, fallback) {
    const inner = P.alt([
        P.seq([nestable, parser], 1),
        (fallback != null) ? fallback : P.char,
    ]);
    return new P.Parser((input, index, state) => {
        state.depth++;
        const result = inner.handler(input, index, state);
        state.depth--;
        return result;
    });
}
function getEnds(parser, key, state, length) {
    var _a, _b;
    const endsByKey = (_a = state.ends.get(parser)) !== null && _a !== void 0 ? _a : [];
    state.ends.set(parser, endsByKey);
    return (_b = endsByKey[key]) !== null && _b !== void 0 ? _b : (endsByKey[key] = new Int32Array(length));
}
function until(stop, item) {
    const element = P.seq([P.notMatch(stop), item], 1);
    const elements = element.many(1);
    const parser = new P.Parser((input, index, state) => {
        const { depth, linkLabel } = state;
        const ends = getEnds(parser, (item === P.char) ? 0 : depth * 2 + (linkLabel ? 1 : 0), state, input.length);
        const passed = [];
        let end = index;
        while (end < input.length && ends[end] === 0) {
            passed.push(end);
            const result = element.handler(input, end, state);
            if (!result.success) {
                break;
            }
            end = result.index;
        }
        end = ends[end] || end;
        for (const position of passed) {
            ends[position] = end;
        }
        if (end === index) {
            return P.failure();
        }
        return P.success(end, () => {
            return elements.handler(input, index, Object.assign(Object.assign({}, state), { depth, linkLabel })).value;
        });
    });
    return parser;
}
function textOnce(parser) {
    const once = new P.Parser((input, index, state) => {
        const ends = getEnds(once, state.depth, state, input.length);
        if (ends[index] === 0) {
            const result = parser.handler(input, index, state);
            ends[index] = result.success ? result.index : -1;
        }
        return (ends[index] > 0) ? P.success(ends[index], input.slice(index, ends[index])) : P.failure();
    });
    return once;
}
exports.language = P.createLanguage({
    fullParser: r => {
        return r.full.many(0);
    },
    simpleParser: r => {
        return r.simple.many(0);
    },
    full: r => {
        return P.alt([
            r.unicodeEmoji,
            P.first('\r\n<', r.centerTag),
            P.first('<', r.smallTag),
            P.first('<', r.plainTag),
            P.first('<', r.boldTag),
            P.first('<', r.italicTag),
            P.first('<', r.strikeTag),
            P.first('<', r.urlAlt),
            P.first('*', r.big),
            P.first('*', r.boldAsta),
            P.first('*', r.italicAsta),
            P.first('_', r.boldUnder),
            P.first('_', r.italicUnder),
            P.first('\r\n`', r.codeBlock),
            P.first('`', r.inlineCode),
            P.first('\r\n>', r.quote),
            P.first('\r\n\\', r.mathBlock),
            P.first('\\', r.mathInline),
            P.first('~', r.strikeWave),
            P.first('$', r.fn),
            P.first('@', r.mention),
            P.first('#', r.hashtag),
            P.first(':', r.emojiCode),
            P.first('?[', r.link),
            P.first('RVBrvb', r.dlSite),
            P.first('h', r.url),
            r.search,
            r.text,
        ]);
    },
    simple: r => {
        return P.alt([
            r.unicodeEmoji,
            P.first(':', r.emojiCode),
            r.text,
        ]);
    },
    inline: r => {
        return P.alt([
            r.unicodeEmoji,
            P.first('<', r.smallTag),
            P.first('<', r.plainTag),
            P.first('<', r.boldTag),
            P.first('<', r.italicTag),
            P.first('<', r.strikeTag),
            P.first('<', r.urlAlt),
            P.first('*', r.big),
            P.first('*', r.boldAsta),
            P.first('*', r.italicAsta),
            P.first('_', r.boldUnder),
            P.first('_', r.italicUnder),
            P.first('`', r.inlineCode),
            P.first('\\', r.mathInline),
            P.first('~', r.strikeWave),
            P.first('$', r.fn),
            P.first('@', r.mention),
            P.first('#', r.hashtag),
            P.first(':', r.emojiCode),
            P.first('?[', r.link),
            P.first('RVBrvb', r.dlSite),
            P.first('h', r.url),
            r.text,
        ]);
    },
    quote: r => {
        const lines = P.seq([
            P.str('>'),
            space.option(),
            P.seq([P.notMatch(newLine), P.char], 1).many(0).text(),
        ], 2).sep(newLine, 1);
        const parser = P.seq([
            newLine.option(),
            newLine.option(),
            P.lineBegin,
            lines,
            newLine.option(),
            newLine.option(),
        ], 3);
        return new P.Parser((input, index, state) => {
            let result;
            result = parser.handler(input, index, state);
            if (!result.success) {
                return result;
            }
            const contents = result.value;
            const quoteIndex = result.index;
            if (contents.length === 1 && contents[0].length === 0) {
                return P.failure();
            }
            const contentParser = nest(r.fullParser).many(0);
            result = contentParser.handler(contents.join('\n'), 0, Object.assign(Object.assign({}, state), { ends: new Map() }));
            if (!result.success) {
                return result;
            }
            return P.success(quoteIndex, M.QUOTE((0, util_1.mergeText)(result.value)));
        });
    },
    codeBlock: r => {
        const mark = P.str('```');
        return P.seq([
            newLine.option(),
            P.lineBegin,
            mark,
            P.seq([P.notMatch(newLine), P.char], 1).many(0),
            newLine,
            until(P.seq([newLine, mark, P.lineEnd]), P.char).text(),
            newLine,
            mark,
            P.lineEnd,
            newLine.option(),
        ]).map(result => {
            const lang = result[3].join('').trim();
            const code = result[5];
            return M.CODE_BLOCK(code, (lang.length > 0 ? lang : null));
        });
    },
    mathBlock: r => {
        const open = P.str('\\[');
        const close = P.str('\\]');
        return P.seq([
            newLine.option(),
            P.lineBegin,
            open,
            newLine.option(),
            until(P.seq([newLine.option(), close]), P.char).text(),
            newLine.option(),
            close,
            P.lineEnd,
            newLine.option(),
        ]).map(result => {
            const formula = result[4];
            return M.MATH_BLOCK(formula);
        });
    },
    centerTag: r => {
        const open = P.str('<center>');
        const close = P.str('</center>');
        return P.seq([
            newLine.option(),
            P.lineBegin,
            open,
            newLine.option(),
            until(P.seq([newLine.option(), close]), nest(r.inline)),
            newLine.option(),
            close,
            P.lineEnd,
            newLine.option(),
        ]).map(result => {
            return () => M.CENTER((0, util_1.mergeText)(result[4]()));
        });
    },
    big: r => {
        const mark = P.str('***');
        return seqOrText([
            mark,
            until(mark, nest(r.inline)),
            mark,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            return () => M.FN('tada', {}, (0, util_1.mergeText)(result[1]()));
        });
    },
    boldAsta: r => {
        const mark = P.str('**');
        return seqOrText([
            mark,
            until(mark, nest(r.inline)),
            mark,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            return () => M.BOLD((0, util_1.mergeText)(result[1]()));
        });
    },
    boldTag: r => {
        const open = P.str('<b>');
        const close = P.str('</b>');
        return seqOrText([
            open,
            until(close, nest(r.inline)),
            close,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            return () => M.BOLD((0, util_1.mergeText)(result[1]()));
        });
    },
    boldUnder: r => {
        const mark = P.str('__');
        return P.seq([
            mark,
            P.alt([alphaAndNum, space]).many(1),
            mark,
        ]).map(result => M.BOLD((0, util_1.mergeText)(result[1])));
    },
    smallTag: r => {
        const open = P.str('<small>');
        const close = P.str('</small>');
        return seqOrText([
            open,
            until(close, nest(r.inline)),
            close,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            return () => M.SMALL((0, util_1.mergeText)(result[1]()));
        });
    },
    italicTag: r => {
        const open = P.str('<i>');
        const close = P.str('</i>');
        return seqOrText([
            open,
            until(close, nest(r.inline)),
            close,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            return () => M.ITALIC((0, util_1.mergeText)(result[1]()));
        });
    },
    italicAsta: r => {
        const mark = P.str('*');
        const parser = P.seq([
            mark,
            P.alt([alphaAndNum, space]).many(1),
            mark,
        ]);
        return new P.Parser((input, index, state) => {
            const result = parser.handler(input, index, state);
            if (!result.success) {
                return P.failure();
            }
            if (/[a-z0-9]/i.test(input.charAt(index - 1))) {
                return P.failure();
            }
            return P.success(result.index, M.ITALIC((0, util_1.mergeText)(result.value[1])));
        });
    },
    italicUnder: r => {
        const mark = P.str('_');
        const parser = P.seq([
            mark,
            P.alt([alphaAndNum, space]).many(1),
            mark,
        ]);
        return new P.Parser((input, index, state) => {
            const result = parser.handler(input, index, state);
            if (!result.success) {
                return P.failure();
            }
            if (/[a-z0-9]/i.test(input.charAt(index - 1))) {
                return P.failure();
            }
            return P.success(result.index, M.ITALIC((0, util_1.mergeText)(result.value[1])));
        });
    },
    strikeTag: r => {
        const open = P.str('<s>');
        const close = P.str('</s>');
        return seqOrText([
            open,
            until(close, nest(r.inline)),
            close,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            return () => M.STRIKE((0, util_1.mergeText)(result[1]()));
        });
    },
    strikeWave: r => {
        const mark = P.str('~~');
        return seqOrText([
            mark,
            until(P.alt([mark, newLine]), nest(r.inline)),
            mark,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            return () => M.STRIKE((0, util_1.mergeText)(result[1]()));
        });
    },
    unicodeEmoji: r => {
        const emoji = RegExp(regex_1.default.source);
        return P.regexp(emoji).map(content => M.UNI_EMOJI(content));
    },
    plainTag: r => {
        const open = P.str('<plain>');
        const close = P.str('</plain>');
        return P.seq([
            open,
            newLine.option(),
            until(P.seq([newLine.option(), close]), P.char).text(),
            newLine.option(),
            close,
        ], 2).map(result => M.PLAIN(result));
    },
    fn: r => {
        const fnName = new P.Parser((input, index, state) => {
            const result = P.regexp(/[a-z0-9_]+/i).handler(input, index, state);
            if (!result.success) {
                return result;
            }
            if (state.fnNameList != null && !state.fnNameList.includes(result.value)) {
                return P.failure();
            }
            return P.success(result.index, result.value);
        });
        const arg = P.seq([
            P.regexp(/[a-z0-9_]+/i),
            P.seq([
                P.str('='),
                P.regexp(/[a-z0-9_.]+/i),
            ], 1).option(),
        ]).map(result => {
            return {
                k: result[0],
                v: (result[1] != null) ? result[1] : true,
            };
        });
        const args = P.seq([
            P.str('.'),
            arg.sep(P.str(','), 1),
        ], 1).map(pairs => {
            const result = {};
            for (const pair of pairs) {
                result[pair.k] = pair.v;
            }
            return result;
        });
        const fnClose = P.str(']');
        return seqOrText([
            P.str('$['),
            fnName,
            args.option(),
            P.str(' '),
            until(fnClose, nest(r.inline)),
            fnClose,
        ]).map(result => {
            if (typeof result === 'string')
                return result;
            const name = result[1];
            const args = result[2] || {};
            const content = result[4];
            return () => M.FN(name, args, (0, util_1.mergeText)(content()));
        });
    },
    inlineCode: r => {
        const mark = P.str('`');
        return P.seq([
            mark,
            until(P.alt([mark, P.str('´'), newLine]), P.char).text(),
            mark,
        ]).map(result => M.INLINE_CODE(result[1]));
    },
    mathInline: r => {
        const open = P.str('\\(');
        const close = P.str('\\)');
        return P.seq([
            open,
            until(P.alt([close, newLine]), P.char).text(),
            close,
        ]).map(result => M.MATH_INLINE(result[1]));
    },
    mention: r => {
        const parser = P.seq([
            notLinkLabel,
            P.str('@'),
            P.regexp(/[a-z0-9_-]+/i),
            P.seq([
                P.str('@'),
                P.regexp(/[a-z0-9_.-]+/i),
            ], 1).option(),
        ]);
        return new P.Parser((input, index, state) => {
            const result = parser.handler(input, index, state);
            if (!result.success) {
                return P.failure();
            }
            if (/[a-z0-9]/i.test(input.charAt(index - 1))) {
                return P.failure();
            }
            let invalidMention = false;
            const resultIndex = result.index;
            const username = result.value[2];
            const hostname = result.value[3];
            let modifiedHost = hostname;
            if (hostname != null) {
                modifiedHost = trimEnd(hostname, '.-');
                if (modifiedHost !== hostname) {
                    if (modifiedHost.length === 0) {
                        invalidMention = true;
                        modifiedHost = null;
                    }
                }
            }
            let modifiedName = username;
            if (username.endsWith('-')) {
                if (modifiedHost == null) {
                    modifiedName = trimEnd(username, '-');
                }
                else {
                    invalidMention = true;
                }
            }
            if (modifiedName.length === 0 || modifiedName[0] === '-') {
                invalidMention = true;
            }
            if (modifiedHost != null && /^[.-]/.test(modifiedHost)) {
                invalidMention = true;
            }
            if (invalidMention) {
                return P.success(resultIndex, input.slice(index, resultIndex));
            }
            const acct = modifiedHost != null ? `@${modifiedName}@${modifiedHost}` : `@${modifiedName}`;
            return P.success(index + acct.length, M.MENTION(modifiedName, modifiedHost, acct));
        });
    },
    hashtag: r => {
        const mark = P.str('#');
        const hashTagChar = P.seq([
            P.notMatch(P.alt([P.regexp(/[ \u3000\t.,!?'"#:/[\]【】()「」（）<>]/), space, newLine])),
            P.char,
        ], 1);
        const innerItem = P.lazy(() => P.alt([
            P.seq([
                P.str('('), nest(innerItem, hashTagChar).many(0), P.str(')'),
            ]),
            P.seq([
                P.str('['), nest(innerItem, hashTagChar).many(0), P.str(']'),
            ]),
            P.seq([
                P.str('「'), nest(innerItem, hashTagChar).many(0), P.str('」'),
            ]),
            P.seq([
                P.str('（'), nest(innerItem, hashTagChar).many(0), P.str('）'),
            ]),
            hashTagChar,
        ]));
        const parser = P.seq([
            notLinkLabel,
            mark,
            innerItem.many(1).text(),
        ], 2);
        return new P.Parser((input, index, state) => {
            const result = parser.handler(input, index, state);
            if (!result.success) {
                return P.failure();
            }
            if (/[a-z0-9]/i.test(input.charAt(index - 1))) {
                return P.failure();
            }
            const resultIndex = result.index;
            const resultValue = result.value;
            if (/^[0-9]+$/.test(resultValue)) {
                return P.failure();
            }
            return P.success(resultIndex, M.HASHTAG(resultValue));
        });
    },
    emojiCode: r => {
        const mark = P.str(':');
        return P.seq([
            mark,
            P.regexp(/[a-z0-9_+-]+/i),
            mark,
        ], 1).map(name => M.EMOJI_CODE(name));
    },
    link: r => {
        const labelInline = new P.Parser((input, index, state) => {
            state.linkLabel = true;
            const result = r.inline.handler(input, index, state);
            state.linkLabel = false;
            return result;
        });
        const closeLabel = P.str(']');
        const url = new P.Parser((input, index, state) => {
            const result = r.url.handler(input, index, state);
            return (result.success && typeof result.value !== 'string') ? result : P.failure();
        });
        return P.seq([
            notLinkLabel,
            P.alt([P.str('?['), P.str('[')]),
            until(P.alt([closeLabel, newLine]), nest(labelInline)),
            closeLabel,
            P.str('('),
            P.alt([r.urlAlt.map(node => node.props.url), textOnce(url)]),
            P.str(')'),
        ]).map(result => {
            const silent = (result[1] === '?[');
            const label = result[2];
            const url = result[5];
            return () => M.LINK(silent, url, (0, util_1.mergeText)(label()));
        });
    },
    dlSite: r => {
        const mark = P.regexp(/([RVB][JE])(?=[0-9]{5,})/i);
        const id = P.regexp(/[0-9]{5,}/i);
        return P.seq([
            notLinkLabel,
            mark,
            id,
        ]).map(result => {
            const type = result[1];
            const id = result[2];
            const baseUrl = 'https://www.dlsite.com/maniax/work/=/product_id/';
            const url = `${baseUrl}${type}${id}.html`;
            return M.DLSITE(true, url, [{ 'type': 'text', 'props': { 'text': `${type}${id}` } }]);
        });
    },
    url: r => {
        const urlChar = P.regexp(/[.,a-z0-9_/:%#@$&?!~=+-]/i);
        const innerItem = P.lazy(() => P.alt([
            P.seq([
                P.str('('), nest(innerItem, urlChar).many(0), P.str(')'),
            ]),
            P.seq([
                P.str('['), nest(innerItem, urlChar).many(0), P.str(']'),
            ]),
            urlChar,
        ]));
        const parser = P.seq([
            notLinkLabel,
            P.regexp(/https?:\/\//),
            innerItem.many(1).text(),
        ]);
        return new P.Parser((input, index, state) => {
            const result = parser.handler(input, index, state);
            if (!result.success) {
                return P.failure();
            }
            const resultIndex = result.index;
            let modifiedIndex = resultIndex;
            const schema = result.value[1];
            let content = result.value[2];
            const trimmed = trimEnd(content, '.,');
            if (trimmed !== content) {
                modifiedIndex -= content.length - trimmed.length;
                content = trimmed;
                if (content.length === 0) {
                    return P.success(resultIndex, input.slice(index, resultIndex));
                }
            }
            return P.success(modifiedIndex, M.N_URL(schema + content, false));
        });
    },
    urlAlt: r => {
        const open = P.str('<');
        const close = P.str('>');
        const parser = P.seq([
            notLinkLabel,
            open,
            P.regexp(/https?:\/\//),
            until(P.alt([close, space]), P.char),
            close,
        ]).text();
        return new P.Parser((input, index, state) => {
            const result = parser.handler(input, index, state);
            if (!result.success) {
                return P.failure();
            }
            const text = result.value.slice(1, (result.value.length - 1));
            return P.success(result.index, M.N_URL(text, true));
        });
    },
    search: r => {
        const button = P.alt([
            P.regexp(/\[(検索|search)\]/i),
            P.regexp(/(検索|search)/i),
        ]);
        return P.seq([
            newLine.option(),
            P.lineBegin,
            P.seq([
                P.notMatch(P.alt([
                    newLine,
                    P.seq([space, button, P.lineEnd]),
                ])),
                P.char,
            ], 1).many(1),
            space,
            button,
            P.lineEnd,
            newLine.option(),
        ]).map(result => {
            const query = result[2].join('');
            return M.SEARCH(query, `${query}${result[3]}${result[4]}`);
        });
    },
    text: r => P.char,
});
