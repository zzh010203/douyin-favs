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

// 给已经是大文件的音频压一个 48k 单声道精简版（<20MB，能走 jsDelivr）
function makeLite(ff, id, mp3) {
    const litePath = path.join(AUDIO_DIR, id + '.lite.mp3');
    const size = fs.existsSync(mp3) ? fs.statSync(mp3).size : 0;
    if (size <= 18 * 1024 * 1024) {
        return { lite: '', liteBytes: 0 };
    }
    if (FORCE || !fs.existsSync(litePath)) {
        const r = spawnSync(
            ff,
            ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-ac', '1', '-b:a', '48k', litePath],
            { encoding: 'utf8' }
        );
        if (r.status !== 0) {
            log('  精简版失败：' + String(r.stderr || '').slice(0, 100));
        }
    }
    if (!fs.existsSync(litePath)) {
        return { lite: '', liteBytes: 0 };
    }
    const liteBytes = fs.statSync(litePath).size;
    if (liteBytes > 20 * 1024 * 1024) {
        log('  精简版仍有 ' + Math.round(liteBytes / 1048576) + 'MB，超过 jsDelivr 上限，丢弃');
        try {
            fs.unlinkSync(litePath);
        } catch (e) {}
        return { lite: '', liteBytes: 0 };
    }
    return { lite: id + '.lite.mp3', liteBytes: liteBytes };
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
            const lt = cur.lite && fs.existsSync(path.join(AUDIO_DIR, cur.lite))
                ? { lite: cur.lite, liteBytes: cur.liteBytes || 0 }
                : makeLite(ff, id, mp3);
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
        const lt = makeLite(ff, id, mp3);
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
