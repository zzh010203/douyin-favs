/**
 * 收藏视频 → MP3（CI 与本地通用）
 *
 * 输入：favorites.json 里的 videoUrls（由 grab.js 抓取时写入）
 * 输出：
 *   audio/<awemeId>.mp3
 *   audio-index.json     放在仓库根目录，插件直接读它
 *
 * 规则：
 *   - 已有 MP3 的跳过（Actions 每次 checkout 都带着历史文件，所以只在有新增时才干活）
 *   - 超过 MAX_SEC（默认 60 分钟）的跳过，避免一个几小时的直播回放把仓库撑爆
 *   - 超过 MAX_MB（默认 700MB）的源文件跳过
 *
 * 环境变量：
 *   FFMPEG     ffmpeg 路径，默认用 PATH 里的 ffmpeg
 *   MAX_SEC    默认 3600
 *   MAX_MB     默认 700
 *   FORCE=1    重转已有文件
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const BASE = path.resolve(__dirname, '..', '..');
const AUDIO_DIR = path.join(BASE, 'audio');
const FAVS = path.join(BASE, 'favorites.json');
const INDEX = path.join(BASE, 'audio-index.json');

const MAX_SEC = Number(process.env.MAX_SEC || 3600);
const MAX_MB = Number(process.env.MAX_MB || 700);
const FORCE = process.env.FORCE === '1';
const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const log = (...a) => console.log(a.join(' '));

function ffmpegPath() {
    if (process.env.FFMPEG) return process.env.FFMPEG;
    const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
    if (probe.status === 0) return 'ffmpeg';
    try {
        return require('@ffmpeg-installer/ffmpeg').path;
    } catch (e) {
        return '';
    }
}

// 直接边下边写磁盘。长视频源文件动辄 400MB+，原来全塞内存再 Buffer.concat，
// 既容易把内存顶爆，又被 MAX_MB（默认 150MB）直接判死。
function downloadTo(url, dest, depth) {
    return new Promise((resolve, reject) => {
        let done = false;
        const fail = (e) => {
            if (!done) {
                done = true;
                reject(e);
            }
        };
        const ok = (v) => {
            if (!done) {
                done = true;
                resolve(v);
            }
        };
        const req = https.get(
            url,
            {
                headers: {
                    'User-Agent': UA,
                    Referer: 'https://www.douyin.com/',
                    Accept: '*/*',
                },
            },
            (res) => {
                if ([301, 302, 303, 307].indexOf(res.statusCode) >= 0) {
                    res.resume();
                    if ((depth || 0) > 3) {
                        fail(new Error('重定向次数过多'));
                        return;
                    }
                    downloadTo(res.headers.location, dest, (depth || 0) + 1).then(ok, fail);
                    return;
                }
                if (res.statusCode !== 200 && res.statusCode !== 206) {
                    res.resume();
                    fail(new Error('HTTP ' + res.statusCode));
                    return;
                }
                const total = Number(res.headers['content-length'] || 0);
                if (total && total > MAX_MB * 1024 * 1024) {
                    res.destroy();
                    fail(new Error('文件过大 ' + Math.round(total / 1048576) + 'MB（上限 ' + MAX_MB + 'MB）'));
                    return;
                }
                const ws = fs.createWriteStream(dest);
                let got = 0;
                res.on('data', (c) => {
                    got += c.length;
                    if (got > MAX_MB * 1024 * 1024) {
                        res.destroy();
                        ws.destroy();
                        fail(new Error('超过 ' + MAX_MB + 'MB 上限'));
                    }
                });
                res.on('error', fail);
                ws.on('error', fail);
                ws.on('finish', () => ok(got));
                res.pipe(ws);
            }
        );
        req.setTimeout(300000, () => req.destroy(new Error('下载超时')));
        req.on('error', fail);
    });
}

// 给大文件压一个「能塞进 jsDelivr（<20MB）但听感尽量接近原版」的精简版。
// 用 AAC(m4a) 而不是 MP3：同样 20MB 的预算，AAC 64~72k 立体声 ≈ MP3 96~112k，
// 48k 单声道 MP3 会明显发闷，AAC 不会。
function makeLite(ff, id, mp3, dur) {
    const out = path.join(AUDIO_DIR, id + '.lite.m4a');
    const old = path.join(AUDIO_DIR, id + '.lite.mp3');
    const size = fs.existsSync(mp3) ? fs.statSync(mp3).size : 0;

    // 已经够小就不用精简
    if (size <= 18 * 1024 * 1024) {
        try {
            if (fs.existsSync(out)) fs.unlinkSync(out);
        } catch (e) {}
        return { lite: '', liteBytes: 0 };
    }

    const secs = Number(dur) > 0 ? Number(dur) : 0;
    // 目标 18.5MiB（jsDelivr 的 20MB 是 MiB 还是十进制 MB 不确定，留足余量）
    let kbps = secs > 0 ? Math.floor((18.5 * 1048576 * 8) / secs / 1000) : 64;
    kbps = Math.max(32, Math.min(96, kbps));
    kbps = kbps - (kbps % 4);

    if (FORCE || !fs.existsSync(out)) {
        const r = spawnSync(
            ff,
            ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-vn',
             '-c:a', 'aac', '-b:a', kbps + 'k', '-ac', '2',
             '-movflags', '+faststart', out],
            { encoding: 'utf8' }
        );
        if (r.status !== 0) {
            log('  精简版失败：' + String(r.stderr || '').slice(0, 100));
        }
    }
    if (!fs.existsSync(out)) {
        return { lite: '', liteBytes: 0 };
    }
    let liteBytes = fs.statSync(out).size;
    // 万一还是超了（AAC 封装有开销），降 20% 再压一次
    if (liteBytes > 19 * 1024 * 1024) {
        const k2 = Math.max(24, Math.floor(kbps * 0.8));
        spawnSync(
            ff,
            ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-vn',
             '-c:a', 'aac', '-b:a', k2 + 'k', '-ac', '2',
             '-movflags', '+faststart', out],
            { encoding: 'utf8' }
        );
        liteBytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
    }
    if (!liteBytes || liteBytes > 19 * 1024 * 1024) {
        log('  精简版仍有 ' + Math.round(liteBytes / 1048576) + 'MB，超过 jsDelivr 上限，丢弃');
        try {
            if (fs.existsSync(out)) fs.unlinkSync(out);
        } catch (e) {}
        return { lite: '', liteBytes: 0 };
    }
    // 清掉上一代的 mp3 精简版，别白占仓库
    try {
        if (fs.existsSync(old)) fs.unlinkSync(old);
    } catch (e) {}
    return { lite: id + '.lite.m4a', liteBytes: liteBytes };
}

async function main() {
    if (!fs.existsSync(FAVS)) {
        log('没有 favorites.json，跳过转码');
        return;
    }
    const ff = ffmpegPath();
    if (!ff) {
        log('没有 ffmpeg，跳过转码（CI 里 ubuntu-latest 自带；本地用 npm i @ffmpeg-installer/ffmpeg）');
        return;
    }
    if (!fs.existsSync(AUDIO_DIR)) fs.mkdirSync(AUDIO_DIR, { recursive: true });

    const data = JSON.parse(fs.readFileSync(FAVS, 'utf8'));
    const items = data.items || [];
    let idx = { generatedAt: '', files: {} };
    if (fs.existsSync(INDEX)) {
        try {
            idx = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
        } catch (e) {}
    }
    idx.files = idx.files || {};

    // 清掉指向不存在文件的旧记录
    Object.keys(idx.files).forEach((k) => {
        const f = idx.files[k];
        if (!f || !f.file || !fs.existsSync(path.join(AUDIO_DIR, f.file))) {
            delete idx.files[k];
        }
    });

    let made = 0;
    let skip = 0;
    let fail = 0;
    const problems = [];

    for (const it of items) {
        const id = String(it.id || '');
        if (!id) continue;
        const mp3 = path.join(AUDIO_DIR, id + '.mp3');
        if (!FORCE && fs.existsSync(mp3) && fs.statSync(mp3).size > 1024) {
            skip++;
            const cur = idx.files[id] || {};
            // 老条目可能还没有精简版（这次新加的机制），补一个
            const curLiteOk = cur.lite && /\.m4a$/i.test(cur.lite) && fs.existsSync(path.join(AUDIO_DIR, cur.lite));
            const lt = curLiteOk
                ? { lite: cur.lite, liteBytes: cur.liteBytes || 0 }
                : makeLite(ff, id, mp3, it.duration || cur.duration || 0);
            idx.files[id] = {
                file: id + '.mp3',
                bytes: fs.statSync(mp3).size,
                duration: it.duration || cur.duration || 0,
                title: it.title || cur.title || '',
                lite: lt.lite,
                liteBytes: lt.liteBytes,
            };
            if (lt.lite) {
                log('  补精简版 ' + id.slice(-8) + '（' + (lt.liteBytes / 1048576).toFixed(1) + 'MB）');
            }
            continue;
        }
        const dur = Number(it.duration || 0);
        if (dur > MAX_SEC) {
            log('跳过（' + Math.round(dur / 60) + ' 分钟，超过上限）：' + String(it.title || '').slice(0, 24));
            skip++;
            continue;
        }
        const urls = it.videoUrls || [];
        if (!urls.length) {
            log('跳过（没有直链，需要重新抓取）：' + String(it.title || '').slice(0, 24));
            problems.push('无直链：' + String(it.title || '').slice(0, 24));
            fail++;
            continue;
        }

        log('转码 [' + (dur >= 60 ? Math.round(dur / 60) + '分' : dur + '秒') + '] ' + String(it.title || '').slice(0, 30));
        const mp4 = path.join(AUDIO_DIR, id + '.mp4');
        let got = false;
        let lastErr = '';
        for (let i = 0; i < urls.length; i++) {
            try {
                const bytesGot = await downloadTo(urls[i], mp4, 0);
                log('  下载 ' + (bytesGot / 1048576).toFixed(1) + 'MB（镜像 ' + (i + 1) + '）');
                got = true;
                break;
            } catch (e) {
                lastErr = e.message;
                log('  镜像 ' + (i + 1) + ' 失败：' + e.message);
            }
        }
        if (!got) {
            problems.push('下载失败：' + String(it.title || '').slice(0, 20) + ' — ' + lastErr);
            fail++;
            continue;
        }

        // 先试「零损抽取」：把视频里的音轨原样搬进 m4a，不重新编码，
        // 音质与视频完全一致。只有结果小于 18MB（能走 jsDelivr）时才用它，
        // 否则大文件在手机上根本播不动（jsDelivr 拒收 >20MB，反代又不通）。
        const m4a = path.join(AUDIO_DIR, id + '.m4a');
        let lossless = false;
        const rc = spawnSync(
            ff,
            ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp4, '-vn',
             '-c:a', 'copy', '-movflags', '+faststart', m4a],
            { encoding: 'utf8' }
        );
        if (rc.status === 0 && fs.existsSync(m4a) && fs.statSync(m4a).size > 1024) {
            // 校验能不能正常解码（源音轨不是 AAC 时会封装坏掉）
            const chk = spawnSync(ff, ['-v', 'error', '-i', m4a, '-f', 'null', '-'], { encoding: 'utf8' });
            const m4aSize = fs.statSync(m4a).size;
            if (chk.status === 0 && m4aSize <= 18 * 1024 * 1024) {
                lossless = true;
                try {
                    fs.unlinkSync(mp4);
                } catch (e) {}
                idx.files[id] = {
                    file: id + '.m4a',
                    bytes: m4aSize,
                    duration: dur,
                    title: it.title || '',
                    lite: '',
                    liteBytes: 0,
                };
                made++;
                log('  零损 ' + (m4aSize / 1048576).toFixed(1) + 'MB（直接抽取音轨，未重新编码）');
            } else {
                log('  音轨 ' + Math.round(m4aSize / 1048576) + 'MB，超过 18MB 或无法解码，改为压缩');
            }
        }
        if (lossless) {
            continue;
        }
        try {
            if (fs.existsSync(m4a)) fs.unlinkSync(m4a);
        } catch (e) {}

        // 时长上限已经是 60 分钟，96k 最多也就 43MB，离 GitHub 的 100MB 还远；
        // 真正的兜底放在转码后看实际体积（超过 95MB 丢弃）
        const bitrate = dur >= 600 ? '96k' : '160k';
        const r = spawnSync(
            ff,
            ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp4, '-vn', '-codec:a', 'libmp3lame', '-b:a', bitrate, mp3],
            { encoding: 'utf8' }
        );
        try {
            fs.unlinkSync(mp4);
        } catch (e) {}
        if (r.status !== 0 || !fs.existsSync(mp3)) {
            log('  转码失败：' + String(r.stderr || '').slice(0, 160));
            problems.push('转码失败：' + String(it.title || '').slice(0, 20));
            fail++;
            continue;
        }
        const size = fs.statSync(mp3).size;
        if (size > 95 * 1024 * 1024) {
            // GitHub 单文件硬上限 100MB，超了提交会整批失败，宁可跳过
            try {
                fs.unlinkSync(mp3);
            } catch (e) {}
            log('  跳过：转出来 ' + Math.round(size / 1048576) + 'MB，超过 GitHub 单文件上限');
            problems.push('过长：' + String(it.title || '').slice(0, 20) + '（' + Math.round(size / 1048576) + 'MB）');
            fail++;
            continue;
        }
        const lt = makeLite(ff, id, mp3, dur);
        const lite = lt.lite;
        const liteBytes = lt.liteBytes;

        idx.files[id] = {
            file: id + '.mp3',
            bytes: size,
            duration: dur,
            title: it.title || '',
            lite: lite,
            liteBytes: liteBytes,
        };
        made++;
        log('  完成 ' + (size / 1048576).toFixed(1) + 'MB / ' + bitrate + (lite ? '（精简版 ' + (liteBytes / 1048576).toFixed(1) + 'MB）' : ''));
    }

    idx.generatedAt = new Date().toISOString();
    fs.writeFileSync(INDEX, JSON.stringify(idx, null, 1));
    log('转码结束：新增 ' + made + '，跳过 ' + skip + '，失败 ' + fail + '；索引共 ' + Object.keys(idx.files).length + ' 条');
    // GitHub 会把 ::warning:: 收成运行摘要里的注解，失败原因一眼能看到，不用去翻日志
    problems.forEach(function (p) {
        console.log('::warning::' + p);
    });
}

main().catch(function (e) {
    console.error("转码异常：" + e.message);
    process.exit(1);
});
