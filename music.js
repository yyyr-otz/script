/*!
 * @name 自用免登录轻量融合源 (6平台)
 * @description 免登录无卡密纯明文聚合源：网易/QQ/酷我/酷狗/咪咕/汽水；去重后端 + 阶梯竞速 + 魔数/试听体积校验 + 跨平台同曲兜底 + 缓存轻验活 + 远端热配置
 * @version v1.2.0
 * @author Custom-Lite
 * @homepage https://github.com/yyyr-otz/script/blob/main/music.js
 * @preserve
 */

// ==================== 用户偏好配置区（按需修改） ====================
const USER_CONFIG = {
  MODE: 'fast',                      // 'fast'（秒播优先，允许音质自动降级） | 'quality'（严格音质，拒绝假无损与降级）
  CROSS_PLATFORM_FALLBACK: true,     // 原平台版权灰歌自动换酷我/咪咕同曲兜底（时长误差 ≤ 3 秒）
  ENABLE_QS: true,                   // 是否启用汽水音乐 (qs) 平台
  REMOTE_ROUTES_URL: 'https://gh.yyyrspeed.nyc.mn/yyyr/https://raw.githubusercontent.com/yyyr-otz/script/main/music.json', // 远端热更新配置 JSON 地址（留空不请求，2 秒超时，失败自动用本地表）
  DEBUG_LOG: false,                  // 排障开关：设为 true 后在控制台打印命中线路、耗时与拦截原因
};
// ====================================================================

(function () {
  'use strict';
  var module = undefined, exports = undefined;
  var __scope = {};
  // === [1/2] Core Resolver ===
/**
 * core/resolver.js — 跨端免登录轻量音乐解析内核（v1.1.0）
 *
 * 设计特性：
 *   1. 纯明文、零外部依赖，支持通过 httpAdapter 适配 LX / Baka / MusicFree / Ceru；
 *   2. 仅保留第 1/2/3 类免登录鉴权（零鉴权 / 静态公益 Key / 服务端免费 Token & 动态签名）；
 *   3. 声明式 SOURCE_ROUTES 配置表 + 可选远端热更新覆盖（disabledRoutes / xinghaiHost / overrides）；
 *   4. 阶梯延迟竞速 racePriority + EWMA 历史响应动态排序 + 全局并发闸门 + 快速连切自动中止旧请求；
 *   5. 全局 Host 冷却 + 内存 LRU 分段轻验活缓存（3 分钟秒返 / 3-15 分钟 1s Range:0-0 验活）；
 *   6. 64 字节二进制魔数 & FLAC STREAMINFO 头校验 + Content-Range 隐形 30s 试听/假无损拦截；
 *   7. 跨平台同曲换源兜底（本平台全失败时自动匹配酷我/咪咕同曲，时长误差 ≤ 3 秒）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.__LX_LITE_RESOLVER__ = factory();
  }
})(__scope, function () {
  'use strict';

  var VERSION = '1.2.0';
  var _setTimeout = typeof setTimeout === 'function' ? setTimeout : null;
  var _clearTimeout = typeof clearTimeout === 'function' ? clearTimeout : function () {};

  function createSignal(parent) {
    var listeners = [];
    var sig = {
      _aborted: false,
      get aborted() { return this._aborted || !!(parent && parent.aborted); },
      set aborted(v) {
        if (v && !this._aborted) {
          this._aborted = true;
          var list = listeners.splice(0);
          for (var i = 0; i < list.length; i++) {
            try { list[i](); } catch (_) {}
          }
        }
      },
      onAbort: function (fn) {
        if (typeof fn !== 'function') return function () {};
        if (this.aborted) { try { fn(); } catch (_) {} return function () {}; }
        listeners.push(fn);
        return function () {
          var idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    };
    if (parent && typeof parent.onAbort === 'function') {
      parent.onAbort(function () { sig.aborted = true; });
    }
    return sig;
  }

  // ==================== 默认运行参数 ====================
  var DEFAULT_CONFIG = {
    mode: 'fast',                      // 'fast' | 'quality'
    crossPlatformFallback: true,       // 原平台全失败时跨平台换酷我/咪咕同曲
    debugLog: false,
    requestTimeoutMs: 6500,
    probeTimeoutMs: 1800,
    recheckTimeoutMs: 1000,            // 缓存 3-15 分钟轻验活超时
    totalTimeoutMs: 11000,
    raceHeadroomMs: 450,               // 第 1 顺位先跑 700ms
    raceStepMs: 250,                   // 后续顺位每隔 250ms 递增发车
    raceMaxDelayMs: 1200,
    maxConcurrentHttp: 12,              // 全局并发请求闸门
    abortPreviousOnSwitch: true,       // 快速连点切歌自动中止上一首未完成取链
    cooldownMs: 20 * 60 * 1000,
    cooldownFailures: 2,
    cacheFreshMs: 3 * 60 * 1000,       // 3 分钟内直接秒返
    cacheTtlMs: 15 * 60 * 1000,        // 3-15 分钟先做 Range:0-0 验活
    cacheMaxEntries: 200,
    enableBinaryProbe: true,
    trialMinDurationSec: 90,           // 歌曲时长 > 90s 且体积 < 600KB 判为 30s 试听
    trialMaxBytes: 600 * 1024,
    trial60sMinDurationSec: 120,
    trial60sMaxBytes: Math.round(2.2 * 1024 * 1024), // 拦截酷狗等 60s VIP 试听 M4A (~1.57MB)
    losslessMinDurationSec: 120,       // 歌曲时长 > 120s 且 flac 体积 < 5MB 判为假无损
    losslessMinBytes: 5 * 1024 * 1024,
    xinghaiHost: 'yy.kxwa.top',
    disabledRoutes: [],
    routeOverrides: {},
  };

  var PLATFORM_QUALITIES = {
    wy: ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master'],
    tx: ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'],
    kw: ['128k', '320k', 'flac'],
    kg: ['128k', '320k', 'flac', 'hires', 'atmos', 'master'],
    mg: ['128k', '320k', 'flac'],
    qs: ['128k', '320k', 'flac', 'spatial', 'hires'],
  };

  var QUALITY_FALLBACK = {
    master: ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '128k'],
    atmos_plus: ['atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '128k'],
    atmos: ['atmos', 'hires', 'flac24bit', 'flac', '320k', '128k'],
    spatial: ['spatial', 'hires', 'flac', '320k', '128k'],
    hires: ['hires', 'flac24bit', 'flac', '320k', '128k'],
    flac24bit: ['flac24bit', 'hires', 'flac', '320k', '128k'],
    flac: ['flac', '320k', '128k'],
    '320k': ['320k', '128k'],
    '128k': ['128k'],
  };

  var LOSSLESS_SET = { flac: 1, flac24bit: 1, hires: 1, atmos: 1, atmos_plus: 1, master: 1, spatial: 1 };

  var MEDIA_HOST_ALLOWLIST = [
    /\.qq\.com$/i, /\.qqmusic\.qq\.com$/i, /\.kuwo\.cn$/i, /^175\.27\.166\.236$/,
    /\.126\.net$/i, /\.163\.com$/i, /\.163cn\.tv$/i, /\.migu\.cn$/i, /\.msstatic\.com$/i,
    /\.kugou\.com$/i, /\.kugou\.net$/i, /\.kgimg\.com$/i, /\.bdycdn\.(com|cn)$/i,
    /(^|\.)haitangw\.(cc|net)$/i, /(^|\.)kxwa\.top$/i, /(^|\.)nianxinxz\.com$/i,
    /(^|\.)wwwweb\.top$/i, /(^|\.)oiapi\.net$/i, /(^|\.)vkeys\.cn$/i,
    /(^|\.)vsaa\.cn$/i, /(^|\.)xfabe\.com$/i, /(^|\.)gdstudio\.xyz$/i,
    /(^|\.)douyinvod\.com$/i, /(^|\.)douyin\.com$/i, /(^|\.)zjcdn\.com$/i,
    /(^|\.)bytecdn\.cn$/i, /(^|\.)bytedance\.com$/i, /(^|\.)pstatp\.com$/i, /(^|\.)snssdk\.com$/i,
  ];

  // ==================== 纯 JS 工具层 ====================
  function safeJsonParse(val) {
    if (val === null || val === undefined) return null;
    if (typeof val === 'object') return val;
    if (typeof val !== 'string') return null;
    var s = val.trim();
    if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
    try { return JSON.parse(s); } catch (_) { return null; }
  }

  // 兼容酷我 r.s 返回的单引号类 JSON（绝不使用 eval）
  function parseLooseJson(text) {
    var strict = safeJsonParse(text);
    if (strict) return strict;
    if (typeof text !== 'string') return null;
    var fixed = text.replace(/'/g, '"');
    try { return JSON.parse(fixed); } catch (_) { return null; }
  }

  function getByPath(obj, path) {
    if (!obj || typeof obj !== 'object' || !path) return undefined;
    var cur = obj;
    var parts = String(path).split('.');
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function normalizeUrl(val) {
    if (typeof val !== 'string') return '';
    var s = val.trim();
    if (!s) return '';
    if (/^\/\//.test(s)) s = 'https:' + s;
    if (!/^https?:\/\/[^\s]+$/i.test(s)) return '';
    if (s.length > 2048) return '';
    return s;
  }

  function extractHost(url) {
    var m = String(url || '').match(/^https?:\/\/([^/?#:]+)/i);
    return m ? m[1].toLowerCase() : '';
  }

  function isAllowedMediaHost(url) {
    var host = extractHost(url);
    if (!host || host.indexOf('.') < 0) return false;
    for (var i = 0; i < MEDIA_HOST_ALLOWLIST.length; i++) {
      if (MEDIA_HOST_ALLOWLIST[i].test(host)) return true;
    }
    return false;
  }

  function pickUrl(body, fields) {
    var direct = normalizeUrl(body);
    if (direct) return direct;
    var obj = safeJsonParse(body);
    if (!obj || typeof obj !== 'object') return '';
    var list = fields && fields.length ? fields : ['url', 'data.url', 'music_url', 'play_url'];
    for (var i = 0; i < list.length; i++) {
      var u = normalizeUrl(getByPath(obj, list[i]));
      if (u) return u;
    }
    return '';
  }

  function fillTemplate(tpl, vars) {
    if (typeof tpl === 'string') {
      return tpl.replace(/\{(\w+)\}/g, function (_, k) {
        var v = vars[k];
        return v === undefined || v === null ? '' : encodeURIComponent(String(v));
      });
    }
    if (Array.isArray(tpl)) return tpl.map(function (v) { return fillTemplate(v, vars); });
    if (tpl && typeof tpl === 'object') {
      var out = {};
      var keys = Object.keys(tpl);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var rawVal = tpl[key];
        if (typeof rawVal === 'string') {
          out[key] = rawVal.replace(/\{(\w+)\}/g, function (_, k) {
            var v = vars[k];
            return v === undefined || v === null ? '' : String(v);
          });
        } else {
          out[key] = fillTemplate(rawVal, vars);
        }
      }
      return out;
    }
    return tpl;
  }

  function randomStr(len) {
    var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var s = '';
    for (var i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }

  function cleanSongId(source, info, quality) {
    info = info || {};
    var meta = info.meta || {};
    if (source === 'kg') {
      if (info._types && info._types[quality] && info._types[quality].hash) {
        return String(info._types[quality].hash).trim();
      }
      if (Array.isArray(info.types)) {
        for (var i = 0; i < info.types.length; i++) {
          if (info.types[i] && info.types[i].type === quality && info.types[i].hash) {
            return String(info.types[i].hash).trim();
          }
        }
      }
      return String(info.hash || meta.hash || info.songmid || info.id || '').trim();
    }
    if (source === 'kw') {
      var kwRaw = String(info.rid || info.songmid || meta.songId || info.id || info.hash || '').trim();
      return kwRaw.replace(/^MUSIC_/i, '');
    }
    if (source === 'mg') {
      return String(info.copyrightId || meta.copyrightId || info.songmid || info.id || '').trim();
    }
    if (source === 'qs') {
      var qsMeta = meta.qs || {};
      return String(qsMeta.id || info.songmid || info.id || info.track_id || '').trim();
    }
    return String(info.songmid || info.strMediaMid || info.mediaMid || meta.songId || info.id || info.hash || '').trim();
  }

  function normalizeTitle(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/&nbsp;/gi, '')
      .replace(/[（(【\[].*?[)）\]】]/g, '')
      .replace(/[·・~～_\-\s]+/g, '');
  }

  function normalizeArtist(str) {
    return String(str || '')
      .toLowerCase()
      .split(/[、，,/&|;]|feat\.?|ft\.?/i)[0]
      .replace(/\s+/g, '');
  }

  function parseDurationSec(info) {
    if (!info) return 0;
    var val = info.interval || info.duration || info.DURATION || 0;
    if (typeof val === 'string' && val.indexOf(':') >= 0) {
      var parts = val.split(':').map(Number);
      if (parts.length === 2 && isFinite(parts[0]) && isFinite(parts[1])) return parts[0] * 60 + parts[1];
      if (parts.length === 3 && isFinite(parts[0])) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    var n = Number(val) || 0;
    return n > 10000 ? Math.round(n / 1000) : Math.round(n);
  }

  function formatDuration(ms) {
    var n = Number(ms) || 0;
    var sec = n > 10000 ? Math.floor(n / 1000) : Math.floor(n);
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function compareSemver(a, b) {
    var pa = String(a || '').replace(/^v/i, '').split('.').map(Number);
    var pb = String(b || '').replace(/^v/i, '').split('.').map(Number);
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) {
      var na = pa[i] || 0;
      var nb = pb[i] || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }

  // ==================== 纯 JS SHA256 ====================
  function sha256(ascii) {
    function rightRotate(value, amount) {
      return (value >>> amount) | (value << (32 - amount));
    }
    var mathPow = Math.pow;
    var maxWord = mathPow(2, 32);
    var result = '';
    var words = [];
    var asciiBitLength = ascii.length * 8;
    var hash = sha256._h = sha256._h || [];
    var k = sha256._k = sha256._k || [];
    var primeCounter = k.length;
    var isComposite = {};
    for (var candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (var i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
      }
    }
    var h = hash.slice(0, 8);
    ascii += '\x80';
    while ((ascii.length % 64) - 56) ascii += '\x00';
    for (var idx = 0; idx < ascii.length; idx++) {
      var code = ascii.charCodeAt(idx);
      words[idx >> 2] |= code << ((3 - idx) % 4) * 8;
    }
    words[words.length] = (asciiBitLength / maxWord) | 0;
    words[words.length] = asciiBitLength;
    for (var j = 0; j < words.length;) {
      var w = words.slice(j, (j += 16));
      var oldHash = h.slice(0);
      for (var r = 0; r < 64; r++) {
        var w15 = w[r - 15], w2 = w[r - 2];
        var a = h[0], e = h[4];
        var temp1 = h[7] +
          (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
          ((e & h[5]) ^ (~e & h[6])) +
          k[r] +
          (w[r] = r < 16 ? w[r] : (
            w[r - 16] +
            (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
            w[r - 7] +
            (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
          ) | 0);
        var temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) +
          ((a & h[1]) ^ (a & h[2]) ^ (h[1] & h[2]));
        h = [(temp1 + temp2) | 0].concat(h);
        h[4] = (h[4] + temp1) | 0;
        h.pop();
      }
      for (var c = 0; c < 8; c++) h[c] = (h[c] + oldHash[c]) | 0;
    }
    for (var p = 0; p < 8; p++) {
      for (var s = 3; s + 1; s--) {
        var b = (h[p] >> (s * 8)) & 255;
        result += (b < 16 ? '0' : '') + b.toString(16);
      }
    }
    return result;
  }

  // ==================== 纯 JS MD5（供酷狗 v5 官方签名直连，兼容 QuickJS/移动端） ====================
  function md5(str) {
    function cmn(q, a, b, x, s, t) {
      a = (((a + q) | 0) + ((x + t) | 0)) | 0;
      return (((a << s) | (a >>> (32 - s))) + b) | 0;
    }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | ((~b) & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & (~d)), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | (~d)), a, b, x, s, t); }
    function md5blk(s) {
      var blks = [];
      for (var i = 0; i < 64; i += 4) {
        blks[i >> 2] = s.charCodeAt(i) + (s.charCodeAt(i + 1) << 8) + (s.charCodeAt(i + 2) << 16) + (s.charCodeAt(i + 3) << 24);
      }
      return blks;
    }
    function md5cycle(x, k) {
      var a = x[0], b = x[1], c = x[2], d = x[3];
      a = ff(a, b, c, d, k[0], 7, -680876936); d = ff(d, a, b, c, k[1], 12, -389564586); c = ff(c, d, a, b, k[2], 17, 606105819); b = ff(b, c, d, a, k[3], 22, -1044525330);
      a = ff(a, b, c, d, k[4], 7, -176418897); d = ff(d, a, b, c, k[5], 12, 1200080426); c = ff(c, d, a, b, k[6], 17, -1473231341); b = ff(b, c, d, a, k[7], 22, -45705983);
      a = ff(a, b, c, d, k[8], 7, 1770035416); d = ff(d, a, b, c, k[9], 12, -1958414417); c = ff(c, d, a, b, k[10], 17, -42063); b = ff(b, c, d, a, k[11], 22, -1990404162);
      a = ff(a, b, c, d, k[12], 7, 1804603682); d = ff(d, a, b, c, k[13], 12, -40341101); c = ff(c, d, a, b, k[14], 17, -1502002290); b = ff(b, c, d, a, k[15], 22, 1236535329);
      a = gg(a, b, c, d, k[1], 5, -165796510); d = gg(d, a, b, c, k[6], 9, -1069501632); c = gg(c, d, a, b, k[11], 14, 643717713); b = gg(b, c, d, a, k[0], 20, -373897302);
      a = gg(a, b, c, d, k[5], 5, -701558691); d = gg(d, a, b, c, k[10], 9, 38016083); c = gg(c, d, a, b, k[15], 14, -660478335); b = gg(b, c, d, a, k[4], 20, -405537848);
      a = gg(a, b, c, d, k[9], 5, 568446438); d = gg(d, a, b, c, k[14], 9, -1019803690); c = gg(c, d, a, b, k[3], 14, -187363961); b = gg(b, c, d, a, k[8], 20, 1163531501);
      a = gg(a, b, c, d, k[13], 5, -1444681467); d = gg(d, a, b, c, k[2], 9, -51403784); c = gg(c, d, a, b, k[7], 14, 1735328473); b = gg(b, c, d, a, k[12], 20, -1926607734);
      a = hh(a, b, c, d, k[5], 4, -378558); d = hh(d, a, b, c, k[8], 11, -2022574463); c = hh(c, d, a, b, k[11], 16, 1839030562); b = hh(b, c, d, a, k[14], 23, -35309556);
      a = hh(a, b, c, d, k[1], 4, -1530992060); d = hh(d, a, b, c, k[4], 11, 1272893353); c = hh(c, d, a, b, k[7], 16, -155497632); b = hh(b, c, d, a, k[10], 23, -1094730640);
      a = hh(a, b, c, d, k[13], 4, 681279174); d = hh(d, a, b, c, k[0], 11, -358537222); c = hh(c, d, a, b, k[3], 16, -722521979); b = hh(b, c, d, a, k[6], 23, 76029189);
      a = hh(a, b, c, d, k[9], 4, -640364487); d = hh(d, a, b, c, k[12], 11, -421815835); c = hh(c, d, a, b, k[15], 16, 530742520); b = hh(b, c, d, a, k[2], 23, -995338651);
      a = ii(a, b, c, d, k[0], 6, -198630844); d = ii(d, a, b, c, k[7], 10, 1126891415); c = ii(c, d, a, b, k[14], 15, -1416354905); b = ii(b, c, d, a, k[5], 21, -57434055);
      a = ii(a, b, c, d, k[12], 6, 1700485571); d = ii(d, a, b, c, k[3], 10, -1894986606); c = ii(c, d, a, b, k[10], 15, -1051523); b = ii(b, c, d, a, k[1], 21, -2054922799);
      a = ii(a, b, c, d, k[8], 6, 1873313359); d = ii(d, a, b, c, k[15], 10, -30611744); c = ii(c, d, a, b, k[6], 15, -1560198380); b = ii(b, c, d, a, k[13], 21, 1309151649);
      a = ii(a, b, c, d, k[4], 6, -145523070); d = ii(d, a, b, c, k[11], 10, -1120210379); c = ii(c, d, a, b, k[2], 15, 718787259); b = ii(b, c, d, a, k[9], 21, -343485551);
      x[0] = (a + x[0]) | 0; x[1] = (b + x[1]) | 0; x[2] = (c + x[2]) | 0; x[3] = (d + x[3]) | 0;
    }
    var raw = String(str), s = '';
    for (var u = 0; u < raw.length; u++) {
      var cp = raw.charCodeAt(u);
      if (cp < 0x80) s += String.fromCharCode(cp);
      else if (cp < 0x800) s += String.fromCharCode(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else s += String.fromCharCode(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    var n = s.length, state = [1732584193, -271733879, -1732584194, 271733878], i;
    for (i = 64; i <= n; i += 64) md5cycle(state, md5blk(s.substring(i - 64, i)));
    s = s.substring(i - 64);
    var tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (i = 0; i < s.length; i++) tail[i >> 2] |= s.charCodeAt(i) << ((i % 4) << 3);
    tail[i >> 2] |= 0x80 << ((i % 4) << 3);
    if (i > 55) { md5cycle(state, tail); tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; }
    tail[14] = n * 8;
    md5cycle(state, tail);
    var hex = '0123456789abcdef', out = '';
    for (i = 0; i < 4; i++) {
      for (var j = 0; j < 4; j++) {
        out += hex.charAt((state[i] >> (j * 8 + 4)) & 0x0f) + hex.charAt((state[i] >> (j * 8)) & 0x0f);
      }
    }
    return out;
  }

  // ==================== 二进制魔数、FLAC 头与 Content-Range 校验 ====================
  function toBytes(input) {
    if (!input) return null;
    if (input instanceof Uint8Array) return input;
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (typeof input === 'string') {
      var arr = new Uint8Array(Math.min(input.length, 64));
      for (var i = 0; i < arr.length; i++) arr[i] = input.charCodeAt(i) & 0xff;
      return arr;
    }
    return null;
  }

  function isTextLike(bytes) {
    if (!bytes || bytes.length < 4) return true;
    var head = '';
    for (var i = 0; i < Math.min(bytes.length, 16); i++) head += String.fromCharCode(bytes[i]);
    var t = head.trim().toLowerCase();
    return t.indexOf('<!doctype') === 0 || t.indexOf('<html') === 0 || t.indexOf('<?xml') === 0 || t[0] === '{';
  }

  function detectAudioMagic(bytes) {
    if (!bytes || bytes.length < 4) return '';
    var s = '';
    for (var i = 0; i < Math.min(bytes.length, 12); i++) s += String.fromCharCode(bytes[i]);
    if (s.indexOf('fLaC') === 0) return 'flac';
    if (s.indexOf('ID3') === 0) return 'mp3';
    if (s.indexOf('OggS') === 0) return 'ogg';
    if (s.indexOf('RIFF') === 0) return 'wav';
    if (s.indexOf('ftyp') === 4) return 'm4a';
    if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
    return '';
  }

  function parseFlacStreamInfo(bytes) {
    if (!bytes || bytes.length < 42) return null;
    if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'fLaC') return null;
    var sampleRate = (bytes[18] << 12) | (bytes[19] << 4) | (bytes[20] >> 4);
    var channels = 1 + ((bytes[20] >> 1) & 0x07);
    var bitsPerSample = 1 + (((bytes[20] & 0x01) << 4) | (bytes[21] >> 4));
    return sampleRate && bitsPerSample ? { sampleRate: sampleRate, channels: channels, bitsPerSample: bitsPerSample } : null;
  }

  function parseTotalBytes(headers) {
    if (!headers || typeof headers !== 'object') return 0;
    var cr = headers['content-range'] || headers['Content-Range'] || '';
    var m = String(cr).match(/\/(\d+)\s*$/);
    if (m) return Number(m[1]) || 0;
    var cl = headers['content-length'] || headers['Content-Length'] || '';
    var n = Number(cl);
    return isFinite(n) && n > 64 ? n : 0;
  }

  function looksLikeTrialUrl(url) {
    var u = String(url || '');
    if (/(?:freeTrialInfo|trial=1|preview=1)/i.test(u)) return true;
    // QQ 60s 试听片段（RS01/RS02 前缀）
    if (/\/(?:RS\d{2})[0-9A-Za-z]+\.(?:mp3|flac|m4a|aac)/i.test(u)) return true;
    // 酷我试听片段（bitrate$1 / bitrate$0）
    if (/bitrate\$(?:0|1)(?:\b|[^\d])/i.test(u)) return true;
    return false;
  }

  // ==================== 创建解析器实例 ====================
  function createResolver(options) {
    options = options || {};
    var cfg = Object.assign({}, DEFAULT_CONFIG, options.config || {});
    var httpAdapter = options.httpAdapter;
    if (!httpAdapter || typeof httpAdapter.request !== 'function') {
      throw new Error('createResolver requires httpAdapter.request');
    }

    function dbg() {
      if (!cfg.debugLog || typeof console === 'undefined') return;
      var args = ['[LX-Lite]'];
      for (var i = 0; i < arguments.length; i++) args.push(arguments[i]);
      console.log.apply(console, args);
    }

    var urlCache = new Map();
    var inflight = new Map();
    var hostHealth = new Map();
    var routeStats = new Map();
    var xhState = { deviceId: '', token: '', ts: 0, promise: null };

    // ---------- 全局并发闸门 + 快速连切中止控制 ----------
    var activeHttp = 0;
    var httpQueue = [];
    var activeTrackSignal = null;
    var activeTrackKey = '';
    var lastResolveAt = 0;
    var burstModeUntil = 0;

    function drainQueue() {
      while (activeHttp < cfg.maxConcurrentHttp && httpQueue.length > 0) {
        var job = httpQueue.shift();
        if (job.signal && job.signal.aborted) {
          job.reject(new Error('aborted'));
          continue;
        }
        activeHttp++;
        (function (current) {
          Promise.resolve()
            .then(function () { return httpAdapter.request(current.req); })
            .then(function (res) { activeHttp--; drainQueue(); current.resolve(res); })
            .catch(function (err) { activeHttp--; drainQueue(); current.reject(err); });
        })(job);
      }
    }

    function doRequest(reqOpts) {
      var req = {
        url: reqOpts.url,
        method: reqOpts.method || 'GET',
        headers: reqOpts.headers || {},
        body: reqOpts.body,
        timeout: reqOpts.timeout || cfg.requestTimeoutMs,
        signal: reqOpts.signal,
        binary: !!reqOpts.binary,
      };
      if (reqOpts.signal && reqOpts.signal.aborted) {
        return Promise.reject(new Error('aborted'));
      }
      // 高优先级请求（音频探针 / 缓存验活 / 星海令牌）直通，绕过普通并发队列防队头阻塞
      if (reqOpts.priority) {
        return Promise.resolve().then(function () { return httpAdapter.request(req); });
      }
      return new Promise(function (resolve, reject) {
        var job = { req: req, signal: reqOpts.signal, resolve: resolve, reject: reject };
        if (reqOpts.signal && typeof reqOpts.signal.onAbort === 'function') {
          reqOpts.signal.onAbort(function () {
            var idx = httpQueue.indexOf(job);
            if (idx >= 0) {
              httpQueue.splice(idx, 1);
              reject(new Error('aborted'));
            }
          });
        }
        httpQueue.push(job);
        drainQueue();
      });
    }

    function isHostCooling(host) {
      if (!host) return false;
      var st = hostHealth.get(host);
      return !!(st && st.coolUntil > Date.now());
    }

    function markHostResult(host, ok, isHardLimit) {
      if (!host) return;
      var st = hostHealth.get(host) || { failCount: 0, coolUntil: 0 };
      if (ok) {
        st.failCount = 0;
        st.coolUntil = 0;
      } else {
        st.failCount += 1;
        if (isHardLimit || st.failCount >= cfg.cooldownFailures) {
          st.coolUntil = Date.now() + cfg.cooldownMs;
        }
      }
      hostHealth.set(host, st);
    }

    function recordRouteLatency(routeId, elapsedMs) {
      var st = routeStats.get(routeId) || { ewma: elapsedMs, count: 0 };
      st.ewma = st.count === 0 ? elapsedMs : Math.round(st.ewma * 0.7 + elapsedMs * 0.3);
      st.count += 1;
      routeStats.set(routeId, st);
    }

    function cachePut(key, url) {
      urlCache.delete(key);
      urlCache.set(key, { url: url, at: Date.now() });
      while (urlCache.size > cfg.cacheMaxEntries) {
        urlCache.delete(urlCache.keys().next().value);
      }
    }

    // 分段轻验活：3 分钟内秒返，3-15 分钟用 1s Range:0-0 验活
    async function cacheGetWithRecheck(key, signal) {
      var hit = urlCache.get(key);
      if (!hit) return '';
      var age = Date.now() - hit.at;
      if (age > cfg.cacheTtlMs) {
        urlCache.delete(key);
        return '';
      }
      if (age <= cfg.cacheFreshMs) {
        urlCache.delete(key);
        urlCache.set(key, hit);
        dbg('LRU秒返:', key);
        return hit.url;
      }
      // 3-15 分钟：1 秒轻探活
      try {
        var r = await doRequest({
          url: hit.url,
          method: 'GET',
          timeout: cfg.recheckTimeoutMs,
          headers: { Range: 'bytes=0-0', 'User-Agent': 'Mozilla/5.0' },
          signal: signal,
          binary: true,
          priority: true,
        });
        var sc = Number(r.statusCode || 0);
        if (sc >= 200 && sc < 400) {
          hit.at = Date.now();
          urlCache.delete(key);
          urlCache.set(key, hit);
          dbg('LRU轻验活通过:', key);
          return hit.url;
        }
      } catch (_) {}
      urlCache.delete(key);
      dbg('LRU缓存已过期，重新取链:', key);
      return '';
    }

    // ---------- 远端热更新配置加载（2 秒超时，失败无缝回退本地表） ----------
    async function applyRemoteConfig(remoteUrl) {
      if (!remoteUrl || !normalizeUrl(remoteUrl)) return null;
      try {
        var resp = await doRequest({
          url: remoteUrl,
          method: 'GET',
          timeout: 2000,
          headers: { 'User-Agent': 'LX-Lite-Source/' + VERSION, Accept: 'application/json' },
        });
        var data = safeJsonParse(resp.body);
        if (!data || typeof data !== 'object') return null;
        if (typeof data.xinghaiHost === 'string' && data.xinghaiHost.trim()) {
          cfg.xinghaiHost = data.xinghaiHost.trim();
        }
        if (Array.isArray(data.disabledRoutes)) {
          cfg.disabledRoutes = data.disabledRoutes.slice();
        }
        if (data.routeOverrides && typeof data.routeOverrides === 'object') {
          cfg.routeOverrides = Object.assign({}, cfg.routeOverrides, data.routeOverrides);
        }
        dbg('已加载远端热配置:', remoteUrl);
        if (data.version && compareSemver(data.version, VERSION) > 0 && data.updateUrl) {
          return {
            version: data.version,
            log: data.updateLog || ('发现新版本 v' + data.version),
            updateUrl: data.updateUrl,
          };
        }
      } catch (e) {
        dbg('远端热配置拉取跳过:', e && e.message);
      }
      return null;
    }

    // ---------- 星海服务端签发 X-Token（Single-Flight 并发锁 + 4 分钟 TTL） ----------
    async function ensureXinghaiToken(force) {
      if (!force && xhState.token && (Date.now() - xhState.ts) < 4 * 60 * 1000) {
        return xhState.token;
      }
      if (!xhState.deviceId) {
        xhState.deviceId = 'lx-lite-' + randomStr(6) + Date.now().toString(36).slice(-4);
      }
      if (!xhState.promise) {
        xhState.promise = (async function () {
          try {
            var tkUrl = 'https://' + cfg.xinghaiHost + '/lx/api/token.php?device_id=' + encodeURIComponent(xhState.deviceId);
            var resp = await doRequest({
              url: tkUrl,
              method: 'GET',
              timeout: 5000,
              headers: { 'User-Agent': 'lx-music', 'X-Client': 'LX-Lite-Source/' + VERSION },
              priority: true,
            });
            var data = safeJsonParse(resp.body);
            var tk = data && data.data && data.data.token;
            if (typeof tk === 'string' && tk) {
              xhState.token = tk;
              xhState.ts = Date.now();
              return tk;
            }
          } catch (_) {}
          return '';
        })().then(function (v) { xhState.promise = null; return v; }, function (e) { xhState.promise = null; throw e; });
      }
      return xhState.promise;
    }

    // ---------- 64 字节二进制魔数 + FLAC 头 + Content-Range 试听/假无损校验 ----------
    async function verifyMediaUrl(url, source, quality, musicInfo, signal) {
      var clean = normalizeUrl(url);
      if (!clean) throw new Error('无效音频URL');
      if (looksLikeTrialUrl(clean)) throw new Error('拦截试听片段URL');
      if (!cfg.enableBinaryProbe) return clean;
      if (signal && signal.aborted) throw new Error('aborted');

      try {
        var resp = await doRequest({
          url: clean,
          method: 'GET',
          timeout: cfg.probeTimeoutMs,
          headers: { Range: 'bytes=0-63', 'User-Agent': 'Mozilla/5.0' },
          signal: signal,
          binary: true,
          priority: true,
        });
        var status = Number(resp.statusCode || 0);
        if (status < 200 || status >= 400) {
          throw new Error('音频探针HTTP ' + status);
        }
        var headers = resp.headers || {};
        var ct = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
        if (ct.indexOf('text/html') >= 0 || ct.indexOf('application/json') >= 0) {
          throw new Error('响应为非音频内容: ' + ct);
        }

        var bytes = toBytes(resp.rawBytes !== undefined ? resp.rawBytes : resp.body);
        var magic = '';
        if (bytes && bytes.length >= 4) {
          if (isTextLike(bytes)) throw new Error('响应体为HTML/JSON报错文本');
          magic = detectAudioMagic(bytes);
        }

        // Content-Range 总字节数校验（隐形 30s 试听、酷狗 60s M4A 试听 & 假无损）
        var totalBytes = parseTotalBytes(headers);
        var durSec = parseDurationSec(musicInfo);
        var isM4a = magic === 'm4a' || ct.indexOf('mp4') >= 0 || ct.indexOf('m4a') >= 0 || /\.m4a(\?|$)/i.test(clean);
        if (totalBytes > 0 && durSec > cfg.trialMinDurationSec && totalBytes < cfg.trialMaxBytes) {
          throw new Error('拦截隐形试听片段(' + Math.round(totalBytes / 1024) + 'KB/' + durSec + 's)');
        }
        if (
          totalBytes > 0 &&
          totalBytes < cfg.trial60sMaxBytes &&
          (
            (durSec > cfg.trial60sMinDurationSec && (source === 'kg' || isM4a || LOSSLESS_SET[quality])) ||
            (durSec === 0 && LOSSLESS_SET[quality] && (source === 'kg' || isM4a))
          )
        ) {
          throw new Error('拦截60s试听片段(' + (totalBytes / 1048576).toFixed(2) + 'MB/' + (durSec || '?') + 's)');
        }
        if (
          cfg.mode === 'quality' &&
          LOSSLESS_SET[quality] &&
          totalBytes > 0 &&
          durSec > cfg.losslessMinDurationSec &&
          totalBytes < cfg.losslessMinBytes
        ) {
          throw new Error('拦截假无损(' + (totalBytes / 1048576).toFixed(1) + 'MB/' + durSec + 's)');
        }

        if (bytes && bytes.length >= 4) {
          if (magic === 'flac' && cfg.mode === 'quality' && (quality === 'hires' || quality === 'flac24bit')) {
            var finfo = parseFlacStreamInfo(bytes);
            if (finfo && finfo.bitsPerSample < 24 && finfo.sampleRate <= 48000) {
              throw new Error('拦截假HiRes(' + finfo.bitsPerSample + 'bit/' + finfo.sampleRate + 'Hz)');
            }
          }
        }
      } catch (err) {
        var msg = String((err && err.message) || err);
        if (/音频探针HTTP|非音频|报错文本|拦截隐形试听|拦截60s试听|拦截假无损|拦截假HiRes|aborted/i.test(msg)) throw err;
        if (!isAllowedMediaHost(clean)) throw err;
      }
      return clean;
    }

    // ==================== 声明式六平台去重后端表（SOURCE_ROUTES） ====================
    var HYW_KEY = '6C1F-53W0-GRKI-EVFG';
    var CYAPI_KEY = '1ffdf5733f5d538760e63d7e46ba17438d9f7b9dfc18c51be1109386fd74c3a1';
    var GD_PARAMS = 'use_xbridge3=true&loader_name=forest&need_sec_link=1&sec_link_scene=im&theme=light';
    var VKEYS_TX_Q = { '128k': '6', '320k': '8', flac: '10', flac24bit: '11', hires: '11', atmos: '13', atmos_plus: '13', master: '14' };
    var WY_LEVEL_MAP = { '128k': 'standard', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires', hires: 'hires', atmos: 'jyeffect', master: 'jymaster' };

    function isRouteDisabled(routeId) {
      var list = cfg.disabledRoutes || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i] === routeId) return true;
      }
      return false;
    }

    function makeXinghaiRoute(id, backendSource, qualityMap) {
      return {
        id: id,
        getHost: function () { return cfg.xinghaiHost; },
        supported: Object.keys(qualityMap),
        run: async function (source, info, quality, signal) {
          var songId = cleanSongId(source, info, quality);
          if (!songId) throw new Error('缺少歌曲ID');
          var q = qualityMap[quality];
          if (!q) throw new Error('星海不支持音质 ' + quality);
          var tk = await ensureXinghaiToken(false);
          var params = backendSource === 'kg'
            ? { source: 'kg', quality: q, mainHash: songId, songmid: info.songmid || info.id || '' }
            : { source: backendSource, songmid: songId, quality: q, name: info.name || '', singer: info.singer || '' };
          var qs = Object.keys(params).map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
          }).join('&');
          var url = 'https://' + cfg.xinghaiHost + '/lx/api/?' + qs;
          var execOnce = async function (tokenVal) {
            var headers = { 'User-Agent': 'lx-music', 'X-Client': 'LX-Lite-Source/' + VERSION };
            if (tokenVal) headers['X-Token'] = tokenVal;
            return doRequest({ url: url, method: 'GET', headers: headers, signal: signal });
          };
          var resp = await execOnce(tk);
          var data = safeJsonParse(resp.body);
          if (resp.statusCode === 403 || (data && data.auth && data.auth.refresh)) {
            tk = await ensureXinghaiToken(true);
            resp = await execOnce(tk);
            data = safeJsonParse(resp.body);
          }
          if (!data || Number(data.code) !== 200) {
            throw new Error((data && data.msg) || ('星海HTTP ' + resp.statusCode));
          }
          if (backendSource === 'qs') {
            var d = data.data || {};
            var streamUrl = d.url || d.source_url || '';
            if (streamUrl && d.key && !/[?&]key=/.test(streamUrl)) {
              streamUrl += (streamUrl.indexOf('?') >= 0 ? '&' : '?') + 'key=' + encodeURIComponent(d.key);
            }
            if (!streamUrl) throw new Error('星海汽水未返回直链');
            return streamUrl;
          }
          if (!data.url) throw new Error('星海未返回url');
          return data.url;
        },
      };
    }

    function makeDeclarativeRoute(def) {
      return {
        id: def.id,
        getHost: function () {
          var ov = cfg.routeOverrides && cfg.routeOverrides[def.id];
          return (ov && ov.host) || def.host || extractHost((ov && ov.api) || def.api);
        },
        supported: def.quality ? Object.keys(def.quality) : null,
        run: async function (source, info, quality, signal) {
          var ov = (cfg.routeOverrides && cfg.routeOverrides[def.id]) || {};
          var apiTpl = ov.api || def.api;
          var q = def.quality ? def.quality[quality] : quality;
          if (def.quality && !q) throw new Error(def.id + '不支持音质 ' + quality);
          var idVal = cleanSongId(source, info, quality);
          var keyword = String((info.name || '') + (info.singer ? ' ' + info.singer : '')).trim();
          var vars = { id: idVal, quality: q, keyword: keyword };
          if (def.needId !== false && !idVal) throw new Error(def.id + '缺少歌曲ID');
          if (def.needKeyword && !keyword) throw new Error(def.id + '缺少歌名');
          var reqUrl = fillTemplate(apiTpl, vars);
          if (def.direct) return reqUrl;
          var mergedHeaders = Object.assign({}, def.headers || { 'User-Agent': 'Mozilla/5.0' }, ov.headers || {});
          var headers = fillTemplate(mergedHeaders, vars);
          var body = def.body ? fillTemplate(def.body, vars) : undefined;
          var resp = await doRequest({
            url: reqUrl,
            method: def.method || 'GET',
            headers: headers,
            body: body,
            signal: signal,
          });
          if (resp.statusCode === 429 || resp.statusCode === 403) {
            var limErr = new Error(def.id + '限流/拒绝(' + resp.statusCode + ')');
            limErr.hardLimit = true;
            throw limErr;
          }
          if (def.parse) {
            var customUrl = def.parse(safeJsonParse(resp.body) || resp.body, quality, resp);
            if (!customUrl) throw new Error(def.id + '未解析到URL');
            return customUrl;
          }
          var picked = pickUrl(resp.body, def.urlField);
          if (!picked) throw new Error(def.id + '无可用URL');
          return picked;
        },
      };
    }

    var SOURCE_ROUTES = {
      wy: [
        makeDeclarativeRoute({
          id: 'wy:gdstudio',
          api: 'https://music-api.gdstudio.xyz/api.php?' + GD_PARAMS + '&types=url&source=netease&id={id}&br={quality}',
          quality: { '128k': '128', '320k': '320', flac: '740', flac24bit: '999', hires: '999' },
          headers: { 'User-Agent': 'LX-Music-Mobile' },
          urlField: ['url', 'data.url'],
        }),
        makeDeclarativeRoute({
          id: 'wy:wwwweb',
          api: 'https://c.wwwweb.top/music/url',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'lx-music-desktop/2.10.1' },
          body: { source: 'wy', musicId: '{id}', quality: '{quality}' },
          quality: { '128k': '128k', '320k': '320k', flac: 'flac', flac24bit: 'flac24bit', hires: 'hires', atmos: 'atmos', master: 'master' },
          parse: function (d) { return d && Number(d.code) === 200 && d.url ? d.url : ''; },
        }),
        makeXinghaiRoute('wy:xinghai', 'wy', { '128k': '128k', '320k': '320k', flac: 'flac', hires: 'hires', atmos: 'atmos', master: 'master' }),
        makeDeclarativeRoute({
          id: 'wy:haitangw',
          api: 'https://musicserver.haitangw.cc/v1/music/resolve-url',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: { source: 'wy', rid: '{id}', level: '{quality}' },
          quality: WY_LEVEL_MAP,
          urlField: ['data.url', 'url'],
        }),
        makeDeclarativeRoute({
          id: 'wy:nianxin',
          api: 'https://mcp.nianxinxz.com/share/ceshi/wy.php?id={id}&level={quality}',
          quality: WY_LEVEL_MAP,
          parse: function (d) { return d && Number(d.code) === 200 && d.url ? d.url : ''; },
        }),
        makeDeclarativeRoute({
          id: 'wy:hyw',
          api: 'http://103.79.184.97/api/music/url?platform=wy&songId={id}&quality={quality}&key=' + HYW_KEY,
          headers: { 'User-Agent': 'lx-music-mobile/2.0.0', 'X-Card-Key': HYW_KEY },
          quality: { '128k': '128k', '320k': '320k', flac: 'flac', flac24bit: 'flac24bit', hires: 'hires' },
          urlField: ['url', 'data.url'],
        }),
        makeDeclarativeRoute({
          id: 'wy:outer128',
          api: 'https://music.163.com/song/media/outer/url?id={id}.mp3',
          quality: { '128k': '128k' },
          direct: true,
        }),
      ],

      tx: [
        {
          id: 'tx:vkeys_link',
          getHost: function () { return 'api.vkeys.cn'; },
          supported: ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'],
          run: async function (source, info, quality, signal) {
            var mid = cleanSongId(source, info, quality);
            if (!mid) throw new Error('tx:vkeys_link缺少mid');
            var qMap = {
              '128k': ['6'],
              '320k': ['8', '6'],
              flac: ['10', '8'],
              flac24bit: ['14', '13', '10'],
              hires: ['11', '14', '10'],
              atmos: ['13', '14', '10'],
              atmos_plus: ['13', '14', '10'],
              master: ['14', '13', '10'],
            };
            var cands = qMap[quality] || ['8', '6'];
            var ov = (cfg.routeOverrides && cfg.routeOverrides['tx:vkeys_link']) || {};
            var baseApi = ov.api || 'https://api.vkeys.cn/music/tencent/song/link?mid={id}&quality={quality}';
            var lastErr = '无可用直链';
            for (var i = 0; i < cands.length; i++) {
              if (signal && signal.aborted) throw new Error('aborted');
              var reqUrl = fillTemplate(baseApi, { id: mid, quality: cands[i] });
              var resp = await doRequest({
                url: reqUrl,
                method: 'GET',
                timeout: 5000,
                headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', Referer: 'https://y.qq.com/' },
                signal: signal,
              });
              var d = safeJsonParse(resp.body);
              var u = normalizeUrl(d && d.data && d.data.url);
              if (Number(d && d.code) !== 0 || !u) {
                lastErr = (d && d.message) || ('q=' + cands[i] + '无数据');
                continue;
              }
              if (d.data && d.data.quality && /消音|伴奏/.test(String(d.data.quality))) {
                lastErr = '非原曲伴奏';
                continue;
              }
              if (looksLikeTrialUrl(u)) {
                lastErr = 'RS试听片段';
                continue;
              }
              return u.replace(/^http:\/\//, 'https://');
            }
            throw new Error('tx:vkeys_link ' + lastErr);
          },
        },
        makeDeclarativeRoute({
          id: 'tx:vkeys',
          api: 'https://api.vkeys.cn/v2/music/tencent/geturl?mid={id}&quality={quality}',
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
          quality: VKEYS_TX_Q,
          parse: function (d) {
            if (!d || !d.data || !d.data.url) return '';
            if (d.data.quality && /消音|伴奏/.test(String(d.data.quality))) return '';
            return String(d.data.url).replace(/^http:\/\//, 'https://');
          },
        }),
        makeXinghaiRoute('tx:xinghai', 'qq', { '128k': '128k', '320k': '320k', flac: 'flac', hires: 'hires', atmos: 'atmos', atmos_plus: 'atmos_plus', master: 'master' }),
        makeDeclarativeRoute({
          id: 'tx:haitangw',
          api: 'https://musicserver.haitangw.cc/v1/music/resolve-url',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: { source: 'tx', rid: '{id}', level: '{quality}' },
          quality: { '128k': 'standard', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires', hires: 'hires', atmos: '1999', atmos_plus: '2999', master: 'jymaster' },
          urlField: ['data.url', 'url'],
        }),
        makeDeclarativeRoute({
          id: 'tx:hyw',
          api: 'http://103.79.184.97/api/music/url?source=tx&songId={id}&quality={quality}&key=' + HYW_KEY,
          headers: { 'User-Agent': 'Mozilla/5.0', 'X-Card-Key': HYW_KEY },
          quality: { '128k': '128k', '320k': '320k', flac: 'flac', flac24bit: 'flac24bit' },
          urlField: ['url', 'data.url'],
        }),
        makeDeclarativeRoute({
          id: 'tx:s01s',
          api: 'https://tang.api.s01s.cn/music_open_api.php?mid={id}',
          quality: { '128k': 'standard', '320k': 'hq', flac: 'sq', flac24bit: 'pq', hires: 'pq' },
          parse: function (d) {
            if (!d || typeof d !== 'object') return '';
            var fields = ['song_play_url_pq', 'song_play_url_sq', 'song_play_url_hq', 'song_play_url_standard', 'song_play_url'];
            for (var i = 0; i < fields.length; i++) {
              var u = normalizeUrl(d[fields[i]]);
              if (u) return u;
            }
            return '';
          },
        }),
        makeDeclarativeRoute({
          id: 'tx:cyapi',
          api: 'https://cyapi.top/API/qq_music.php?apikey=' + CYAPI_KEY + '&type=json&mid={id}&quality={quality}',
          quality: { '128k': '128k', '320k': '320k', flac: 'flac' },
          urlField: ['music_url', 'url', 'data.url'],
        }),
      ],

      kw: [
        makeDeclarativeRoute({
          id: 'kw:nmobi',
          api: 'http://nmobi.kuwo.cn/mobi.s?f=web&user=0&source=kwplayerhd_ar_6.6.6.6_tianbao_T1A_qirui.apk&type=convert_url_with_sign&rid={id}&br={quality}',
          headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36' },
          quality: { '128k': '128kmp3', '320k': '320kmp3', flac: '2000kflac' },
          urlField: ['data.url', 'url'],
        }),
        makeDeclarativeRoute({
          id: 'kw:mobi_jiakong',
          api: 'https://mobi.kuwo.cn/mobi.s?f=web&rid={id}&br={quality}&source=jiakong&type=convert_url_with_sign&surl=1',
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
          quality: { '128k': '128kmp3', '320k': '320kmp3', flac: '2000kflac' },
          urlField: ['data.surl', 'data.url', 'url'],
        }),
        makeXinghaiRoute('kw:xinghai', 'kw', { '128k': '128k', '320k': '320k', flac: 'flac' }),
        makeDeclarativeRoute({
          id: 'kw:haitangw',
          api: 'https://musicserver.haitangw.cc/v1/music/resolve-url',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: { source: 'kw', rid: '{id}', level: '{quality}' },
          quality: { '128k': 'standard', '320k': 'exhigh', flac: 'lossless' },
          urlField: ['data.url', 'url'],
        }),
        makeDeclarativeRoute({
          id: 'kw:nianxin',
          api: 'https://mcp.nianxinxz.com/share/ceshi/kw.php?id={id}&level={quality}',
          quality: { '128k': 'standard', '320k': 'exhigh', flac: 'lossless' },
          urlField: ['url', 'data.url'],
        }),
        makeDeclarativeRoute({
          id: 'kw:anti128',
          api: 'https://antiserver.kuwo.cn/anti.s?type=convert_url&rid={id}&format=mp3&response=url',
          quality: { '128k': '128k' },
          urlField: [],
        }),
      ],

      kg: [
        makeXinghaiRoute('kg:xinghai', 'kg', { '128k': '128k', '320k': '320k', flac: 'flac', hires: 'hires', atmos: 'atmos', master: 'master' }),
        {
          id: 'kg:v5_direct',
          getHost: function () { return 'gateway.kugou.com'; },
          supported: ['128k', '320k', 'flac', 'hires'],
          run: async function (source, info, quality, signal) {
            var hash = cleanSongId(source, info, quality).toLowerCase();
            if (!hash) throw new Error('kg:v5_direct缺少hash');
            var qMap = { '128k': '128', '320k': '320', flac: 'flac', hires: 'high' };
            var mid = randomStr(32);
            var appid = '1005';
            var userid = '0';
            var key = md5(hash + '57ae12eb6890223e355ccfcb74edf70d' + appid + mid + userid);
            var params = {
              album_audio_id: String((info && (info.albumAudioId || info.album_audio_id)) || '0'),
              album_id: String((info && (info.albumId || info.album_id)) || '0'),
              appid: appid,
              area_code: '1',
              auth: '',
              behavior: 'play',
              clienttime: String(Math.floor(Date.now() / 1000)),
              clientver: '12029',
              dfid: '-',
              hash: hash,
              key: key,
              mid: mid,
              module: '',
              mtype: '0',
              pid: '2',
              pidversion: '3001',
              ptype: '0',
              quality: qMap[quality] || '128',
              secret: randomStr(32),
              ssa_flag: 'is_fromtrack',
              token: '',
              userid: userid,
              vipType: '6',
            };
            var keys = Object.keys(params).sort();
            var signStr = keys.map(function (k) { return k + '=' + params[k]; }).join('');
            var queryStr = keys.map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
            var sig = md5('OIlwieks28dk2k092lksi2UIkp' + signStr + 'OIlwieks28dk2k092lksi2UIkp');
            var resp = await doRequest({
              url: 'https://gateway.kugou.com/v5/url?' + queryStr + '&signature=' + sig,
              method: 'GET',
              timeout: 4500,
              headers: {
                'User-Agent': 'Android800-AndroidPhone-12029-56-0-starlive-ctnet(13)',
                'KG-THash': '595ff94',
                'KG-FAKE': userid,
                'KG-Rec': '1',
                'KG-RC': '1',
                'x-router': 'tracker.kugou.com',
              },
              signal: signal,
            });
            var d = safeJsonParse(resp.body);
            if (d && Number(d.status) === 1 && Array.isArray(d.url) && d.url[0]) {
              return String(d.url[0]);
            }
            throw new Error('kg:v5_direct无可用直链');
          },
        },
        makeDeclarativeRoute({
          id: 'kg:hyw',
          api: 'http://103.79.184.97/api/music/url?source=kg&songId={id}&quality={quality}&key=' + HYW_KEY,
          headers: { 'User-Agent': 'Mozilla/5.0', 'X-Card-Key': HYW_KEY },
          quality: { '128k': '128k', '320k': '320k', flac: 'flac' },
          urlField: ['url', 'data.url'],
        }),
        makeDeclarativeRoute({
          id: 'kg:haitangw',
          api: 'https://musicserver.haitangw.cc/v1/music/resolve-url',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: { source: 'kg', rid: '{id}', level: '{quality}' },
          quality: { '128k': 'standard', '320k': 'exhigh', flac: 'lossless', hires: 'hires', atmos: 'atmos', master: 'clear' },
          urlField: ['data.url', 'url'],
        }),
        makeDeclarativeRoute({
          id: 'kg:nianxin',
          api: 'https://mcp.nianxinxz.com/share/ceshi/kg.php?id={id}&level={quality}',
          quality: { '128k': '128kmp3', '320k': '320kmp3', flac: '2000kflac', hires: 'hires' },
          urlField: ['url', 'data.url'],
        }),
        makeDeclarativeRoute({
          id: 'kg:mobile128',
          api: 'https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash={id}',
          quality: { '128k': '128k' },
          urlField: ['url'],
        }),
      ],

      mg: [
        {
          id: 'mg:official_listen',
          getHost: function () { return 'c.musicapp.migu.cn'; },
          supported: ['128k', '320k', 'flac'],
          run: async function (source, info, quality, signal) {
            var copyrightId = cleanSongId('mg', info, quality);
            var contentId = String((info && (info.contentId || info.content_id || (info.meta && info.meta.contentId))) || '').trim();
            var miguSongId = String((info && (info.songId || (info.meta && info.meta.songId))) || '').trim();
            if (!copyrightId && !contentId) throw new Error('咪咕官方缺少copyrightId');
            var headersC = {
              channel: '0140210',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              Referer: 'https://m.music.migu.cn/',
            };
            var toneMap = { '128k': 'PQ', '320k': 'HQ', flac: 'SQ' };
            var toneFlag = toneMap[quality] || 'PQ';
            var fallbackFormatUrl = '';

            if (copyrightId && (!contentId || !miguSongId)) {
              var infoResp = await doRequest({
                url: 'https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?resourceType=2&copyrightId=' + encodeURIComponent(copyrightId),
                method: 'GET',
                headers: headersC,
                signal: signal,
              });
              var infoData = safeJsonParse(infoResp.body);
              var res = infoData && Array.isArray(infoData.resource) && infoData.resource[0];
              if (res) {
                contentId = String(res.contentId || contentId || '');
                miguSongId = String(res.songId || miguSongId || '');
                copyrightId = String(res.copyrightId || copyrightId || '');
                var fmts = res.newRateFormats || res.rateFormats || [];
                var pref = quality === 'flac' ? ['SQ', 'HQ', 'PQ'] : quality === '320k' ? ['HQ', 'PQ'] : ['PQ', 'HQ'];
                for (var pi = 0; pi < pref.length && !fallbackFormatUrl; pi++) {
                  for (var fi = 0; fi < fmts.length; fi++) {
                    if (fmts[fi] && fmts[fi].formatType === pref[pi]) {
                      var raw = fmts[fi].androidUrl || fmts[fi].url || '';
                      if (raw) {
                        fallbackFormatUrl = raw.replace(/^ftp:\/\/[^/]+/i, 'https://freetyst.nf.migu.cn').replace(/\+/g, '%2B');
                        break;
                      }
                    }
                  }
                }
              }
            }

            if (miguSongId && contentId) {
              var listenUrl = 'https://c.musicapp.migu.cn/MIGUM2.0/v2.0/content/listen-url?netType=00&resourceType=2' +
                '&songId=' + encodeURIComponent(miguSongId) +
                '&toneFlag=' + encodeURIComponent(toneFlag) +
                '&copyrightId=' + encodeURIComponent(copyrightId) +
                '&contentId=' + encodeURIComponent(contentId);
              var lr = await doRequest({ url: listenUrl, method: 'GET', headers: headersC, signal: signal });
              var ld = safeJsonParse(lr.body);
              var u = (ld && ld.data && (ld.data.url || ld.data.playUrl || ld.data.listenUrl)) || (ld && (ld.playUrl || ld.url)) || '';
              if (u) {
                if (u.indexOf('//') === 0) u = 'https:' + u;
                return String(u).replace(/\+/g, '%2B');
              }
            }
            if (fallbackFormatUrl) return fallbackFormatUrl;
            throw new Error('咪咕官方listen-url未返回有效直链');
          },
        },
        makeDeclarativeRoute({
          id: 'mg:web_playinfo',
          api: 'https://music.migu.cn/v3/api/music/audioPlayer/getPlayInfo?copyrightId={id}&type={quality}',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            Referer: 'https://music.migu.cn/v3/music/player/audio',
          },
          quality: { '128k': '1', '320k': '2', flac: '3' },
          parse: function (d) {
            var u = (d && d.data && d.data.playUrl) || (d && (d.playUrl || d.url)) || '';
            return normalizeUrl(u);
          },
        }),
        makeXinghaiRoute('mg:xinghai', 'migu', { '128k': '128k', '320k': '320k', flac: 'flac' }),
        makeDeclarativeRoute({
          id: 'mg:haitangw',
          api: 'https://musicserver.haitangw.cc/v1/music/resolve-url',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: { source: 'mg', rid: '{id}', level: '{quality}' },
          quality: { '128k': 'standard', '320k': 'standard', flac: 'standard' },
          urlField: ['data.url', 'url'],
        }),
        makeDeclarativeRoute({
          id: 'mg:oiapi',
          api: 'https://oiapi.net/api/MiGu_Music?msg={keyword}&br={quality}&n=1',
          needId: false,
          needKeyword: true,
          quality: { '128k': 'LQ', '320k': 'HQ', flac: 'SQ' },
          urlField: ['data.url', 'url'],
        }),
      ],

      qs: [
        makeXinghaiRoute('qs:xinghai', 'qs', { '128k': '128k', '320k': '320k', flac: 'flac', spatial: 'spatial', hires: 'hires' }),
        makeDeclarativeRoute({
          id: 'qs:vsaa',
          api: 'https://api.vsaa.cn/api/music.qishui.vip?act=song&id={id}&quality={quality}',
          quality: { '128k': 'standard', '320k': 'higher', flac: 'lossless', hires: 'lossless' },
          urlField: ['data.url', 'url'],
        }),
        makeDeclarativeRoute({
          id: 'qs:h5',
          api: 'https://api.qishui.com/luna/h5/track?track_id={id}',
          headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36' },
          quality: { '128k': '128k', '320k': '128k', flac: '128k' },
          parse: function (d) {
            var modelStr = d && d.track_player && d.track_player.video_model;
            if (!modelStr) return '';
            var parsed = safeJsonParse(modelStr);
            var list = parsed && parsed.video_list;
            if (Array.isArray(list) && list[0] && list[0].main_url) return list[0].main_url;
            if (list && typeof list === 'object') {
              var keys = Object.keys(list);
              for (var i = 0; i < keys.length; i++) {
                if (list[keys[i]] && list[keys[i]].main_url) return list[keys[i]].main_url;
              }
            }
            return '';
          },
        }),
      ],
    };

    // ==================== 跨平台同曲换源兜底（酷我 / 咪咕） ====================
    function isSameSongMatch(originInfo, candName, candArtist, candDurationSec) {
      var t0 = normalizeTitle(originInfo.name || originInfo.songname || originInfo.songName);
      var t1 = normalizeTitle(candName);
      if (!t0 || !t1) return false;
      if (t0 !== t1 && t1.indexOf(t0) < 0 && t0.indexOf(t1) < 0) return false;

      var a0 = normalizeArtist(originInfo.singer || originInfo.artist);
      var a1 = normalizeArtist(candArtist);
      if (a0 && a1 && a0 !== a1 && a1.indexOf(a0) < 0 && a0.indexOf(a1) < 0) return false;

      var d0 = parseDurationSec(originInfo);
      var d1 = Number(candDurationSec) || 0;
      if (d0 > 15 && d1 > 15 && Math.abs(d0 - d1) > 3) return false;
      return true;
    }

    async function matchKuwoCandidate(info, signal) {
      var title = String(info.name || info.songname || info.songName || '').trim();
      var artist = String(info.singer || info.artist || '').trim();
      if (!title) return null;
      var q = encodeURIComponent((title + ' ' + artist).trim());
      var url = 'https://search.kuwo.cn/r.s?all=' + q + '&ft=music&itemset=web_2013&client=kt&pn=0&rn=8&rformat=json&encoding=utf8';
      var resp = await doRequest({ url: url, method: 'GET', timeout: 4000, headers: { 'User-Agent': 'Mozilla/5.0' }, signal: signal });
      var data = parseLooseJson(resp.body);
      var list = (data && data.abslist) || [];
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it || !it.MUSICRID) continue;
        if (isSameSongMatch(info, it.SONGNAME || it.NAME, it.ARTIST, Number(it.DURATION) || 0)) {
          return Object.assign({}, info, {
            rid: String(it.MUSICRID).replace(/^MUSIC_/i, ''),
            songmid: '',
            id: '',
            hash: '',
          });
        }
      }
      return null;
    }

    async function matchMiguCandidate(info, signal) {
      var title = String(info.name || info.songname || info.songName || '').trim();
      var artist = String(info.singer || info.artist || '').trim();
      if (!title) return null;
      var url = 'https://m.music.migu.cn/migu/remoting/scr_search_tag?keyword=' +
        encodeURIComponent((title + ' ' + artist).trim()) + '&type=2&rows=8&pgc=1';
      var resp = await doRequest({
        url: url,
        method: 'GET',
        timeout: 4000,
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://m.music.migu.cn/' },
        signal: signal,
      });
      var data = safeJsonParse(resp.body);
      var list = (data && data.musics) || [];
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it || !it.copyrightId) continue;
        if (isSameSongMatch(info, it.songName, it.singerName, 0)) {
          return Object.assign({}, info, {
            copyrightId: String(it.copyrightId),
            contentId: String(it.contentId || ''),
            songId: String(it.id || ''),
          });
        }
      }
      return null;
    }

    // ==================== EWMA 动态排序 + 阶梯延迟竞速 ====================
    function rankRoutes(routes) {
      var decorated = routes.map(function (r, idx) {
        var h = r.getHost ? r.getHost() : '';
        var cooling = isHostCooling(h);
        var st = routeStats.get(r.id);
        return {
          route: r,
          idx: idx,
          cooling: cooling,
          hasStats: !!(st && st.count >= 2 && !cooling),
          ewma: st ? st.ewma : 0,
        };
      });
      decorated.sort(function (a, b) {
        if (a.cooling !== b.cooling) return a.cooling ? 1 : -1;
        if (a.hasStats !== b.hasStats) return a.hasStats ? -1 : 1;
        if (a.hasStats && b.hasStats && a.ewma !== b.ewma) return a.ewma - b.ewma;
        return a.idx - b.idx;
      });
      // 冷却线路排在队尾作为最后兜底，避免仅剩的 1 条免费线路遇到 VIP 曲目时直接放弃
      return decorated.map(function (x) { return x.route; });
    }

    function raceDelayFor(index) {
      if (index <= 0) return 0;
      return Math.min(cfg.raceMaxDelayMs, cfg.raceHeadroomMs + (index - 1) * cfg.raceStepMs);
    }

    function raceRoutes(routes, source, info, quality, parentSignal) {
      return new Promise(function (resolve, reject) {
        var total = routes.length;
        if (!total) return reject(new Error('无可用后端线路'));
        if (parentSignal && parentSignal.aborted) return reject(new Error('aborted'));

        var finished = false;
        var failedCount = 0;
        var inFlightCount = 0;
        var launched = {};
        var timers = [];
        var signals = [];
        var errors = [];

        function cleanup() {
          for (var i = 0; i < timers.length; i++) _clearTimeout(timers[i]);
          for (var j = 0; j < signals.length; j++) signals[j].aborted = true;
        }

        if (_setTimeout) {
          timers.push(_setTimeout(function () {
            if (finished) return;
            finished = true;
            cleanup();
            reject(new Error('取链总超时(' + cfg.totalTimeoutMs + 'ms)'));
          }, cfg.totalTimeoutMs));
        }

        function launch(idx) {
          if (finished || launched[idx]) return;
          if (parentSignal && parentSignal.aborted) {
            finished = true;
            cleanup();
            return reject(new Error('aborted'));
          }
          launched[idx] = true;
          inFlightCount++;
          var route = routes[idx];
          var host = route.getHost ? route.getHost() : '';
          var signal = createSignal(parentSignal);
          signals.push(signal);
          var t0 = Date.now();

          Promise.resolve()
            .then(function () { return route.run(source, info, quality, signal); })
            .then(function (rawUrl) { return verifyMediaUrl(rawUrl, source, quality, info, signal); })
            .then(function (validUrl) {
              inFlightCount--;
              if (finished) return;
              finished = true;
              var elapsed = Date.now() - t0;
              markHostResult(host, true, false);
              recordRouteLatency(route.id, elapsed);
              dbg('命中:', route.id, quality, elapsed + 'ms');
              cleanup();
              resolve({ url: validUrl, routeId: route.id });
            })
            .catch(function (err) {
              inFlightCount--;
              if (finished) return;
              if (parentSignal && parentSignal.aborted) {
                finished = true;
                cleanup();
                return reject(new Error('aborted'));
              }
              markHostResult(host, false, !!(err && err.hardLimit));
              var emsg = (err && err.message) ? err.message : String(err);
              dbg('失败:', route.id, emsg);
              errors.push(route.id + ':' + emsg);
              failedCount++;
              if (failedCount >= total) {
                finished = true;
                cleanup();
                reject(new Error('全部线路失败: ' + errors.join(' | ')));
                return;
              }
              if (inFlightCount === 0) {
                for (var n = idx + 1; n < total; n++) {
                  if (!launched[n]) { launch(n); break; }
                }
              }
            });
        }

        for (var i = 0; i < total; i++) {
          (function (index) {
            var delay = raceDelayFor(index);
            if (delay <= 0 || !_setTimeout) launch(index);
            else timers.push(_setTimeout(function () { launch(index); }, delay));
          })(i);
        }
      });
    }

    async function tryPlatform(src, info, requestedQuality, parentSignal) {
      var allRoutes = (SOURCE_ROUTES[src] || []).filter(function (r) { return !isRouteDisabled(r.id); });
      var fallbackList = cfg.mode === 'quality'
        ? [requestedQuality]
        : (QUALITY_FALLBACK[requestedQuality] || [requestedQuality, '320k', '128k']);
      var lastErr = null;
      for (var i = 0; i < fallbackList.length; i++) {
        if (parentSignal && parentSignal.aborted) throw new Error('aborted');
        var tryQ = fallbackList[i];
        var candidates = allRoutes.filter(function (r) {
          return !r.supported || r.supported.indexOf(tryQ) >= 0;
        });
        if (!candidates.length) continue;
        var ordered = rankRoutes(candidates);
        try {
          return await raceRoutes(ordered, src, info, tryQ, parentSignal);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('未找到可播链接');
    }

    // ==================== 对外核心 API ====================
    async function resolveMusicUrl(source, musicInfo, requestedQuality) {
      var src = String(source || '').toLowerCase();
      if (!SOURCE_ROUTES[src]) throw new Error('不支持的平台: ' + src);

      var q = requestedQuality || '128k';
      var info = musicInfo || {};
      var songId = cleanSongId(src, info, q);
      var cacheKey = [src, songId || normalizeTitle(info.name), q].join('|');

      if (inflight.has(cacheKey)) return inflight.get(cacheKey);

      // 并发检测保护：150ms 内连发多首（如洛雪内置音质检测弹窗）自动进入 5 秒批量模式，避免误杀并发检测
      var nowTs = Date.now();
      if (lastResolveAt && (nowTs - lastResolveAt) < 150) {
        burstModeUntil = nowTs + 5000;
      }
      lastResolveAt = nowTs;

      // 快速连点切歌：非批量检测模式下，自动中止上一首不同曲目的在飞取链任务
      if (cfg.abortPreviousOnSwitch && nowTs > burstModeUntil && activeTrackSignal && activeTrackKey !== cacheKey) {
        dbg('切歌中止旧任务:', activeTrackKey);
        activeTrackSignal.aborted = true;
      }
      var taskSignal = createSignal(null);
      activeTrackSignal = taskSignal;
      activeTrackKey = cacheKey;

      var task = (async function () {
        var cached = await cacheGetWithRecheck(cacheKey, taskSignal);
        if (cached) return cached;

        try {
          var res = await tryPlatform(src, info, q, taskSignal);
          cachePut(cacheKey, res.url);
          return res.url;
        } catch (primaryErr) {
          if (taskSignal.aborted) throw primaryErr;
          if (!cfg.crossPlatformFallback || !info.name) throw primaryErr;

          // 跨平台同曲兜底：酷我优先，其次咪咕
          dbg('原平台全失败，启动跨平台同曲兜底:', src, info.name);
          var fbQ = LOSSLESS_SET[q] ? 'flac' : q;
          if (src !== 'kw') {
            try {
              var kwCand = await matchKuwoCandidate(info, taskSignal);
              if (kwCand) {
                var kwRes = await tryPlatform('kw', kwCand, fbQ, taskSignal);
                dbg('跨平台酷我兜底成功:', kwRes.routeId);
                cachePut(cacheKey, kwRes.url);
                return kwRes.url;
              }
            } catch (_) {}
          }
          if (src !== 'mg') {
            try {
              var mgCand = await matchMiguCandidate(info, taskSignal);
              if (mgCand) {
                var mgRes = await tryPlatform('mg', mgCand, fbQ, taskSignal);
                dbg('跨平台咪咕兜底成功:', mgRes.routeId);
                cachePut(cacheKey, mgRes.url);
                return mgRes.url;
              }
            } catch (_) {}
          }
          throw primaryErr;
        }
      })().then(function (v) {
        inflight.delete(cacheKey);
        if (activeTrackSignal === taskSignal) { activeTrackSignal = null; activeTrackKey = ''; }
        return v;
      }, function (e) {
        inflight.delete(cacheKey);
        if (activeTrackSignal === taskSignal) { activeTrackSignal = null; activeTrackKey = ''; }
        throw e;
      });

      inflight.set(cacheKey, task);
      return task;
    }

    async function searchQishui(keyword, limit) {
      var kw = String(keyword || '').trim();
      if (!kw) return [];
      var lim = Math.max(1, Math.min(Number(limit) || 20, 50));
      var url = 'https://api-vehicle.volcengine.com/v2/search/type?keyword=' +
        encodeURIComponent(kw) + '&search_type=music&limit=' + lim + '&real_offset=0&search_source=qishui';
      var resp = await doRequest({ url: url, method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0' } });
      var body = safeJsonParse(resp.body);
      var items = body && body.data && body.data.list;
      if (!Array.isArray(items)) return [];
      return items.slice(0, lim).map(function (s) {
        return {
          name: s.title || '',
          singer: (s.author_info && s.author_info.name) || '',
          albumName: '',
          id: s.item_id,
          songmid: s.item_id,
          source: 'qs',
          interval: formatDuration(s.duration),
          img: s.cover_url || '',
          meta: { picture: s.cover_url || '', qs: { id: s.item_id } },
        };
      });
    }

    async function getQishuiLyric(musicInfo) {
      var id = cleanSongId('qs', musicInfo, '128k');
      if (!id) throw new Error('汽水歌词缺少歌曲ID');
      var resp = await doRequest({
        url: 'https://api.qishui.com/luna/h5/track?track_id=' + encodeURIComponent(id),
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      var body = safeJsonParse(resp.body);
      var lrc = (body && body.lyric && body.lyric.content) || (body && body.track_player && body.track_player.lyric) || '';
      return { lyric: lrc, tlyric: '' };
    }

    return {
      version: VERSION,
      platformQualities: PLATFORM_QUALITIES,
      resolveMusicUrl: resolveMusicUrl,
      applyRemoteConfig: applyRemoteConfig,
      searchQishui: searchQishui,
      getQishuiLyric: getQishuiLyric,
      _debug: {
        cfg: cfg,
        hostHealth: hostHealth,
        routeStats: routeStats,
        urlCache: urlCache,
        sha256: sha256,
        detectAudioMagic: detectAudioMagic,
        parseFlacStreamInfo: parseFlacStreamInfo,
        parseTotalBytes: parseTotalBytes,
        cleanSongId: cleanSongId,
      },
    };
  }

  return {
    VERSION: VERSION,
    PLATFORM_QUALITIES: PLATFORM_QUALITIES,
    createResolver: createResolver,
    sha256: sha256,
    md5: md5,
    looksLikeTrialUrl: looksLikeTrialUrl,
    detectAudioMagic: detectAudioMagic,
    parseFlacStreamInfo: parseFlacStreamInfo,
    parseTotalBytes: parseTotalBytes,
    compareSemver: compareSemver,
  };
});

  var __LX_LITE_RESOLVER__ = __scope.__LX_LITE_RESOLVER__;
  // === [2/2] LX Shell ===
/**
 * shells/lx.js — 洛雪音乐 LX Music 外壳（v1.1.1，零 setInterval 依赖，兼容桌面端 Electron 与 Android QuickJS）
 */
(function () {
  'use strict';

  var lx = (typeof globalThis !== 'undefined' && globalThis.lx)
    ? globalThis.lx
    : (typeof window !== 'undefined' && window.lx ? window.lx : null);

  if (!lx || !lx.request || !lx.on || !lx.send) {
    throw new Error('当前环境未提供 globalThis.lx 宿主接口');
  }

  var EVENT_NAMES = lx.EVENT_NAMES;
  var userCfg = (typeof USER_CONFIG !== 'undefined' && USER_CONFIG) || {};

  var lxHttpAdapter = {
    request: function (opts) {
      return new Promise(function (resolve, reject) {
        if (opts.signal && opts.signal.aborted) {
          return reject(new Error('aborted'));
        }
        var settled = false;
        var cancelFn = null;
        var unsubAbort = null;

        function finish(err, value) {
          if (settled) return;
          settled = true;
          if (unsubAbort) {
            try { unsubAbort(); } catch (_) {}
            unsubAbort = null;
          }
          if (err) reject(err);
          else resolve(value);
        }

        // 0ms 事件回调式中止：不依赖 setInterval，且无论宿主是否返回 cancel 函数都立即释放并发槽位
        if (opts.signal && typeof opts.signal.onAbort === 'function') {
          unsubAbort = opts.signal.onAbort(function () {
            if (settled) return;
            if (typeof cancelFn === 'function') {
              try { cancelFn(); } catch (_) {}
            }
            finish(new Error('aborted'));
          });
        }

        var reqOpts = {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          timeout: opts.timeout || 6500,
        };
        if (opts.body !== undefined) {
          reqOpts.body = opts.body;
        }

        try {
          cancelFn = lx.request(opts.url, reqOpts, function (err, resp, body) {
            if (settled) return;
            if (opts.signal && opts.signal.aborted) return finish(new Error('aborted'));
            if (err) return finish(err);
            var r = resp && typeof resp === 'object' ? resp : {};
            var payload = r.body !== undefined ? r.body : body;
            finish(null, {
              statusCode: r.statusCode || 200,
              headers: r.headers || {},
              body: payload,
              rawBytes: opts.binary ? payload : undefined,
            });
          });
        } catch (syncErr) {
          finish(syncErr);
        }
      });
    },
  };

  var resolverMod = typeof __LX_LITE_RESOLVER__ !== 'undefined'
    ? __LX_LITE_RESOLVER__
    : (typeof require === 'function' ? require('../core/resolver') : null);

  if (!resolverMod || !resolverMod.createResolver) {
    throw new Error('未能加载核心解析引擎 core/resolver.js');
  }

  var resolver = resolverMod.createResolver({
    httpAdapter: lxHttpAdapter,
    config: {
      mode: userCfg.MODE === 'quality' ? 'quality' : 'fast',
      crossPlatformFallback: userCfg.CROSS_PLATFORM_FALLBACK !== false,
      debugLog: !!userCfg.DEBUG_LOG,
    },
  });

  var PLATFORM_NAMES = {
    wy: '网易云音乐',
    tx: 'QQ音乐',
    kw: '酷我音乐',
    kg: '酷狗音乐',
    mg: '咪咕音乐',
    qs: '汽水音乐',
  };

  var sources = {};
  Object.keys(resolver.platformQualities).forEach(function (key) {
    if (key === 'qs' && userCfg.ENABLE_QS === false) return;
    sources[key] = {
      name: PLATFORM_NAMES[key] || key,
      type: 'music',
      actions: key === 'qs' ? ['musicUrl', 'search', 'lyric'] : ['musicUrl'],
      qualitys: resolver.platformQualities[key],
    };
  });

  lx.on(EVENT_NAMES.request, function (event) {
    var action = event && event.action;
    var source = event && event.source;
    var info = (event && event.info) || {};
    if (action === 'musicUrl') {
      return resolver.resolveMusicUrl(source, info.musicInfo || {}, info.type || '128k');
    }
    if (action === 'search' && source === 'qs') {
      return resolver.searchQishui(info.keyword || info.str || '', info.limit || 20);
    }
    if (action === 'lyric' && source === 'qs') {
      return resolver.getQishuiLyric(info.musicInfo || info);
    }
    return Promise.reject(new Error('不支持的动作: ' + action + ' (' + source + ')'));
  });

  lx.send(EVENT_NAMES.inited, {
    status: true,
    openDevTools: !!userCfg.DEBUG_LOG,
    sources: sources,
  });

  // 可选：异步加载远端热更新配置，不阻塞初始化（2 秒超时，失败无缝回退本地内置表）
  if (userCfg.REMOTE_ROUTES_URL) {
    resolver.applyRemoteConfig(userCfg.REMOTE_ROUTES_URL).then(function (updateInfo) {
      if (updateInfo && EVENT_NAMES.updateAlert) {
        lx.send(EVENT_NAMES.updateAlert, {
          log: updateInfo.log,
          updateUrl: updateInfo.updateUrl,
        });
      }
    }).catch(function () {});
  }
})();

})();
