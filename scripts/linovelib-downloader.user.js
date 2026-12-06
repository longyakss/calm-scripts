// ==UserScript==
// @name         小说/漫画下载
// @namespace    calm/linovelib
// @version      0.9.0
// @description  轻小说文库(linovelib/bilinovel)整本打包为 EPUB(含插图)或 TXT;ArtSee 艺视设定集(artsee.cc)按页码范围下载为 ZIP 图片包或 PDF。保存到 Download/文档。
// @match        *://artsee.cc/collection/*
// @match        *://www.linovelib.com/novel/*
// @match        *://w.linovelib.com/novel/*
// @match        *://www.bilinovel.com/novel/*
// @match        *://www.bilinovel.net/novel/*
// @match        *://m.bilinovel.com/novel/*
// @run-at       document-end
// @grant        none
// ==/UserScript==

(function () {
    'use strict';
    if (window.__CALM_NOVEL_DL__) return; // 防重复注入
    window.__CALM_NOVEL_DL__ = true;

    // 站点分流:artsee 设定集页走漫画下载,其余按轻小说文库处理。
    // 实际分发在 IIFE 末尾——上面的 var(CRC_TABLE/桥回调表等)要先完成初始化
    var IS_ARTSEE = /^\/collection\/\d+/.test(location.pathname);

    var M = IS_ARTSEE ? null : location.pathname.match(/^\/novel\/(\d+)(?:\.html|\/|$)/);
    if (!IS_ARTSEE && !M) return; // 只在书籍相关页生效
    var BOOK_ID = M ? M[1] : '';

    // ============ 小工具 ============
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function esc(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    }
    function safeName(s) { return String(s).replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'book'; }
    function log(msg) {
        var el = document.getElementById('cndl-log');
        if (el) { el.textContent += msg + '\n'; el.scrollTop = el.scrollHeight; }
    }
    function toast(msg) {
        try { if (window.CalmBridge && window.CalmBridge.toast) { window.CalmBridge.toast(msg); return; } } catch (e) {}
        log(msg);
    }

    // ============ 原生桥（异步回调，避免阻塞页面 JS） ============
    var _bcSeq = 0, _bcCbs = {};
    window.__calmBridgeCb = function (id, payload) {
        var cb = _bcCbs[id];
        if (cb) { delete _bcCbs[id]; cb(payload); }
    };
    function bridgeCallAsync(method, args, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var B = window.CalmBridge;
            if (!B || typeof B[method + 'Async'] !== 'function') { reject(new Error('NO_BRIDGE')); return; }
            var id = 'b' + (++_bcSeq) + '_' + Math.random().toString(36).slice(2);
            var timer = setTimeout(function () {
                if (_bcCbs[id]) { delete _bcCbs[id]; reject(new Error('bridge timeout')); }
            }, timeoutMs || 60000);
            _bcCbs[id] = function (payload) { clearTimeout(timer); resolve(payload); };
            try { B[method + 'Async'].apply(B, [id].concat(args)); }
            catch (e) { clearTimeout(timer); delete _bcCbs[id]; reject(e); }
        });
    }
    function bridgeAsync(method, url, referer, timeoutMs) {
        return bridgeCallAsync(method, [url, referer], timeoutMs);
    }

    // ============ 页面抓取 ============
    // 429 退避重试(站限流严格,连续请求易触发)
    var delayBase = 700; // 全局请求间隔基数,遇 429 自动加大
    // 站点反爬标记:直接请求返回的 HTML 会在正文处截断并插这条提示
    var TRUNC_MARK = /(內容加載失敗|内容加载失败|閱讀器升級|阅读器升级)/;
    function fetchDoc(url) {
        function attempt(n) {
            // 优先页面内 fetch:站点对"直接请求"(原生桥/curl)会在正文处截断并插反爬提示,
            // 只有页面上下文里的请求带完整特征能拿到全文
            var p = fetch(url, { credentials: 'include', redirect: 'follow' }).then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.text();
            }).then(function (html) {
                if (TRUNC_MARK.test(html.slice(0, 8000))) {
                    // 被截断 → 原生桥再试一次
                    return bridgeFetchHtml(url).catch(function () { return html; });
                }
                return html;
            }).catch(function () {
                // 页面 fetch 失败(CORS/网络) → 原生桥兜底
                return bridgeFetchHtml(url);
            });
            return p.catch(function (e) {
                // 任意错误(429/超时/网络抖动)都退避重试,最多 3 次;
                // 连载站偶发 5xx/连接重置,失败一次就丢章会很可惜
                if (n < 3) {
                    delayBase = Math.min(delayBase * 1.4, 4000);
                    return sleep(2500 * (n + 1)).then(function () { return attempt(n + 1); });
                }
                throw e;
            });
        }
        return attempt(0)
            .then(function (t) { return new DOMParser().parseFromString(t, 'text/html'); });
    }
    function bridgeFetchHtml(url) {
        if (!(window.CalmBridge && typeof window.CalmBridge.fetchHtmlAsync === 'function')) {
            return Promise.reject(new Error('NO_BRIDGE'));
        }
        return bridgeAsync('fetchHtml', url, location.href).then(function (r) {
            r = String(r || '');
            if (r.indexOf('ERR:') === 0) throw new Error(r.slice(4));
            return r;
        });
    }
    // 图片抓取:优先走原生桥(带 Referer,不受 CORS/图床 403 影响)
    // 图床 img3.readpai.com 常见"200 但传输 stall":单图可能耗时 30s 或中途卡死,
    // 因此单图重试 3 次 + 超时 90s;并发由上层队列限制为 3
    function fetchBin(url, attemptNo) {
        attemptNo = attemptNo || 1;
        var p;
        if (window.CalmBridge && typeof window.CalmBridge.fetchBinaryAsync === 'function') {
            p = bridgeAsync('fetchBinary', url, location.href, 90000).then(function (r) {
                r = String(r || '');
                if (r.indexOf('ERR:') === 0) throw new Error(r.slice(4));
                var bin = atob(r);
                var bytes = new Uint8Array(bin.length);
                for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                return bytes;
            });
        } else {
            p = fetch(url, { credentials: 'omit' }).then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
            });
        }
        return p.catch(function (e) {
            if (attemptNo >= 3) throw e;
            // 图床 stall 多为瞬时,间隔递增重试
            return sleep(1500 * attemptNo).then(function () {
                return fetchBin(url, attemptNo + 1);
            });
        });
    }

    /** 简单并发队列:limit 个 worker 依次消费任务列表 */
    function runPool(items, limit, worker) {
        var idx = 0, active = 0, finished = 0;
        return new Promise(function (resolve) {
            if (!items.length) { resolve(); return; }
            function next() {
                if (idx >= items.length && active === 0) { resolve(); return; }
                while (active < limit && idx < items.length) {
                    (function (item) {
                        active++;
                        Promise.resolve()
                            .then(function () { return worker(item); })
                            .catch(function () { /* 单任务失败不影响队列 */ })
                            .then(function () {
                                active--; finished++;
                                if (finished >= items.length) resolve();
                                else next();
                            });
                    })(items[idx++]);
                }
            }
            next();
        });
    }

    // 解析目录页 → {title, author, cover, volumes:[{title, chapters:[{href,title}]}]}
    function parseCatalog(doc) {
        var volumes = [];
        var title = '', author = '', cover = null;
        // 移动版(bilinovel): .catalog-volume > .chapter-bar h3 + .chapter-li.jsChapter a
        var mvols = doc.querySelectorAll('.catalog-volume');
        if (mvols.length) {
            var h1 = doc.querySelector('h1.book-title, h1');
            if (h1) title = h1.textContent.trim();
            var au = doc.querySelector('.book-author');
            if (au) author = au.textContent.trim().replace(/^作者[:：]\s*/, '');
            var cvr = doc.querySelector('.volume-cover-img img');
            if (cvr) cover = cvr.getAttribute('data-src') || cvr.getAttribute('data-original') || cvr.getAttribute('src');
            for (var i = 0; i < mvols.length; i++) {
                var v = { title: '', chapters: [] };
                var bar = mvols[i].querySelector('.chapter-bar h3');
                v.title = bar ? bar.textContent.trim() : ('第' + (i + 1) + '卷');
                var as = mvols[i].querySelectorAll('li.chapter-li.jsChapter a');
                for (var j = 0; j < as.length; j++) {
                    var href = as[j].getAttribute('href');
                    if (href && /\/novel\/\d+\/\d+\.html/.test(href)) {
                        v.chapters.push({ href: new URL(href, location.origin).href, title: as[j].textContent.trim() });
                    }
                }
                if (v.chapters.length) volumes.push(v);
            }
        } else {
            // PC 版(linovelib): #volume-list .volume
            var h1pc = doc.querySelector('h1');
            if (h1pc) title = h1pc.textContent.trim();
            var aupc = doc.querySelector('a[href*="/authorarticle/"]');
            if (aupc) author = aupc.textContent.trim();
            var cvrpc = doc.querySelector('.volume-cover img');
            if (cvrpc) cover = cvrpc.getAttribute('data-original') || cvrpc.getAttribute('src');
            var pvols = doc.querySelectorAll('#volume-list .volume');
            for (var i2 = 0; i2 < pvols.length; i2++) {
                var v2 = { title: '', chapters: [] };
                var h2 = pvols[i2].querySelector('h2.v-line a, h2');
                v2.title = h2 ? h2.textContent.trim() : ('第' + (i2 + 1) + '卷');
                var cas = pvols[i2].querySelectorAll('ul.chapter-list a');
                for (var k = 0; k < cas.length; k++) {
                    var hrf = cas[k].getAttribute('href');
                    if (hrf && /\/novel\/\d+\/\d+\.html/.test(hrf)) {
                        v2.chapters.push({ href: new URL(hrf, location.origin).href, title: cas[k].textContent.trim() });
                    }
                }
                if (v2.chapters.length) volumes.push(v2);
            }
        }
        return { title: title, author: author, cover: cover, volumes: volumes };
    }

    // 章内分页解析：
    // - 移动站(bilinovel):分页器由 JS 生成，原始 HTML 里只有 ReadParams.url_next
    // - 桌面站(linovelib):.mlfy_page 的「下一页」<a>
    // 仅当目标仍是同章 `_n.html` 才视为章内分页；指向下一章则返回 null
    function nextPageFromDoc(doc, base) {
        var scripts = doc.querySelectorAll('script');
        for (var i = 0; i < scripts.length; i++) {
            var t = scripts[i].textContent || '';
            if (t.indexOf('url_next') < 0) continue;
            var m = t.match(/url_next\s*:\s*'([^']+)'/) || t.match(/url_next\s*:\s*"([^"]+)"/);
            if (m && /_\d+\.html(\?|$)/.test(m[1])) return new URL(m[1], base).href;
            break;
        }
        var pager = doc.querySelector('.mlfy_page');
        if (pager) {
            var links = pager.querySelectorAll('a');
            for (var L = 0; L < links.length; L++) {
                if (links[L].textContent.trim().indexOf('下一页') >= 0) {
                    var hrefL = links[L].getAttribute('href') || '';
                    if (/_\d+\.html(\?|$)/.test(hrefL)) return new URL(hrefL, base).href;
                }
            }
        }
        return null;
    }

    var JUNK_RE = /adsbygoogle|window\.|function\s*\(|google_ad|googletag|\(function\(/i;
    function cleanText(t) {
        t = t.replace(/（本章未完[^）]*）/g, '').replace(/请点击下一页[^。]*。?/g, '').trim();
        if (!t || JUNK_RE.test(t) || t.length > 100 && JUNK_RE.test(t.slice(0, 200))) return '';
        return t;
    }

    // 抓一个章节(含章内分页 _2.html) → {title, items:[{t:'p',text}|{t:'img',url}], vip:bool, error}
    function fetchChapter(ch) {
        return fetchDoc(ch.href).then(function (doc) {
            var content = doc.querySelector('#acontent') || doc.querySelector('#TextContent');
            var titleEl = doc.querySelector('#atitle') || doc.querySelector('#mlfy_main_text h1');
            var items = [];
            var vip = /chapterisvip\s*:\s*'1'/.test(doc.documentElement.innerHTML);

            function collect(el) {
                var nodes = el.childNodes;
                for (var i = 0; i < nodes.length; i++) {
                    var n = nodes[i];
                    if (n.nodeType === 3) continue; // 裸文本节点跳过
                    if (n.nodeType !== 1) continue;
                    var tag = n.tagName.toUpperCase();
                    if (tag === 'IMG') {
                        var u = n.getAttribute('data-src') || n.getAttribute('data-original') ||
                            n.getAttribute('src') || '';
                        if (u && u.indexOf('http') === 0) items.push({ t: 'img', url: u });
                        continue;
                    }
                    if (tag === 'SCRIPT' || tag === 'STYLE') continue;
                    // 块级文本段落(嵌套 img 时下钻)
                    var innerImg = n.querySelector ? n.querySelector('img') : null;
                    if (innerImg) { collect(n); continue; }
                    var txt = cleanText(n.textContent.replace(/\u00a0/g, ' '));
                    if (txt) items.push({ t: 'p', text: txt });
                }
            }
            if (content) collect(content);

            // 章内分页：交给 nextPageFromDoc 统一解析
            var next = nextPageFromDoc(doc, ch.href);
            var result = {
                title: (titleEl ? titleEl.textContent.trim() : ch.title),
                items: items, vip: vip, error: null
            };
            if (!content || (!items.length && !vip)) {
                result.error = '正文为空(未登录/VIP/反爬)';
            }
            if (next) {
                return fetchChapterPages(next, result);
            }
            return result;
        });
    }
    // 续抓同章后续分页
    function fetchChapterPages(url, result) {
        // 防死循环:同章分页最多 40 页 + 已访问去重(移动站单页仅数百字)
        result.__seen = result.__seen || {};
        if (result.__seen[url]) return Promise.resolve(result);
        if (result.__pages >= 40) return Promise.resolve(result);
        result.__seen[url] = 1;
        result.__pages = (result.__pages || 1) + 1;
        return fetchDoc(url).then(function (doc) {
            var content = doc.querySelector('#acontent') || doc.querySelector('#TextContent');
            if (content) {
                var nodes = content.childNodes;
                for (var i = 0; i < nodes.length; i++) {
                    var n = nodes[i];
                    if (n.nodeType !== 1) continue;
                    var tag = n.tagName.toUpperCase();
                    if (tag === 'IMG') {
                        var u = n.getAttribute('data-src') || n.getAttribute('src') || '';
                        if (u && u.indexOf('http') === 0) result.items.push({ t: 'img', url: u });
                        continue;
                    }
                    if (tag === 'SCRIPT' || tag === 'STYLE') continue;
                    var txt = cleanText(n.textContent.replace(/\u00a0/g, ' '));
                    if (txt) result.items.push({ t: 'p', text: txt });
                }
            }
            var next = nextPageFromDoc(doc, url);
            if (next) return fetchChapterPages(next, result);
            return result;
        });
    }

    // ============ ZIP(store 模式)+ EPUB 打包 ============
    var CRC_TABLE = (function () {
        var t = new Uint32Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            t[n] = c >>> 0;
        }
        return t;
    })();
    function crc32(bytes) {
        var c = 0xFFFFFFFF;
        for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }
    function strBytes(s) { return new TextEncoder().encode(s); }
    // 二进制字符串(每个 char 一字节)→ 字节。TextEncoder 会把 >127 的 char 按 UTF-8 展开,不能用
    function strBin(s) {
        var u = new Uint8Array(s.length);
        for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xFF;
        return u;
    }
    function b64ToU8(b64) {
        var bin = atob(b64), u = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        return u;
    }
    /**
     * 流式 base64 拼接。entries: {u8:Uint8Array} | {bin:二进制字符串} | {b64:base64字符串(可带 padding)}。
     * 各段单独编码时结尾会带 '=' padding,直接字符串相接会让解码器遇 padding 停止,
     * 必须按字节对齐:凑满 3 字节组才编码输出,余数跨段携带,只有最后一段允许 padding。
     */
    function b64Join(entries) {
        var rem = new Uint8Array(0), out = [];
        function flush(bytes) {
            var total = rem.length + bytes.length;
            if (total < 3) {
                var m0 = new Uint8Array(total); m0.set(rem); m0.set(bytes, rem.length);
                rem = m0; return;
            }
            var full = total - (total % 3);
            var buf = new Uint8Array(full);
            buf.set(rem, 0);
            var take = full - rem.length;
            buf.set(bytes.subarray(0, take), rem.length);
            out.push(bytesToBase64(buf));
            rem = new Uint8Array(bytes.length - take);
            rem.set(bytes.subarray(take));
        }
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            flush(e.u8 || (e.b64 !== undefined ? b64ToU8(e.b64) : strBin(e.bin)));
        }
        if (rem.length) out.push(bytesToBase64(rem));
        return out.join('');
    }
    // files: [{name, data(Uint8Array) | b64(base64), crc?}] —— mimetype 必须第一个且 STORE
    // 输出 base64:b64Join 流式拼接,各文件分块转 base64 后字节对齐相接,
    // 省掉一次整包字节拼接,大文件(近百 MB 的画集)能少占一半内存
    function buildZip(files) {
        var entries = [], centrals = [], offset = 0, cdSize = 0;
        // 固定 DOS 时间(2020-01-01 00:00)
        var dosTime = 0, dosDate = ((2020 - 1980) << 9) | (1 << 5) | 1;
        for (var i = 0; i < files.length; i++) {
            var nameB = strBytes(files[i].name), data = files[i].data, dataLen = files[i].b64 !== undefined ? b64LenOf(files[i].b64) : data.length;
            var crc = files[i].crc != null ? files[i].crc : crc32(files[i].b64 !== undefined ? b64ToU8(files[i].b64) : data);
            var lh = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true);
            lh.setUint16(4, 20, true);        // version needed
            lh.setUint16(6, 0x0800, true);    // UTF-8 名字
            lh.setUint16(8, 0, true);         // method: STORE
            lh.setUint16(10, dosTime, true);
            lh.setUint16(12, dosDate, true);
            lh.setUint32(14, crc, true);
            lh.setUint32(18, dataLen, true);
            lh.setUint32(22, dataLen, true);
            lh.setUint16(26, nameB.length, true);
            lh.setUint16(28, 0, true);
            entries.push({ bin: binStr(new Uint8Array(lh.buffer)) }, { bin: binStr(nameB) }, files[i].b64 !== undefined ? { b64: files[i].b64 } : { u8: data });

            var ch = new DataView(new ArrayBuffer(46));
            ch.setUint32(0, 0x02014b50, true);
            ch.setUint16(4, 20, true);
            ch.setUint16(6, 20, true);
            ch.setUint16(8, 0x0800, true);
            ch.setUint16(10, 0, true);
            ch.setUint16(12, dosTime, true);
            ch.setUint16(14, dosDate, true);
            ch.setUint32(16, crc, true);
            ch.setUint32(20, dataLen, true);
            ch.setUint32(24, dataLen, true);
            ch.setUint16(28, nameB.length, true);
            // 30-42: extra/comment/disk/attr 均为 0
            ch.setUint32(42, offset, true);   // 本地头偏移
            // central directory 必须集中在所有本地条目之后,不能与本地数据交错
            centrals.push({ bin: binStr(new Uint8Array(ch.buffer)) }, { bin: binStr(nameB) });

            offset += 30 + nameB.length + dataLen;
            cdSize += 46 + nameB.length;
        }
        var eocd = new DataView(new ArrayBuffer(22));
        eocd.setUint32(0, 0x06054b50, true);
        eocd.setUint16(8, files.length, true);
        eocd.setUint16(10, files.length, true);
        eocd.setUint32(12, cdSize, true);
        eocd.setUint32(16, offset, true);
        entries.push.apply(entries, centrals);
        entries.push({ bin: binStr(new Uint8Array(eocd.buffer)) });
        return b64Join(entries);
    }
    function binStr(u8) {
        var s = '';
        for (var i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        return s;
    }
    function b64LenOf(b64) { return b64.length / 4 * 3 - (b64.match(/=+$/) || [''])[0].length; }
    function bytesToBase64(bytes) {
        var s = '', chunk = 0x8000;
        for (var i = 0; i < bytes.length; i += chunk) {
            s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(s);
    }

    function extOf(url) {
        var m = String(url).split('?')[0].match(/\.(\w{2,5})$/);
        return m ? m[1].toLowerCase() : 'jpg';
    }

    /**
     * 生成 EPUB。
     * book: {title, author, cover}
     * sections: [{volTitle, chapters:[{title, items:[...], error}]}]
     * imgMap: url → {data:Uint8Array, ext}
     */
    function buildEpub(book, sections, imgMap) {
        var files = [];
        files.push({ name: 'mimetype', data: strBytes('application/epub+zip') });
        files.push({
            name: 'META-INF/container.xml',
            data: strBytes('<?xml version="1.0" encoding="UTF-8"?>' +
                '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
                '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
                '</container>')
        });
        // 图片文件
        var imgPaths = {};
        var idx = 0;
        for (var url in imgMap) {
            idx++;
            var p = 'OEBPS/images/img' + idx + '.' + imgMap[url].ext;
            imgPaths[url] = p;
            files.push({ name: p, data: imgMap[url].data });
        }
        // 章节文件
        var spine = [], manifest = [], navLi = [];
        var chapN = 0;
        for (var s = 0; s < sections.length; s++) {
            var vol = sections[s];
            var volLis = [];
            for (var c = 0; c < vol.chapters.length; c++) {
                var ch = vol.chapters[c];
                chapN++;
                var fn = 'text/c' + String(chapN).padStart(4, '0') + '.xhtml';
                var body = '', imgCount = 0;
                for (var it = 0; it < ch.items.length; it++) {
                    var item = ch.items[it];
                    if (item.t === 'img') {
                        var ip = imgPaths[item.url];
                        if (ip) { body += '<div class="ill"><img src="../' + ip + '" alt="插图"/></div>'; imgCount++; }
                    } else {
                        body += '<p>' + esc(item.text) + '</p>';
                    }
                }
                var head = (c === 0 ? '<h2 class="vol">' + esc(vol.volTitle) + '</h2>' : '');
                var html = '<?xml version="1.0" encoding="UTF-8"?>' +
                    '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
                    '<head><title>' + esc(ch.title) + '</title><link rel="stylesheet" type="text/css" href="../style.css"/></head>' +
                    '<body>' + head + '<h1>' + esc(ch.title) + '</h1>' + body + '</body></html>';
                files.push({ name: 'OEBPS/' + fn, data: strBytes(html) });
                manifest.push('<item id="c' + chapN + '" href="' + fn + '" media-type="application/xhtml+xml"/>');
                spine.push('<itemref idref="c' + chapN + '"/>');
                volLis.push('<li><a href="' + fn + '">' + esc(ch.title) + '</a></li>');
            }
            if (volLis.length) {
                navLi.push('<li><span>' + esc(vol.volTitle) + '</span><ol>' + volLis.join('') + '</ol></li>');
            }
        }
        // 封面
        var coverId = '';
        if (book.cover && imgPaths[book.cover]) {
            coverId = 'cover-img';
            manifest.push('<item id="cover-img" href="' + imgPaths[book.cover].replace('OEBPS/', '') + '" media-type="image/' + (imgMap[book.cover].ext === 'png' ? 'png' : 'jpeg') + '" properties="cover-image"/>');
        }
        // nav.xhtml(EPUB3 目录)
        files.push({
            name: 'OEBPS/nav.xhtml',
            data: strBytes('<?xml version="1.0" encoding="UTF-8"?>' +
                '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
                '<head><title>目录</title></head><body><nav epub:type="toc" id="toc"><h1>目录</h1><ol>' +
                navLi.join('') + '</ol></nav></body></html>')
        });
        manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
        manifest.push('<item id="css" href="style.css" media-type="text/css"/>');
        files.push({
            name: 'OEBPS/style.css',
            data: strBytes('body{line-height:1.8;font-family:serif;margin:0 4%;}h1{font-size:1.2em;margin:1.2em 0 0.8em;}h2.vol{font-size:1.05em;color:#666;border-bottom:1px solid #ccc;margin-top:2em;}p{text-indent:2em;margin:0.4em 0;}div.ill{text-align:center;margin:1em 0;}div.ill img{max-width:100%;}')
        });
        // toc.ncx(EPUB2 兼容)
        var navPoints = [];
        var n2 = 0;
        for (var s3 = 0; s3 < sections.length; s3++) {
            for (var c3 = 0; c3 < sections[s3].chapters.length; c3++) {
                n2++;
                navPoints.push('<navPoint id="n' + n2 + '" playOrder="' + n2 + '"><navLabel><text>' +
                    esc(sections[s3].chapters[c3].title) + '</text></navLabel>' +
                    '<content src="text/c' + String(n2).padStart(4, '0') + '.xhtml"/></navPoint>');
            }
        }
        files.push({
            name: 'OEBPS/toc.ncx',
            data: strBytes('<?xml version="1.0" encoding="UTF-8"?>' +
                '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">' +
                '<head><meta name="dtb:uid" content="urn:uuid:calm-' + BOOK_ID + '"/></head>' +
                '<docTitle><text>' + esc(book.title) + '</text></docTitle>' +
                '<navMap>' + navPoints.join('') + '</navMap></ncx>')
        });
        manifest.push('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>');
        // content.opf
        files.push({
            name: 'OEBPS/content.opf',
            data: strBytes('<?xml version="1.0" encoding="UTF-8"?>' +
                '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bid" xml:lang="zh-CN">' +
                '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
                '<dc:identifier id="bid">urn:uuid:calm-' + BOOK_ID + '</dc:identifier>' +
                '<dc:title>' + esc(book.title) + '</dc:title>' +
                '<dc:creator>' + esc(book.author || '佚名') + '</dc:creator>' +
                '<dc:language>zh-CN</dc:language>' +
                (coverId ? '<meta name="cover" content="' + coverId + '"/>' : '') +
                '</metadata>' +
                '<manifest>' + manifest.join('') + '</manifest>' +
                '<spine toc="ncx">' + spine.join('') + '</spine>' +
                '</package>')
        });
        return buildZip(files);
    }

    // ============ TXT 打包 ============
    function buildTxt(book, sections) {
        var out = book.title + '\n' + (book.author ? '作者:' + book.author + '\n' : '') +
            '\n来源:轻小说文库\n\n';
        for (var s = 0; s < sections.length; s++) {
            out += '\n\n' + sections[s].volTitle + '\n\n';
            for (var c = 0; c < sections[s].chapters.length; c++) {
                var ch = sections[s].chapters[c];
                out += ch.title + '\n\n';
                for (var i = 0; i < ch.items.length; i++) {
                    if (ch.items[i].t === 'p') out += ch.items[i].text + '\n';
                }
                out += '\n';
            }
        }
        return new TextEncoder().encode(out);
    }

    // ============ 落盘 ============
    function saveFile(name, mime, bytes) { return saveB64(name, mime, bytesToBase64(bytes)); }
    function saveB64(name, mime, b64) {
        var B = window.CalmBridge;
        // 分块保存优先:大文件(上百 MB 画集)整包 base64 会让桥端 Base64.decode OOM
        // (实测 127MB base64 在 200MB 堆上限必崩)。按 4 字符对齐切 8MB 块逐块传。
        if (B && typeof B.saveFileChunkAsync === 'function' && b64.length > 1 << 22) {
            var CHUNK = 8 << 20;                    // 8MB 的 base64/块
            CHUNK -= CHUNK % 4;                     // 4 字符对齐(padding 只在末块)
            var total = Math.ceil(b64.length / CHUNK);
            var seq = Promise.resolve();
            for (var ci = 0; ci < total; ci++) {
                (function (i) {
                    seq = seq.then(function () {
                        return bridgeCallAsync('saveFileChunk',
                            [name, mime, b64.slice(i * CHUNK, (i + 1) * CHUNK), i, i === total - 1], 120000)
                            .then(function (payload) {
                                if (payload !== 'ok') { toast('保存失败:' + payload); return false; }
                                if (i === total - 1) { toast('已保存:Download/文档/' + name); return true; }
                            });
                    });
                })(ci);
            }
            return seq.catch(function (e) { toast('保存失败:' + e.message); return false; });
        }
        // 优先异步桥(大文件不阻塞页面)
        if (B && typeof B.saveFileAsync === 'function') {
            return bridgeCallAsync('saveFile', [name, mime, b64], 120000).then(function (payload) {
                if (payload === 'ok') { toast('已保存:Download/文档/' + name); return true; }
                toast('保存失败:' + payload);
                return false;
            }).catch(function (e) {
                toast('保存失败:' + e.message);
                return false;
            });
        }
        if (B && B.saveFile) {
            var r = B.saveFile(name, mime, b64);
            if (r === 'ok') { toast('已保存:Download/文档/' + name); return Promise.resolve(true); }
            toast('保存失败:' + r);
            return Promise.resolve(false);
        }
        // 桌面浏览器兜底:Blob 下载
        var bin = atob(b64), bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        var blob = new Blob([bytes], { type: mime });
        try { window.__CALM_LAST_SAVE = { name: name, mime: mime, blob: blob }; } catch (e) {} // 调试引用,便于自动化测试取回产物
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
        return Promise.resolve(true);
    }

    // ============ ArtSee 艺视设定集(artsee.cc)漫画下载 ============
    // 站点是 Nuxt SSR:HTML 里只有前十几张图,完整清单在 /api/collections/{id} 的 data.images
    // (带签名的图床直链)。图床 qc.artsee.cc 允许 artsee.cc 跨域且不校验 Referer,
    // 页面内 fetch 即可取图;失败再走原生桥。输出 ZIP(原格式图片,按页码命名)或 PDF。
    function artseeMain() {
        var M = location.pathname.match(/^\/collection\/(\d+)/);
        if (!M) return;
        var CID = M[1];
        var IMG_CONCURRENCY = 4;

        function withTimeout(p, ms) {
            return new Promise(function (resolve, reject) {
                var t = setTimeout(function () { reject(new Error('超时')); }, ms);
                p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
            });
        }
        function b64ToBytes(b64) {
            var bin = atob(b64), bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return bytes;
        }

        // 取设定集清单:{title, count, images:[{image_url, order}]}(按页码升序)
        function loadCollection() {
            var url = location.origin + '/api/collections/' + CID;
            return fetch(url, { credentials: 'include' }).then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            }).catch(function () {
                return bridgeFetchHtml(url).then(JSON.parse);
            }).then(function (j) {
                var d = j && j.data, imgs = d && d.images;
                if (!imgs || !imgs.length) throw new Error('图片列表为空(页面结构变化?)');
                imgs = imgs.slice().sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
                return { title: d.name || document.title, count: d.image_count || imgs.length, images: imgs };
            });
        }

        // 取一页图片 → Uint8Array;页面 fetch 失败 → 原生桥 → 退避重试(共 3 轮)
        function fetchImage(url, attempt) {
            attempt = attempt || 1;
            var viaPage = function () {
                return withTimeout(fetch(url, { credentials: 'omit' }).then(function (r) {
                    if (!r.ok) throw new Error('HTTP ' + r.status);
                    return r.arrayBuffer();
                }).then(function (buf) { return new Uint8Array(buf); }), 60000);
            };
            var viaBridge = function () {
                return bridgeAsync('fetchBinary', url, location.href, 90000).then(function (r) {
                    r = String(r || '');
                    if (r.indexOf('ERR:') === 0) throw new Error(r.slice(4));
                    return b64ToBytes(r);
                });
            };
            return viaPage().catch(viaBridge).catch(function (e) {
                if (attempt >= 3) throw e;
                return sleep(1500 * attempt).then(function () { return fetchImage(url, attempt + 1); });
            });
        }

        // ---- 图片识别:按文件头判格式、读尺寸(PDF 页面需要宽高) ----
        function sniffImage(b) {
            if (b.length < 16) throw new Error('文件过小');
            if (b[0] === 0xFF && b[1] === 0xD8) { var j = jpegSize(b, 0) || {}; return { ext: 'jpg', w: j.w, h: j.h, comp: j.comp }; }
            if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return { ext: 'png', w: pngSize(b).w, h: pngSize(b).h };
            if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
                { var v = webpSize(b) || {}; return { ext: 'webp', w: v.w, h: v.h }; }
            throw new Error('返回内容不是图片');
        }
        function jpegSize(b, i) {
            i += 2;
            while (i + 9 < b.length) {
                if (b[i] !== 0xFF) { i++; continue; }
                var m = b[i + 1];
                if (m === 0xFF) { i++; continue; }
                if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
                var len = (b[i + 2] << 8) | b[i + 3];
                if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC)
                    return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8], comp: b[i + 9] };
                i += 2 + len;
            }
            return null;
        }
        function pngSize(b) {
            return { w: (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19], h: (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23] };
        }
        function webpSize(b) {
            var fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
            if (fourcc === 'VP8X') return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
            if (fourcc === 'VP8L') {
                var bits = b[29] | (b[30] << 8) | (b[31] << 16) | (b[32] << 24);
                return { w: (bits & 0x3FFF) + 1, h: ((bits >>> 14) & 0x3FFF) + 1 };
            }
            if (fourcc === 'VP8 ') return { w: (b[26] | (b[27] << 8)) & 0x3FFF, h: (b[28] | (b[29] << 8)) & 0x3FFF };
            return null;
        }

        // 非 JPEG 页转 JPEG(PDF 不能内嵌 webp/png):canvas 解码重编码,最长边限 4096 控内存
        function toJpeg(bytes, type) {
            return new Promise(function (resolve, reject) {
                var blob = new Blob([bytes], { type: 'image/' + type });
                function draw(src, w, h) {
                    var k = Math.min(1, 4096 / Math.max(w, h));
                    var cv = document.createElement('canvas');
                    cv.width = Math.round(w * k); cv.height = Math.round(h * k);
                    try {
                        var ctx = cv.getContext('2d');
                        ctx.fillStyle = '#fff';
                        ctx.fillRect(0, 0, cv.width, cv.height);
                        ctx.drawImage(src, 0, 0, cv.width, cv.height);
                    } catch (e) { reject(e); return; }
                    cv.toBlob(function (out) {
                        if (!out) { reject(new Error('canvas 编码失败')); return; }
                        out.arrayBuffer().then(function (buf) { resolve(new Uint8Array(buf)); }, reject);
                    }, 'image/jpeg', 0.92);
                }
                function viaImage() {
                    var u = URL.createObjectURL(blob), im = new Image();
                    im.onload = function () { URL.revokeObjectURL(u); draw(im, im.naturalWidth, im.naturalHeight); };
                    im.onerror = function () { URL.revokeObjectURL(u); reject(new Error('图片解码失败')); };
                    im.src = u;
                }
                if (typeof createImageBitmap === 'function') {
                    createImageBitmap(blob).then(function (bmp) { draw(bmp, bmp.width, bmp.height); }, viaImage);
                } else viaImage();
            });
        }

        // ---- 打包:全程只拼 base64(每段长度恒为 4 的倍数),不在 JS 里拼整本字节 ----
        // pages: [{b64, ext, crc, size, w, h, comp}]
        function buildZipB64(pages, pad) {
            var files = [];
            pages.forEach(function (pg, i) {
                files.push({ name: String(i + 1).padStart(pad, '0') + '.' + pg.ext, data: new Uint8Array(pg.size), crc: pg.crc, b64: pg.b64 });
            });
            return buildZip(files);
        }
        function pdfText(s) {
            var h = 'FEFF';
            for (var i = 0; i < s.length; i++) h += (s.charCodeAt(i) + 0x10000).toString(16).slice(1);
            return '<' + h + '>';
        }
        function num(v) { return String(Math.round(v * 100) / 100); }
        function buildPdfB64(pages, title) {
            var entries = [], xref = {}, offset = 0, n = pages.length;
            function text(s) { entries.push({ bin: s }); offset += s.length; }
            function obj(k, body) { xref[k] = offset; text(k + ' 0 obj\n' + body + '\nendobj\n'); }
            function num(v) { return String(Math.round(v * 100) / 100); }
            text('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n');
            var kids = [], i;
            for (i = 0; i < n; i++) kids.push((3 + 3 * i) + ' 0 R');
            obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
            obj(2, '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + n + ' >>');
            for (i = 0; i < n; i++) {
                var pg = pages[i], base = 3 + 3 * i;
                var k = Math.min(595 / pg.w, 842 / pg.h);
                var cs = pg.comp === 1 ? '/DeviceGray' : pg.comp === 4 ? '/DeviceCMYK' : '/DeviceRGB';
                obj(base, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + num(pg.w * k) + ' ' + num(pg.h * k) + ']' +
                    ' /Resources << /XObject << /Im0 ' + (base + 1) + ' 0 R >> >> /Contents ' + (base + 2) + ' 0 R >>');
                xref[base + 1] = offset;
                text((base + 1) + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + pg.w + ' /Height ' + pg.h +
                    ' /ColorSpace ' + cs + ' /BitsPerComponent 8 /Filter /DCTDecode /Length ' + pg.size + ' >>\nstream\n');
                entries.push({ b64: pg.b64 }); offset += pg.size;
                text('\nendstream\nendobj\n');
                var csq = 'q ' + num(pg.w * k) + ' 0 0 ' + num(pg.h * k) + ' 0 0 cm /Im0 Do Q';
                obj(base + 2, '<< /Length ' + csq.length + ' >>\nstream\n' + csq + '\nendstream');
            }
            var info = 3 + 3 * n;
            obj(info, '<< /Title ' + pdfText(title) + ' /Producer (Calm) >>');
            var start = offset;
            text('xref\n0 ' + (info + 1) + '\n0000000000 65535 f \n');
            for (i = 1; i <= info; i++) text(String(xref[i]).padStart(10, '0') + ' 00000 n \n');
            text('trailer\n<< /Size ' + (info + 1) + ' /Root 1 0 R /Info ' + info + ' 0 R >>\nstartxref\n' + start + '\n%%EOF');
            return b64Join(entries);
        }

        // ---- UI ----
        var ball = document.createElement('div');
        ball.id = 'cndl-ball';
        ball.textContent = '漫';
        ball.title = '漫画下载';
        ball.style.cssText = 'position:fixed;right:14px;bottom:120px;width:44px;height:44px;border-radius:50%;' +
            'background:#1e88e5;color:#fff;font-size:20px;line-height:44px;text-align:center;z-index:2147483000;' +
            'box-shadow:0 2px 8px rgba(0,0,0,.35);user-select:none;cursor:pointer;font-family:sans-serif;';
        document.body.appendChild(ball);

        var panel = null, meta = null, running = false, abortFlag = false;
        ball.addEventListener('click', function () {
            if (panel) { panel.style.display = panel.style.display === 'none' ? 'block' : 'none'; return; }
            panel = buildPanel();
            document.body.appendChild(panel);
            loadCollection().then(function (m) {
                meta = m;
                var info = document.getElementById('as-info'), to = document.getElementById('as-to');
                if (!info) return;
                info.innerHTML = '<b>' + esc(m.title) + '</b><br>共 ' + m.images.length + ' 页';
                if (to) to.value = m.images.length;
            }).catch(function (e) {
                var info = document.getElementById('as-info');
                if (info) info.textContent = '清单获取失败:' + e.message;
            });
        });

        function buildPanel() {
            var d = document.createElement('div');
            d.style.cssText = 'position:fixed;right:14px;bottom:180px;width:290px;max-height:70vh;overflow:auto;' +
                'background:#fff;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.3);z-index:2147483001;' +
                'padding:12px;font-family:sans-serif;font-size:13px;color:#222;';
            d.innerHTML =
                '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
                '<b style="font-size:14px;">漫画下载</b>' +
                '<span data-x style="cursor:pointer;color:#999;padding:2px 6px;">✕</span></div>' +
                '<div id="as-info" style="color:#666;margin-bottom:6px;">正在读取图片清单…</div>' +
                '<div style="margin-bottom:8px;">格式:' +
                '<label><input type="radio" name="as-fmt" value="zip" checked>ZIP 图片包</label>' +
                '<label style="margin-left:10px;"><input type="radio" name="as-fmt" value="pdf">PDF</label></div>' +
                '<div style="margin-bottom:8px;">页码 <input id="as-from" type="number" min="1" value="1" style="width:56px;"> – ' +
                '<input id="as-to" type="number" min="1" style="width:56px;"></div>' +
                '<div style="display:flex;gap:8px;">' +
                '<button id="as-stop" style="flex:1;padding:6px 0;border:1px solid #ddd;background:#f5f5f5;border-radius:6px;cursor:pointer;">停止</button>' +
                '<button id="as-go" style="flex:2;padding:6px 0;border:none;background:#1e88e5;color:#fff;border-radius:6px;cursor:pointer;">开始下载</button></div>' +
                '<pre id="cndl-log" style="margin-top:8px;max-height:18vh;overflow:auto;background:#f7f7f7;border-radius:6px;padding:6px;font-size:11px;white-space:pre-wrap;display:none;"></pre>';
            d.querySelector('[data-x]').onclick = function () { d.style.display = 'none'; };
            d.querySelector('#as-go').onclick = startDownload;
            d.querySelector('#as-stop').onclick = function () { abortFlag = true; log('正在停止…'); };
            return d;
        }

        function clampInt(v, lo, hi, dflt) {
            v = parseInt(v, 10);
            return isNaN(v) ? dflt : Math.min(hi, Math.max(lo, v));
        }
        function startDownload() {
            if (running || !meta) return;
            var fmt = (document.querySelector('input[name=as-fmt]:checked') || {}).value || 'zip';
            var total = meta.images.length;
            var from = clampInt(document.getElementById('as-from').value, 1, total, 1);
            var to = clampInt(document.getElementById('as-to').value, from, total, total);
            var list = meta.images.slice(from - 1, to);
            var pad = String(total).length;
            running = true; abortFlag = false;
            var logEl = document.getElementById('cndl-log'), info = document.getElementById('as-info');
            if (logEl) { logEl.style.display = 'block'; logEl.textContent = ''; }
            log('开始:第 ' + from + '–' + to + ' 页,共 ' + list.length + ' 页 → ' + fmt.toUpperCase());

            // out[i] = {b64, ext, crc, size, w, h, comp};失败页为 null
            var out = [], ok = 0, failed = [];
            list.forEach(function (im, i) { im._i = i; });
            function worker(im) {
                if (abortFlag) return Promise.resolve();
                return fetchImage(im.image_url).then(function (bytes) {
                    var s = sniffImage(bytes);
                    out[im._i] = { b64: bytesToBase64(bytes), ext: s.ext, size: bytes.length, crc: crc32(bytes), w: s.w, h: s.h, comp: s.comp };
                    ok++;
                }).catch(function (e) {
                    failed.push(from + im._i);
                    log('✗ 第 ' + (from + im._i) + ' 页:' + e.message);
                }).then(function () {
                    if (info) info.textContent = '已下载 ' + (ok + failed.length) + '/' + list.length + ' · 失败 ' + failed.length;
                });
            }
            function packFail(e) {
                log('打包失败:' + e.message);
                toast('打包失败:' + e.message);
                running = false;
            }
            runPool(list, IMG_CONCURRENCY, worker).then(function () {
                if (abortFlag) { log('已中止'); running = false; return; }
                var pages = [];
                for (var i = 0; i < list.length; i++) if (out[i]) pages.push(out[i]);
                log('抓取完成:成功 ' + ok + '/' + list.length + (failed.length ? ',失败页 ' + failed.join(',') : ''));
                if (!pages.length) { toast('没有成功下载的页'); running = false; return; }
                var name = safeName(meta.title) + '.' + fmt;
                if (fmt === 'zip') {
                    saveB64(name, 'application/zip', buildZipB64(pages, pad)).then(function () { running = false; });
                    return;
                }
                // PDF:非 JPEG 页逐张转码(串行,控内存)
                var chain = Promise.resolve();
                pages.forEach(function (pg, i) {
                    chain = chain.then(function () {
                        if (pg.ext === 'jpg') return;
                        return toJpeg(b64ToBytes(pg.b64), pg.ext).then(function (bytes) {
                            var s = sniffImage(bytes);
                            pages[i] = { b64: bytesToBase64(bytes), ext: 'jpg', size: bytes.length, w: s.w, h: s.h };
                            log('转码 PDF 页 ' + (i + 1) + '/' + pages.length + '(' + pg.ext + ' → jpg)');
                        });
                    });
                });
                chain.then(function () {
                    if (pages.some(function (pg) { return !pg.w || !pg.h; })) throw new Error('有页面读不到图片尺寸');
                    return saveB64(name, 'application/pdf', buildPdfB64(pages, meta.title)).then(function () { running = false; });
                }).catch(packFail);
            });
        }

        window.__CNDL_DEBUG_ARTSEE = { loadCollection: loadCollection, fetchImage: fetchImage, buildZipB64: buildZipB64, buildPdfB64: buildPdfB64, sniffImage: sniffImage, toJpeg: toJpeg, crc32: crc32 };
    }

    // ============ UI(轻小说文库) ============
    if (IS_ARTSEE) {
        artseeMain();
        return;
    }
    var ball = document.createElement('div');

    ball.id = 'cndl-ball';
    ball.textContent = '书';
    ball.title = '小说/漫画下载';
    ball.style.cssText = 'position:fixed;right:14px;bottom:120px;width:44px;height:44px;border-radius:50%;' +
        'background:#1e88e5;color:#fff;font-size:20px;line-height:44px;text-align:center;z-index:2147483000;' +
        'box-shadow:0 2px 8px rgba(0,0,0,.35);user-select:none;cursor:pointer;font-family:sans-serif;';
    document.body.appendChild(ball);

    var panel = null, catalog = null, running = false, abortFlag = false;

    ball.addEventListener('click', function () {
        if (panel) { panel.style.display = panel.style.display === 'none' ? 'block' : 'none'; return; }
        panel = buildPanel();
        document.body.appendChild(panel);
        loadCatalog();
    });

    function buildPanel() {
        var d = document.createElement('div');
        d.id = 'cndl-panel';
        d.style.cssText = 'position:fixed;right:14px;bottom:180px;width:300px;max-height:70vh;overflow:auto;' +
            'background:#fff;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.3);z-index:2147483001;' +
            'padding:12px;font-family:sans-serif;font-size:13px;color:#222;';
        d.innerHTML =
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
            '<b style="font-size:14px;">小说/漫画下载</b>' +
            '<span id="cndl-close" style="cursor:pointer;color:#999;padding:2px 6px;">✕</span></div>' +
            '<div id="cndl-info" style="color:#666;margin-bottom:6px;">正在读取目录…</div>' +
            '<div id="cndl-vols" style="max-height:34vh;overflow:auto;border:1px solid #eee;border-radius:6px;padding:4px 8px;margin-bottom:8px;"></div>' +
            '<div style="margin-bottom:8px;">格式:' +
            '<label><input type="radio" name="cndl-fmt" value="epub" checked>EPUB</label>' +
            '<label style="margin-left:10px;"><input type="radio" name="cndl-fmt" value="txt">TXT</label></div>' +
            '<div style="display:flex;gap:8px;">' +
            '<button id="cndl-all" style="flex:1;padding:6px 0;border:1px solid #ddd;background:#f5f5f5;border-radius:6px;cursor:pointer;">全选/反选</button>' +
            '<button id="cndl-go" style="flex:2;padding:6px 0;border:none;background:#1e88e5;color:#fff;border-radius:6px;cursor:pointer;">开始下载</button></div>' +
            '<pre id="cndl-log" style="margin-top:8px;max-height:18vh;overflow:auto;background:#f7f7f7;border-radius:6px;padding:6px;font-size:11px;white-space:pre-wrap;display:none;"></pre>';
        d.querySelector('#cndl-close').onclick = function () { d.style.display = 'none'; };
        d.querySelector('#cndl-all').onclick = function () {
            var cks = d.querySelectorAll('#cndl-vols input[type=checkbox]');
            var anyOff = Array.prototype.some.call(cks, function (c) { return !c.checked; });
            cks.forEach ? cks.forEach(function (c) { c.checked = anyOff; }) :
                Array.prototype.forEach.call(cks, function (c) { c.checked = anyOff; });
        };
        d.querySelector('#cndl-go').onclick = startDownload;
        return d;
    }

    function loadCatalog() {
        fetchDoc(location.origin + '/novel/' + BOOK_ID + '/catalog').then(function (doc) {
            catalog = parseCatalog(doc);
            var info = document.getElementById('cndl-info');
            var volBox = document.getElementById('cndl-vols');
            if (!info || !volBox) return;
            if (!catalog.volumes.length) {
                info.textContent = '目录解析失败(页面结构变化?)';
                return;
            }
            var total = 0;
            catalog.volumes.forEach(function (v) { total += v.chapters.length; });
            info.innerHTML = '<b>' + esc(catalog.title) + '</b><br>' + esc(catalog.author || '') +
                ' · ' + catalog.volumes.length + '卷 ' + total + '章';
            var html = '';
            catalog.volumes.forEach(function (v, i) {
                html += '<label style="display:block;margin:3px 0;"><input type="checkbox" data-vol="' + i + '" checked> ' +
                    esc(v.title) + ' <span style="color:#999">(' + v.chapters.length + ')</span></label>';
            });
            volBox.innerHTML = html;
        }).catch(function (e) {
            var info = document.getElementById('cndl-info');
            if (info) info.textContent = '目录获取失败:' + e.message;
        });
    }

    function startDownload() {
        if (running || !catalog) return;
        var fmt = (document.querySelector('input[name=cndl-fmt]:checked') || {}).value || 'epub';
        var checked = Array.prototype.filter.call(
            document.querySelectorAll('#cndl-vols input[type=checkbox]'),
            function (c) { return c.checked; }
        ).map(function (c) { return parseInt(c.getAttribute('data-vol'), 10); });
        if (!checked.length) { toast('请至少勾选一卷'); return; }
        running = true; abortFlag = false;
        document.getElementById('cndl-log').style.display = 'block';
        var logEl = document.getElementById('cndl-log'); if (logEl) logEl.textContent = '';

        var sections = [], allChapters = [];
        checked.forEach(function (vi) {
            var vol = { volTitle: catalog.volumes[vi].title, chapters: [] };
            catalog.volumes[vi].chapters.forEach(function (ch) { vol.chapters.push(ch); allChapters.push(ch); });
            sections.push(vol);
        });
        var imgMap = {};
        var imgQueue = [];          // 待抓图片 URL(去重后统一调度)
        var imgFailed = [];         // 首轮失败 URL,收尾前再试一轮
        var done = 0, failed = 0, imgOk = 0, imgFail = 0;
        var outSections = null;
        // 图床易 stall:限 3 并发,避免把链路压垮导致大面积超时
        var IMG_CONCURRENCY = 3;

        log('开始:共 ' + allChapters.length + ' 章,格式 ' + fmt.toUpperCase());

        var chain = Promise.resolve();
        allChapters.forEach(function (ch) {
            chain = chain.then(function () {
                if (abortFlag) return;
                return fetchChapter(ch).then(function (r) {
                    done++;
                    ch.result = r;
                    if (r.error) { failed++; log('✗ ' + ch.title + ':' + r.error); }
                    else log(done + '/' + allChapters.length + ' ' + ch.title);
                    // 收集图片 URL(EPUB 才需要);实际下载在全部章节抓完后统一跑,
                    // 避免每章结束就并发放量冲击图床
                    if (fmt === 'epub' && !r.error) {
                        r.items.forEach(function (item) {
                            if (item.t === 'img' && item.url && !(item.url in imgMap)) {
                                imgMap[item.url] = null;
                                imgQueue.push(item.url);
                            }
                        });
                    }
                }).catch(function (e) {
                    failed++; done++;
                    log('✗ ' + ch.title + ':' + e.message);
                }).then(function () { return sleep(delayBase + Math.random() * 400); });
            });
        });

        // 图片阶段:限量并发 + 失败重试一轮 + 进度日志
        function downloadImages() {
            if (fmt !== 'epub' || !imgQueue.length) return Promise.resolve();
            log('开始抓插图:共 ' + imgQueue.length + ' 张(并发 ' + IMG_CONCURRENCY + ',图床慢属正常)');
            var finished = 0;
            function one(url) {
                return fetchBin(url).then(function (bytes) {
                    imgMap[url] = { data: bytes, ext: extOf(url) };
                    imgOk++;
                }).catch(function (e) {
                    imgFailed.push(url);
                    delete imgMap[url];
                }).then(function () {
                    finished++;
                    if (finished % 10 === 0 || finished === imgQueue.length) {
                        log('插图 ' + finished + '/' + imgQueue.length +
                            '(成功 ' + imgOk + ',失败 ' + imgFailed.length + ')');
                    }
                });
            }
            return runPool(imgQueue.slice(), IMG_CONCURRENCY, one).then(function () {
                if (!imgFailed.length) return;
                log('重试失败插图: ' + imgFailed.length + ' 张');
                var retry = imgFailed.slice();
                imgFailed = [];
                finished = 0;
                return runPool(retry, 2, one).then(function () {
                    imgFail = imgFailed.length;
                    if (imgFailed.length) {
                        log('仍有 ' + imgFailed.length + ' 张插图失败(图床限速/stall,重跑可补齐)');
                    }
                });
            });
        }

        chain.then(downloadImages).then(function () {
            if (abortFlag) { log('已中止'); running = false; return; }
            log('抓取完成:成功 ' + (done - failed) + '/' + allChapters.length +
                (fmt === 'epub' ? ',插图 ' + imgOk + ' 成功/' + imgFail + ' 失败' : ''));
            // 组装 sections(带 items)
            outSections = sections.map(function (vol) {
                return {
                    volTitle: vol.volTitle,
                    chapters: vol.chapters.map(function (ch) {
                        return { title: ch.result && ch.result.title || ch.title, items: ch.result ? ch.result.items : [] };
                    })
                };
            });
            if (fmt === 'txt') {
                try {
                    var bytes = buildTxt(catalog, outSections);
                    saveFile(safeName(catalog.title) + '.txt', 'text/plain', bytes)
                        .then(function () { running = false; });
                } catch (e) { packFail(e); }
                return;
            }
            // EPUB:封面补抓(不在正文图里时)
            var coverReady = !catalog.cover || !!imgMap[catalog.cover];
            var coverP = coverReady ? Promise.resolve() :
                fetchBin(catalog.cover).then(function (buf) {
                    imgMap[catalog.cover] = { data: new Uint8Array(buf), ext: extOf(catalog.cover) };
                }).catch(function () { delete imgMap[catalog.cover]; });
            coverP.then(function () {
                try {
                    var epubB64 = buildEpub(catalog, outSections, imgMap);
                    saveB64(safeName(catalog.title) + '.epub', 'application/epub+zip', epubB64)
                        .then(function () { running = false; });
                } catch (e) { packFail(e); }
            });
        });

        function packFail(e) {
            log('打包失败:' + e.message);
            toast('打包失败:' + e.message);
            running = false;
        }
    }

    // 调试钩子：控制台/远程调试可直接调 __CNDL_DEBUG.fetchChapter({href,title}) 验证单章抓取
    window.__CNDL_DEBUG = {
        fetchChapter: fetchChapter,
        fetchDoc: fetchDoc,
        nextPageFromDoc: nextPageFromDoc,
        parseCatalog: parseCatalog
    };
})();
