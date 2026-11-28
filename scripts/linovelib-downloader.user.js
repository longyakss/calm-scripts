// ==UserScript==
// @name         小说/漫画下载
// @namespace    calm/linovelib
// @version      0.8.0
// @description  轻小说文库(linovelib/bilinovel)整本打包:选卷下载为 EPUB(含插图)或 TXT,保存到 Download/文档。VIP 章节需先在浏览器登录。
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

    var M = location.pathname.match(/^\/novel\/(\d+)(?:\.html|\/|$)/);
    if (!M) return; // 只在书籍相关页生效
    var BOOK_ID = M[1];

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
    // files: [{name, data(Uint8Array)}] —— mimetype 必须第一个且 STORE
    function buildZip(files) {
        var locals = [], centrals = [], offset = 0;
        // 固定 DOS 时间(2020-01-01 00:00)
        var dosTime = 0, dosDate = ((2020 - 1980) << 9) | (1 << 5) | 1;
        for (var i = 0; i < files.length; i++) {
            var nameB = strBytes(files[i].name), data = files[i].data;
            var crc = crc32(data);
            var lh = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true);
            lh.setUint16(4, 20, true);        // version needed
            lh.setUint16(6, 0x0800, true);    // UTF-8 名字
            lh.setUint16(8, 0, true);         // method: STORE
            lh.setUint16(10, dosTime, true);
            lh.setUint16(12, dosDate, true);
            lh.setUint32(14, crc, true);
            lh.setUint32(18, data.length, true);
            lh.setUint32(22, data.length, true);
            lh.setUint16(26, nameB.length, true);
            lh.setUint16(28, 0, true);
            locals.push(new Uint8Array(lh.buffer), nameB, data);

            var ch = new DataView(new ArrayBuffer(46));
            ch.setUint32(0, 0x02014b50, true);
            ch.setUint16(4, 20, true);
            ch.setUint16(6, 20, true);
            ch.setUint16(8, 0x0800, true);
            ch.setUint16(10, 0, true);
            ch.setUint16(12, dosTime, true);
            ch.setUint16(14, dosDate, true);
            ch.setUint32(16, crc, true);
            ch.setUint32(20, data.length, true);
            ch.setUint32(24, data.length, true);
            ch.setUint16(28, nameB.length, true);
            // 30-42: extra/comment/disk/attr 均为 0
            ch.setUint32(42, offset, true);   // 本地头偏移
            centrals.push(new Uint8Array(ch.buffer), nameB);

            offset += 30 + nameB.length + data.length;
        }
        var cdSize = 0;
        for (var j = 0; j < centrals.length; j++) cdSize += centrals[j].length;
        var eocd = new DataView(new ArrayBuffer(22));
        eocd.setUint32(0, 0x06054b50, true);
        eocd.setUint16(8, files.length, true);
        eocd.setUint16(10, files.length, true);
        eocd.setUint32(12, cdSize, true);
        eocd.setUint32(16, offset, true);
        var all = locals.concat(centrals, [new Uint8Array(eocd.buffer)]);
        var total = 0;
        for (var m = 0; m < all.length; m++) total += all[m].length;
        var out = new Uint8Array(total), pos = 0;
        for (var q = 0; q < all.length; q++) { out.set(all[q], pos); pos += all[q].length; }
        return out;
    }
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
    function saveFile(name, mime, bytes) {
        var b64 = bytesToBase64(bytes);
        var B = window.CalmBridge;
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
        var blob = new Blob([bytes], { type: mime });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
        return Promise.resolve(true);
    }

    // ============ UI ============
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
                    var bytes2 = buildEpub(catalog, outSections, imgMap);
                    saveFile(safeName(catalog.title) + '.epub', 'application/epub+zip', bytes2)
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
