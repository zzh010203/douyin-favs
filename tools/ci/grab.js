/**
 * GitHub Actions 版抓取器：cookie 由 Secret(DY_COOKIE) 注入，不需要浏览器配置目录
 *
 * 本地测试：
 *   npm i playwright-core
 *   set DY_COOKIE=...        (从 tools/ci/export-cookie.js 复制)
 *   set CHROME_PATH=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe
 *   node tools/ci/grab.js
 *
 * CI 里：
 *   npx playwright install --with-deps chromium
 *   node tools/ci/grab.js      （不设 CHROME_PATH，用装好的 chromium）
 *
 * 退出码：0 成功；2 登录态失效；3 被风控/验证码；1 其他失败
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const pw = (function () {
    try {
        return require('playwright');
    } catch (e) {
        return require('playwright-core');
    }
})();
const { chromium } = pw;

const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FOLDER_NAME = (process.env.FOLDER_NAME || '音乐').trim();
const FAV_URL = 'https://www.douyin.com/user/self?showSubTab=favorite_folder&showTab=favorite_collection';
const OUT = process.env.OUT_FILE || path.resolve(process.cwd(), 'favorites.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[' + new Date().toISOString().slice(11, 19) + ']', ...a);

function cleanTitle(t) {
    let s = String(t || '').replace(/\s+/g, ' ').trim();
    s = s.replace(/^[\d.]+\s*[万wW]?\s+/, '');
    s = s.replace(/\s*#\S+/g, ' ');
    return s.replace(/\s+/g, ' ').trim();
}

function parseCookie(str) {
    return str
        .split(';')
        .map((x) => x.trim())
        .filter(Boolean)
        .map((pair) => {
            const i = pair.indexOf('=');
            if (i <= 0) return null;
            return { name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim() };
        })
        .filter((x) => x && x.name)
        .map((c) => ({
            name: c.name,
            value: c.value,
            domain: '.douyin.com',
            path: '/',
            httpOnly: false,
            secure: true,
            sameSite: 'Lax',
        }));
}

function harvest(node, depth, onItem, state) {
    if (!node || depth > 7) return;
    if (Array.isArray(node)) {
        node.forEach((x) => harvest(x, depth + 1, onItem, state));
        return;
    }
    if (typeof node !== 'object') return;
    if (node.aweme_id && (node.video || node.desc !== undefined)) {
        const v = node.video || {};
        const music = node.music || {};
        const cover = (((v.cover || v.origin_cover || {}).url_list) || [])[0] || '';
        onItem({
            id: String(node.aweme_id),
            title: cleanTitle(node.desc || '') || cleanTitle(music.title || '') || '抖音视频 ' + node.aweme_id,
            author: (node.author || {}).nickname || music.author || '',
            duration: Math.round((v.duration || music.duration || 0) / 1000),
            cover: cover,
            // 视频里用的那首 BGM，才是「歌名 + 歌手」级别的信息。
            // 视频标题往往是「家人们你们觉得呢…」这种话，拿它去搜歌一定搜不到。
            musicTitle: cleanTitle(music.title || ''),
            musicAuthor: cleanTitle(music.author || ''),
            musicId: music.id_str || (music.id ? String(music.id) : ''),
            // 视频直链：签名由抖音自己算，dl-audio.js 拿它下载转 MP3。
            // 会过期（几小时），所以「抓一次 → 转一次」连着做。
            videoUrls: (((v.play_addr || {}).url_list) || []).filter(Boolean).slice(0, 3),
            folder: state.currentFolder,
        });
        return;
    }
    Object.keys(node).forEach((k) => harvest(node[k], depth + 1, onItem, state));
}

function readFolders(node, depth, out) {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) {
        node.forEach((x) => readFolders(x, depth + 1, out));
        return;
    }
    if (typeof node !== 'object') return;
    const id = node.collects_id_str || (node.collects_id ? String(node.collects_id) : '');
    const name = node.collects_name;
    if (id && name) {
        if (!out.some((f) => f.id === id)) {
            out.push({ id: String(id), name: String(name), count: Number(node.total_number || 0) });
        }
        return;
    }
    Object.keys(node).forEach((k) => readFolders(node[k], depth + 1, out));
}

(async () => {
    // 优先用 storageState（含 cookie + localStorage + IndexedDB）：全新浏览器带着它才不会被判成新设备
    let storageState;
    if (process.env.DY_STATE) {
        try {
            const buf = zlib.gunzipSync(Buffer.from(process.env.DY_STATE, 'base64'));
            storageState = JSON.parse(buf.toString('utf8'));
            log('已从 DY_STATE 载入存储状态');
        } catch (e) {
            console.log('::error::DY_STATE 解析失败：' + e.message);
            console.error('DY_STATE 解析失败：' + e.message);
            process.exit(1);
        }
    } else {
        const f = process.env.STATE_FILE || path.join(__dirname, 'state.json');
        if (fs.existsSync(f)) {
            storageState = JSON.parse(fs.readFileSync(f, 'utf8'));
            log('已从 ' + path.basename(f) + ' 载入存储状态');
        }
    }

    const raw = process.env.DY_COOKIE || '';
    const cookies = raw ? parseCookie(raw) : [];
    // 把关键环境写进注解，失败时不用翻日志也能看到
    console.log(
        '::notice::环境 DY_STATE=' + (process.env.DY_STATE ? process.env.DY_STATE.length + '字符' : '未设置') +
        ' / DY_COOKIE=' + (process.env.DY_COOKIE ? process.env.DY_COOKIE.length + '字符' : '未设置') +
        ' / storageState=' + (storageState ? '已载入' : '无') +
        ' / node=' + process.version
    );
    if (!storageState && !cookies.length) {
        console.log('::error::既没有 DY_STATE 也没有 DY_COOKIE，Secret 没配或名字写错');
        console.error('既没有 DY_STATE 也没有 DY_COOKIE');
        process.exit(1);
    }
    if (!storageState) {
        const hasSession = cookies.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss');
        if (!hasSession) {
            console.error('DY_COOKIE 里没有 sessionid');
            process.exit(2);
        }
    }
    log('cookie ' + cookies.length + ' 条，开始启动浏览器');

    const launchOpts = {
        // 只用无头模式：本地实测 storageState + 无头可以正常过，xvfb 有头在 CI 里容易起不来
        headless: true,
        chromiumSandbox: false,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=zh-CN', '--disable-blink-features=AutomationControlled'],
    };
    if (process.env.CHROME_PATH) launchOpts.executablePath = process.env.CHROME_PATH;
    if (process.env.PW_CHANNEL) launchOpts.channel = process.env.PW_CHANNEL;

    const browser = await chromium.launch(launchOpts);

    // UA 必须和实际浏览器大版本一致：CI 装的是最新 Chromium，
    // 如果 UA 写死一个旧版本，sec-ch-ua 和 UA 对不上，是风控的典型特征
    const realVer = String(browser.version() || '').split('.')[0] || '131';
    const UA =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
        realVer + '.0.0.0 Safari/537.36';
    log('浏览器版本 ' + realVer + '，UA 同步为该版本');
    const context = await browser.newContext({
        userAgent: UA,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
        storageState: storageState,
    });
    if (cookies.length) await context.addCookies(cookies);
    await context.addInitScript(() => {
        try {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        } catch (e) {}
    });

    const items = new Map();
    let folders = [];
    let API_ADDED = 0;
    // inFolder 是关键：只有页面真的进了「音乐」夹子，才会发 collects/video/list。
    // 没进夹子时页面发的是 listcollection（「收藏视频」平铺列表），
    // 那批数据必须丢掉——它正是「抖音 11 条、插件 10 条」的来源。
    const state = { currentFolder: '(根)', inFolder: false, cursor: null, hasMore: null };
    let FLAT_IGNORED = 0;
    let account = null;

    function upsert(rec, forceFolder) {
        if (!rec || !rec.id) return;
        const old = items.get(rec.id);
        if (!old) {
            items.set(rec.id, rec);
            return;
        }
        items.set(rec.id, {
            id: rec.id,
            title: rec.title || old.title,
            author: rec.author || old.author || '',
            duration: rec.duration || old.duration || 0,
            cover: rec.cover || old.cover || '',
            musicTitle: rec.musicTitle || old.musicTitle || '',
            musicAuthor: rec.musicAuthor || old.musicAuthor || '',
            musicId: rec.musicId || old.musicId || '',
            videoUrls: (rec.videoUrls && rec.videoUrls.length ? rec.videoUrls : old.videoUrls) || [],
            folder: forceFolder ? rec.folder || old.folder || '' : old.folder || rec.folder || '',
        });
    }

    const page = await context.newPage();

    page.on('response', async (res) => {
        const u = res.url();

        // 顺手记下自己的账号信息（抖音号 / 昵称 / sec_uid），插件里「输入抖音号查收藏」要用
        if (u.indexOf('/aweme/v1/web/user/profile/self/') >= 0) {
            try {
                const j = await res.json();
                const uu = (j && j.user) || {};
                if (uu.nickname || uu.unique_id || uu.sec_uid) {
                    account = {
                        douyinId: String(uu.unique_id || uu.short_id || ''),
                        nickname: String(uu.nickname || ''),
                        secUid: String(uu.sec_uid || ''),
                    };
                    log('账号：' + account.nickname + '（抖音号 ' + (account.douyinId || '未设置') + '）');
                }
            } catch (e) {}
        }

        try {
        const isFolder = u.indexOf('/aweme/v1/web/collects/list/') >= 0;
        const isFolderVideos = u.indexOf('/aweme/v1/web/collects/video/list/') >= 0;   // 夹子里的内容
        const isVideos = isFolderVideos || u.indexOf('/aweme/v1/web/aweme/listcollection/') >= 0; // 后者是「收藏视频」平铺
        if (!isFolder && !isVideos) return;
        let j = null;
        try {
            j = await res.json();
        } catch (e) {
            return;
        }
        if (isFolder) {
            readFolders(j, 0, folders);
            log('接口：收藏夹 ' + folders.map((f) => f.name + '(' + f.count + ')').join(' , '));
        } else {
            // 夹子接口来了 = 确实进了夹子详情页，从这一刻起才认数据
            if (isFolderVideos) {
                state.inFolder = true;
                state.currentFolder = FOLDER_NAME;
                // 记下页面自己拿到的游标：它只请求了第一页，后面要靠这个接着翻
                if (j && typeof j.cursor === 'number') state.cursor = j.cursor;
                if (j && typeof j.has_more !== 'undefined') state.hasMore = !!j.has_more;
            } else if (!state.inFolder) {
                // 平铺列表（收藏视频），不是用户要的夹子，直接丢弃
                FLAT_IGNORED += 1;
                return;
            }
            const before = items.size;
            harvest(j, 0, upsert, state);
            const delta = items.size - before;
            API_ADDED += delta;
            if (delta) log('接口：新增 ' + delta + ' 条（当前夹 ' + state.currentFolder + '）');
            // 抖音的 collects/video/list 是游标分页，第一页常常只给 10 条。
            // 第 11 条要靠滚动触发第二页请求——滚动方式不对就永远差一条。
        }
        } catch (e) {
            // 事件回调里的异常不能让进程崩掉（Node 会当 unhandledRejection 直接退出）
        }
    });

    const evaluate = async (fn, arg) => {
        try {
            return await page.evaluate(fn, arg);
        } catch (e) {
            return null;
        }
    };

    // 在页面内请求夹子的某一页（同域，cookie 自动带上）
    const fetchFolderPage = async (cid, cursor) =>
        await evaluate(
            async (args) => {
                try {
                    const u =
                        'https://www.douyin.com/aweme/v1/web/collects/video/list/?collects_id=' +
                        args[0] +
                        '&count=20&cursor=' +
                        args[1] +
                        '&device_platform=webapp&aid=6383';
                    const r = await fetch(u, { credentials: 'include' });
                    const t = await r.text();
                    let j = null;
                    try {
                        j = JSON.parse(t);
                    } catch (e) {}
                    return {
                        status: r.status,
                        len: t ? t.length : 0,
                        n: j && j.aweme_list ? j.aweme_list.length : 0,
                        more: j ? j.has_more : null,
                        cursor: j ? j.cursor : null,
                        json: j,
                        head: t ? t.slice(0, 150) : '',
                    };
                } catch (e) {
                    return { err: String(e).slice(0, 120) };
                }
            },
            [cid, cursor]
        );

    // 读远端当前的 favorites.json（本次抓取失败时用来保留上一份，避免列表来回跳）
    const fetchPrev = async () => {
        const urls = [
            'https://cdn.jsdelivr.net/gh/zzh010203/douyin-favs@main/favorites.json',
            'https://raw.githubusercontent.com/zzh010203/douyin-favs/main/favorites.json',
        ];
        for (const u of urls) {
            try {
                const r = await fetch(u, { headers: { 'Cache-Control': 'no-cache' } });
                if (r.ok) {
                    const d = await r.json();
                    if (d && Array.isArray(d.items)) return d;
                }
            } catch (e) {}
        }
        return null;
    };

    // 累计统计：记录「这次抓取总共见过哪些 id、各是什么类型」。
    // 不能用最后一次采集的数字——收藏页是虚拟列表，滚到底部时可见卡片可能被全部卸载，
    // 最后一次采集常常是 0（上一轮注解里就出现了「页面卡片 0」）。
    const SEEN_IDS = new Set();
    const KIND_OF = {};
    const kindCount = () => {
        const c = {};
        Object.keys(KIND_OF).forEach((k) => {
            c[KIND_OF[k]] = (c[KIND_OF[k]] || 0) + 1;
        });
        return c;
    };

    const collectDom = async (folder) => {
        // 收藏夹里可能混着图文/图集（/note/、/gallery/），只认 /video/ 会漏条，
        // 表现就是「抖音 11 条、插件 10 条」。
        const res = await evaluate(() => {
            const out = [];
            const kinds = {};
            document.querySelectorAll('a[href*="/video/"], a[href*="/note/"], a[href*="/gallery/"]').forEach((a) => {
                const href = a.getAttribute('href') || '';
                const m = href.match(/\/(video|note|gallery)\/(\d+)/);
                if (!m) return;
                const r = a.getBoundingClientRect();
                if (r.width < 60 || r.height < 60) return;
                const img = a.querySelector('img');
                kinds[m[1]] = (kinds[m[1]] || 0) + 1;
                out.push({
                    id: m[2],
                    kind: m[1],
                    cover: img ? img.getAttribute('src') || '' : '',
                    text: (a.innerText || '').replace(/\s+/g, ' ').trim(),
                });
            });
            return { out: out, kinds: kinds };
        });
        const list = (res && res.out) || [];
        list.forEach((x) => {
            SEEN_IDS.add(x.id);
            KIND_OF[x.id] = x.kind;
        });
        let added = 0;
        for (const x of list) {
            const cur = items.get(x.id);
            if (cur) {
                if (cur.folder === '(根)' && folder) cur.folder = folder;
                continue;
            }
            upsert({ id: x.id, title: cleanTitle(x.text) || '抖音视频 ' + x.id, author: '', duration: 0, cover: x.cover || '', folder: folder });
            added++;
        }
        return added;
    };

    // 按名字精确点收藏夹卡片。比靠尺寸+文案猜稳得多：
    // 只找文字里含这个名字、并且带「N 作品」或者后面跟数字的那种块。
    const clickFolderByName = async (name) =>
        await evaluate((target) => {
            const nodes = [...document.querySelectorAll('div,li,a,section')];
            const hits = [];
            for (const e of nodes) {
                const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
                if (!t || t.indexOf(target) < 0) continue;
                // 必须是「名字 + 作品数」这种卡片文案，避免点到同名的「音乐」tab
                const looksCard = /(?:共\s*)?\d+\s*(?:个)?\s*作品/.test(t) || /^[^\n]{0,12}\s+\d{1,4}$/.test(t);
                if (!looksCard) continue;
                const r = e.getBoundingClientRect();
                if (r.width < 70 || r.width > 640 || r.height < 60 || r.height > 400) continue;
                hits.push({ e, r, area: r.width * r.height, t });
            }
            if (!hits.length) return 'no';
            // 取面积最小的那个（最贴近卡片本身，不是外层容器）
            hits.sort((a, b) => a.area - b.area);
            const h = hits[0];
            h.e.click();
            return 'ok|' + h.t.slice(0, 40);
        }, name);

    const folderCards = async () => {
        const arr = await evaluate(() => {
            const out = [];
            const seen = new Set();
            document.querySelectorAll('div,li,a').forEach((e) => {
                const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
                // 抖音不同版本文案不一样：「共6作品」「6 作品」「6个作品」都算
                const m = t.match(/(?:共\s*)?(\d+)\s*(?:个)?\s*作品/);
                if (!m) return;
                const r = e.getBoundingClientRect();
                if (r.width < 70 || r.width > 1000 || r.height < 60 || r.height > 600) return;
                const key = Math.round(r.x / 8) + ',' + Math.round(r.y / 8);
                if (seen.has(key)) return;
                seen.add(key);
                const name = t.replace(/(?:共\s*)?\d+\s*(?:个)?\s*作品.*$/, '').trim().slice(-30) || '收藏夹';
                out.push({ name, cnt: Number(m[1]) || 0, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
            });
            out.sort((a, b) => a.cnt - b.cnt);
            return out;
        });
        return arr || [];
    };

    const scrollAll = async (label, maxRound) => {
        let stable = 0;
        let last = -1;
        for (let i = 0; i < maxRound; i++) {
            await evaluate(() => {
                const b = document.querySelector('[data-e2e="scroll-list"]') || document.scrollingElement;
                if (b) b.scrollTop = b.scrollHeight;
                window.scrollTo(0, document.documentElement.scrollHeight);
            });
            await sleep(900);
            await collectDom(label);
            if (items.size === last) stable++;
            else stable = 0;
            last = items.size;
            if (stable >= 5) break;
        }
    };

    try {
        log('打开收藏页');
        const resp = await page.goto(FAV_URL, { waitUntil: 'load', timeout: 90000 }).catch((e) => {
            log('goto 失败：' + e.message);
            return null;
        });
        const landed = page.url();
        log('落地地址：' + landed + ' | HTTP ' + (resp ? resp.status() : '无响应'));

        // 云端机器到抖音比本机慢得多，固定等 6 秒不够：改成轮询到页面真的渲染出内容为止
        let waited = 0;
        let snap = { title: '', txt: '', videos: 0 };
        let reloaded = false;
        while (waited < 90000) {
            snap = (await evaluate(() => ({
                title: document.title || '',
                txt: (document.body ? document.body.innerText : '').slice(0, 400),
                videos: document.querySelectorAll('a[href*="/video/"]').length,
            }))) || snap;
            const ready =
                items.size > 0 ||
                snap.videos > 0 ||
                /共\s*\d+\s*作品/.test(snap.txt || '') ||
                /验证码|安全验证|拖动滑块|扫码登录|用户未登录/.test(snap.txt || '');
            if (ready) break;
            // 30 秒还没动静，重载一次（挑战页有时靠刷新才过）
            if (!reloaded && waited >= 30000) {
                reloaded = true;
                log('30 秒未渲染，重载一次');
                await page.reload({ waitUntil: 'load', timeout: 60000 }).catch(() => {});
            }
            await sleep(3000);
            waited += 3000;
        }
        console.log(
            '::notice::等待 ' + waited + 'ms | HTTP ' + (resp ? resp.status() : '无') +
            ' | 长度 ' + (resp ? (resp.headers()['content-length'] || '?') : '?') +
            ' | 版本 ' + realVer + ' | 标题「' + (snap.title || '') + '」| 视频链接 ' + (snap.videos || 0) +
            ' | 接口条数 ' + items.size + ' | 正文「' + String(snap.txt || '').replace(/\s+/g, ' ').slice(0, 60) + '」'
        );

        const bodyText = snap.txt || '';
        if (/扫码登录|登录后查看|请登录/.test(bodyText) && !/收藏/.test(bodyText)) {
            console.log('::error::页面要求登录（登录态可能已过期）');
            log('页面要求登录');
            process.exitCode = 2;
            return;
        }
        if (/验证码|安全验证|拖动滑块/.test(bodyText)) {
            console.log('::error::触发风控验证：' + bodyText.slice(0, 100).replace(/\s+/g, ' '));
            log('触发风控验证：' + bodyText.slice(0, 120).replace(/\s+/g, ' '));
            process.exitCode = 3;
            return;
        }
        log('页面就绪');

        // 抖音默认停在「收藏视频」平铺页，不切 tab 就永远看不到收藏夹卡片
        const tabNames = await evaluate(() =>
            [...document.querySelectorAll('.semi-tabs-tab,[role="tab"],div,span')]
                .filter((e) => {
                    const t = (e.innerText || '').trim();
                    const r = e.getBoundingClientRect();
                    return t && t.length <= 8 && r.width > 20 && r.width < 220 && r.height > 14 && r.height < 60;
                })
                .map((e) => (e.innerText || '').trim())
                .filter((v, i, a) => a.indexOf(v) === i)
                .slice(0, 12)
        );
        log('页面上的标签：' + (tabNames || []).join(' | '));
        console.log('::notice::页面标签：' + (tabNames || []).join(' | '));

        const clickTab = async (label) =>
            await evaluate((name) => {
                let exact = null;
                let partial = null;
                for (const e of [...document.querySelectorAll('div,span,a,li')]) {
                    const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
                    if (!t || t.length > 12) continue;
                    const r = e.getBoundingClientRect();
                    if (r.width < 20 || r.width > 240 || r.height < 14 || r.height > 60) continue;
                    if (t === name) {
                        exact = e;
                        break;
                    }
                    if (!partial && t.indexOf(name) >= 0) partial = e;
                }
                const hit = exact || partial;
                if (!hit) return 'no';
                hit.click();
                return exact ? 'ok' : 'ok~' + (hit.innerText || '').trim();
            }, label);

        // 按页面真实结构走：收藏 → 收藏夹 → 音乐卡片
        // 卡片上直接写着「音乐 🔒 / 共 6 作品」，所以「共 N 作品」这个特征最可靠
        let cards = [];
        for (let attempt = 1; attempt <= 3; attempt++) {
            if (attempt === 1) {
                const a1 = await clickTab('收藏');
                log('点「收藏」：' + a1);
                await sleep(2500);
            }
            const a2 = await clickTab('收藏夹');
            log('第 ' + attempt + ' 次点「收藏夹」：' + a2);
            await sleep(4500);
            cards = await folderCards();
            log(
                '第 ' + attempt + ' 次识别到收藏夹卡片 ' + cards.length + ' 个' +
                    (cards.length ? '：' + cards.map((c) => c.name + '(' + c.cnt + ')').join(' , ') : '')
            );
            if (cards.length) break;
            if (attempt < 3) {
                await page.reload({ waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
                await sleep(7000);
            }
        }

        if (!cards.length) {
            const peek = await evaluate(() => {
                const t = (document.body.innerText || '').replace(/\s+/g, ' ');
                return { url: location.href, txt: t.slice(0, 300) };
            });
            const info = peek || {};
            log('没找到收藏夹卡片，当前页面：' + (info.url || ''));
            console.log('::warning::没识别到收藏夹｜' + (info.url || '') + '｜正文「' + String(info.txt || '').slice(0, 220) + '」');
        }

        // 只留名字里带「音乐」的那个夹子
        if (cards.length) {
            const want = cards.filter((c) => c.name.indexOf(FOLDER_NAME) >= 0);
            if (want.length) {
                cards = want;
            } else {
                log('没找到叫「' + FOLDER_NAME + '」的夹子，改用第一个：' + cards[0].name);
                cards = [cards[0]];
            }
        }

        if (cards.length) {
            const cid = (folders.find((f) => f.id && f.name.indexOf(FOLDER_NAME) >= 0) || {}).id || '';
            // 点夹子名字进去。不能点卡片中心——那里是缩略图，一点就跳去播放视频了
            const entered = await clickFolderByName(FOLDER_NAME);
            log('点《' + FOLDER_NAME + '》进入：' + entered);

            // 等「夹子接口」自己出现（collects/video/list），这是「真的进去了」的唯一硬信号。
            // 之前靠 sleep 猜，其实一直停在平铺列表，抓到的 10 条全是「收藏视频」。
            for (let w = 0; w < 6 && !state.inFolder; w++) {
                await sleep(1500);
            }
            log('是否已进入夹子详情：' + state.inFolder + '（平铺数据丢弃 ' + FLAT_IGNORED + ' 批）');

            if (!state.inFolder && cid) {
                // 点击没能进详情页：直接在页面内请求夹子接口（同域，cookie 自动带上）
                log('点击未进入详情，改用接口直取 collects_id=' + cid);
                const got = await evaluate(
                    async (id) => {
                        try {
                            const u =
                                'https://www.douyin.com/aweme/v1/web/collects/video/list/?collects_id=' +
                                id +
                                '&count=20&cursor=0&device_platform=webapp&aid=6383';
                            const r = await fetch(u, { credentials: 'include' });
                            const t = await r.text();
                            if (!t || t.length < 50) return { status: r.status, len: t ? t.length : 0, head: t || '' };
                            const j = JSON.parse(t);
                            const n = (j && (j.aweme_list || j.awemeList) || []).length;
                            return { status: r.status, len: t.length, n: n, head: t.slice(0, 160), json: n ? j : null };
                        } catch (e) {
                            return { err: String(e).slice(0, 120) };
                        }
                    },
                    cid
                );
                const g = got || {};
                log(
                    '接口直取结果：HTTP ' + (g.status || '?') + ' / 长度 ' + (g.len || 0) + ' / 条数 ' + (g.n || 0) +
                        (g.err ? ' / 错误 ' + g.err : '')
                );
                if (g.json) {
                    state.inFolder = true;
                    state.currentFolder = FOLDER_NAME;
                    const before = items.size;
                    harvest(g.json, 0, upsert, state);
                    API_ADDED += items.size - before;
                } else if (g.head) {
                    console.log('::notice::夹子接口返回（非 JSON）｜' + String(g.head).slice(0, 150));
                }
            }

            let n = 0;
            let nudged = 0;
            if (state.inFolder) {
                n = await collectDom(FOLDER_NAME);
                await scrollAll(FOLDER_NAME, 40);
                log('《' + FOLDER_NAME + '》累计 ' + items.size + ' 条（新增 ' + n + '）');
            } else {
                log('未进入夹子详情，跳过 DOM 采集（否则会把「收藏视频」平铺当成夹子内容）');
            }

            // 接口给的 total_number 是最可靠的「应该有几种」。
            // 抓不够就再滚几轮：常见原因是最后一条在视口外没渲染，
            // 或者混了图文（/note/）被旧的 /video/ 选择器漏掉。
            const declared =
                (folders.find((f) => f.id && f.name.indexOf(FOLDER_NAME) >= 0) || {}).count || 0;

            // 抓不够就小步往下推。关键是「小步 + 每步等一会儿」：
            // 直接 scrollTop = scrollHeight 只会触发一次加载，游标分页的第二页永远出不来，
            // 表现就是「声明 11 条，永远只有 10 条」。
            if (state.inFolder && declared > items.size) {
                // 前面 scrollAll 已经一路跳到底了，不回顶部就滚不动
                await evaluate(() => {
                    const b = document.querySelector('[data-e2e="scroll-list"]') || document.scrollingElement;
                    if (b) b.scrollTop = 0;
                    window.scrollTo(0, 0);
                });
                await sleep(1500);
            }
            while (state.inFolder && declared > items.size && nudged < 24) {
                await evaluate(() => {
                    const b = document.querySelector('[data-e2e="scroll-list"]') || document.scrollingElement;
                    if (b) b.scrollTop = Math.min(b.scrollHeight, b.scrollTop + 600);
                    window.scrollBy(0, 600);
                });
                await sleep(1300);
                const before = items.size;
                await collectDom(FOLDER_NAME);
                nudged++;
                if (items.size > before) {
                    log('小步滚动第 ' + nudged + ' 步：' + before + ' → ' + items.size + ' 条');
                }
            }
            if (declared > items.size) {
                log('小步滚动 ' + nudged + ' 步后仍是 ' + items.size + ' 条（声明 ' + declared + '）');
            }

            // 实测：页面自己只请求第一页（10 条），而详情页的卡片又采不到
            // （上一轮「见过 0 个 id」），所以必须主动按游标翻页。
            if (declared > items.size && cid) {
                let cur = typeof state.cursor === 'number' ? state.cursor : 0;
                for (let page = 0; page < 8 && items.size < declared; page++) {
                    const g = await fetchFolderPage(cid, cur);
                    log(
                        '翻页 cursor=' + cur + ' → HTTP ' + (g.status || '?') +
                            ' / 条数 ' + (g.n || 0) + ' / has_more ' + g.more +
                            (g.err ? ' / 错误 ' + g.err : '')
                    );
                    if (!g.json || !g.n) {
                        if (g.head) console.log('::notice::翻页返回｜' + String(g.head).slice(0, 150));
                        break;
                    }
                    const before = items.size;
                    harvest(g.json, 0, upsert, state);
                    API_ADDED += items.size - before;
                    if (!g.more) break;
                    if (typeof g.cursor !== 'number' || g.cursor === cur) break;
                    cur = g.cursor;
                }
            }

            // 详情页一个卡片都采不到时，把真实 DOM 结构打出来，下次照着改选择器
            if (state.inFolder && SEEN_IDS.size === 0) {
                const domInfo = await evaluate(() => {
                    const out = [];
                    const all = [...document.querySelectorAll('li,div,a')];
                    for (const e of all) {
                        const r = e.getBoundingClientRect();
                        if (r.width < 80 || r.height < 80 || r.width > 600) continue;
                        const a = e.querySelector('a');
                        out.push({
                            tag: e.tagName,
                            cls: String(e.className || '').slice(0, 46),
                            href: a ? a.getAttribute('href') : '',
                            txt: (e.innerText || '').replace(/\s+/g, ' ').slice(0, 26),
                        });
                        if (out.length >= 5) break;
                    }
                    return { totalLinks: document.querySelectorAll('a').length, items: out };
                });
                console.log('::notice::详情页结构｜' + JSON.stringify(domInfo || {}).slice(0, 520));
            }

            console.log(
                '::notice::《' + FOLDER_NAME + '》声明 ' + (declared || '?') +
                ' / 抓到 ' + items.size +
                ' / 见过 ' + SEEN_IDS.size + ' 个 id' +
                ' / 接口新增 ' + API_ADDED +
                ' / 类型 ' + JSON.stringify(kindCount()) +
                ' / 滚动 ' + nudged + ' 步' +
                ' / 进夹子 ' + (state.inFolder ? '是' : '否') +
                ' / 丢弃平铺 ' + FLAT_IGNORED + ' 批'
            );

            if (!items.size) {
                // 最后兜底：确实进不去，就地收集卡片上的缩略图。
                // 注意这只能拿到封面，标题和时长都是缺的，属于「有总比没有强」。
                log('进入失败，改为就地收集卡片上的缩略图（数据质量差，仅供兜底）');
                await page.reload({ waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
                await sleep(7000);
                await clickTab('收藏');
                await sleep(2000);
                await clickTab('收藏夹');
                await sleep(4500);
                await collectDom(FOLDER_NAME);
                await scrollAll(FOLDER_NAME, 12);
                log('就地收集到 ' + items.size + ' 条');
            }
            folders.push({ name: FOLDER_NAME, count: items.size });
        }

        // 有收藏夹就只认收藏夹里的内容，不再把「收藏视频」整个列表抓进来
        // （用户要的是自己整理过的那个夹子，不是全部视频）
        if (items.size > 0) {
            log('已有 ' + items.size + ' 条来自收藏夹，跳过平铺的「视频 / 音乐」标签');
        } else if (!cards.length || FOLDER_NAME) {
            // 三次都没找到收藏夹：不抓平铺列表。
            // 否则会把「收藏视频」的 10 条写进去，把收藏夹的 6 条覆盖掉，
            // 表现就是列表在 6 和 10 之间来回跳。
            log('没抓到收藏夹内容，本次不抓平铺列表（保留上一份数据）');
            console.log('::warning::本次没抓到收藏夹内容，跳过写入，保留上一份收藏');
            const keep = await fetchPrev();
            if (keep && (keep.items || []).length) {
                (keep.items || []).forEach((x) => items.set(String(x.id), x));
                folders = keep.folders || [];
                log('沿用上一份：' + items.size + ' 条');
            }
        } else {
        for (const sub of ['视频', '音乐']) {
            const ok = await evaluate((name) => {
                const e = [...document.querySelectorAll('.semi-tabs-tab,div,span')].find((x) => {
                    const r = x.getBoundingClientRect();
                    return (x.innerText || '').trim() === name && r.width > 10 && r.height > 10 && r.height < 60;
                });
                if (e) {
                    e.click();
                    return 'ok';
                }
                return 'no';
            }, sub);
            if (ok !== 'ok') continue;
            await sleep(4000);
            await collectDom(sub + '收藏');
            await scrollAll(sub + '(平铺)', 20);
        }
        }

        const all = [...items.values()];
        log('抓取结束：' + all.length + ' 条');

        // 接口没给账号信息时，从页面补一次
        if (!account || !account.douyinId) {
            const dom = await evaluate(() => {
                const t = document.body.innerText || '';
                const m = t.match(/抖音号[:：]\s*([A-Za-z0-9_.\-]+)/);
                const title = (document.title || '').replace(/\s*-\s*抖音\s*$/, '');
                return { id: m ? m[1] : '', nick: title };
            });
            if (dom) {
                account = {
                    douyinId: (account && account.douyinId) || dom.id || '',
                    nickname: (account && account.nickname) || dom.nick || '',
                    secUid: (account && account.secUid) || '',
                };
            }
        }
        if (account && (account.douyinId || account.nickname)) {
            log('写入账号信息：' + account.nickname + ' / ' + account.douyinId);
        }

        if (!all.length) {
            // 空收藏是合法的，但如果连文件夹都没识别到，说明多半没登录/被风控
            if (!folders.length && !cards.length) {
                console.log(
                    '::error::没有识别到任何收藏夹。HTTP ' + (resp ? resp.status() : '无') +
                    ' | 标题「' + (snap.title || '') + '」| 正文「' + String(snap.txt || '').replace(/\s+/g, ' ').slice(0, 120) + '」'
                );
                log('既没有收藏夹也没有内容，判定为登录态失效或被风控');
                process.exitCode = 2;
                return;
            }
        }

        const payload = {
            grabbedAt: new Date().toISOString(),
            account: account || { douyinId: '', nickname: '', secUid: '' },
            folders: folders.length ? folders : cards.map((c) => ({ name: c.name, count: c.cnt })),
            total: all.length,
            items: all,
        };
        fs.writeFileSync(OUT, JSON.stringify(payload, null, 1), 'utf8');
        log('已写入 ' + OUT);
        all.slice(0, 10).forEach((x) => log('  · ' + x.title.slice(0, 40) + ' | ' + (x.author || '?') + ' | ' + Math.round(x.duration / 60) + '分'));
    } catch (e) {
        const msg = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 300);
        console.log('::error::抓取异常：' + msg);
        console.error('抓取失败：' + msg);
        process.exitCode = 1;
    } finally {
        await browser.close().catch(() => {});
    }
})();
