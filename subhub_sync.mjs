#!/usr/bin/env node
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

// ======================== 环境与基础配置 ========================
const CF_ACCOUNT_ID = (process.env.CF_ACCOUNT_ID || '').trim();
const CF_KV_NAMESPACE_ID = (process.env.CF_KV_NAMESPACE_ID || '').trim();
const CF_API_TOKEN = (process.env.CF_API_TOKEN || '').trim();
const FORCE_UPDATE = process.env.FORCE_UPDATE === 'true' || process.env.FORCE_UPDATE === '1';
// 全局历史池黑名单清洗开关：false(默认)=仅过滤新拉取内容；true=对所有现有 perm 与 hot 历史池执行黑名单剔除
const PURGE_EXISTING_POOLS = process.env.PURGE_EXISTING_POOLS === 'true' || process.env.PURGE_EXISTING_POOLS === '1';
// 热库与永续池仅保留 Cloudflare 白名单 ASN/官方网段开关（不影响 best_ips_pool.txt 订阅与 yxip-v4/v6）：true(默认)=仅清洗新拉取待入库网段
const CIDR_POOL_CF_OFFICIAL_ONLY = process.env.CIDR_POOL_CF_OFFICIAL_ONLY !== 'false' && process.env.CIDR_POOL_CF_OFFICIAL_ONLY !== '0';
// 历史热库与永续池全量非 CF 段清洗开关（Action 参数，默认 false，仅在需要回溯清洗历史 KV 时开启，避免日常多余 KV 读写）
const PURGE_NON_CF_EXISTING = process.env.PURGE_NON_CF_EXISTING === 'true' || process.env.PURGE_NON_CF_EXISTING === '1';
const DEFAULT_CF_WHITELIST_ASNS = ['AS13335', 'AS209242', 'AS132892', 'AS394536']; // 动态从 RIPEstat 拉取这些 Cloudflare ASN 的实时宣告前缀并入白名单（基线始终包含官方静态段）
const CF_WHITELIST_ASNS = (
  process.env.CF_WHITELIST_ASNS !== undefined
    ? process.env.CF_WHITELIST_ASNS.split(/[,;\s]+/)
    : DEFAULT_CF_WHITELIST_ASNS
).map(s => s.trim().toUpperCase()).filter(s => /^AS\d+$/.test(s));

// ======================== IP / CIDR 黑名单配置（可随时增删） ========================
const CIDR_BLACKLIST_ENABLE = process.env.CIDR_BLACKLIST_ENABLE !== 'false' && process.env.CIDR_BLACKLIST_ENABLE !== '0'; // 默认开启：按 CIDR_BLACKLIST_V4/V6 清洗新拉取 IP
const CIDR_BLACKLIST_V4 = [
  '1.1.1.0/24',       // Cloudflare 1.1.1.1 DNS
  '1.0.0.0/24',       // Cloudflare 1.0.0.1 DNS
  '162.159.192.0/21', // Cloudflare WARP
  '108.162.192.0/21', // Cloudflare 权威 DNS
  '173.245.58.0/23',  // Cloudflare 权威 DNS
  '172.64.32.0/20',   // Cloudflare 权威 DNS
  '198.41.128.0/17',  // Cloudflare Tunnel / Spectrum 特殊段
];

const CIDR_BLACKLIST_V6 = [
  '2606:4700:50::/44',   // Cloudflare 权威 DNS / Foundation DNS
  '2a06:98c1:50::/44',   // Cloudflare 权威 DNS / Foundation DNS (RIPE)
  '2803:f800:50::/44',   // Cloudflare 权威 DNS / Foundation DNS (LACNIC)
  '2606:4700:4700::/48', // Cloudflare 1.1.1.1 递归 DNS
  '2606:4700:d0::/44',   // Cloudflare WARP 接入段
  '2606:4700:68::/45',   // 实测易超时非标准 CDN 段
  '2606:4700:ff00::/40', // Cloudflare 保留高位段
  '2803:f800:ffff::/48', // Cloudflare 保留高位段
  '2606:4700:100::/40',  // 低位基础设施杂段
  '2400:cb00::/32',      // 早期 / 内部基础设施段
  '2405:8100::/32',      // 冷门 APNIC 段
  '2405:b500::/32',      // 冷门 APNIC 段
  '2803:f800::/32',      // LACNIC 拉美段
  '2c0f:f248::/32',      // AFRINIC 非洲段
];

// 域名 DoH 实时过滤配置（默认开启：仅保留解析到标准 Cloudflare 段的域名）
const DOMAIN_FILTER_ENABLE = process.env.DOMAIN_FILTER_ENABLE !== 'false' && process.env.DOMAIN_FILTER_ENABLE !== '0';
const DOMAIN_FILTER_CONCURRENCY = Math.max(10, Math.min(160, Number(process.env.DOMAIN_FILTER_CONCURRENCY) || 60));
const DOMAIN_FILTER_TIMEOUT_MS = Math.max(1500, Math.min(10000, Number(process.env.DOMAIN_FILTER_TIMEOUT_MS) || 4000));
// 域名额外排除的 CF 特殊/企业段（除上面 CIDR_BLACKLIST_V4/V6 外）
const DOMAIN_EXTRA_BLACKLIST_ENABLE = process.env.DOMAIN_EXTRA_BLACKLIST_ENABLE !== 'false' && process.env.DOMAIN_EXTRA_BLACKLIST_ENABLE !== '0';
const DOMAIN_EXTRA_BLACKLIST_V4 = [
  '141.101.64.0/18',  // CF 老旧非主流段
];
const DOMAIN_EXTRA_BLACKLIST_V6 = [
  '2a06:98c1:3200::/48', // CF 非主流段
  '2606:4700:7::/48',    // CF 特殊低位段
  '2606:4700:4b::/48',   // CF 低位非主力段
  '2606:4700:78::/48',   // CF 企业/低位专用段
  '2606:4700:90::/48',   // CF 企业/专用段
];

const OUT_DIR = path.resolve('dist/subhub');
fs.mkdirSync(OUT_DIR, { recursive: true });

const OUTBOUND_POOL_KV_KEY = 'outbounds_pool.json';
const DEFAULT_VPNGATE_URL = (process.env.VPNGATE_URL || 'https://www.vpngate.net/api/iphone/').trim();
const DEFAULT_SSTP_COUNTRIES = ((process.env.SSTP_COUNTRIES || 'JP,KR,US').split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(s => /^[A-Z]{2}$/.test(s)));
const SSTP_ENABLE = process.env.SSTP_ENABLE !== 'false' && process.env.SSTP_ENABLE !== '0';                     // 默认开启：VPNGate SSTP 探测
const SSTP_PUBLIC_FILTER = process.env.SSTP_PUBLIC_FILTER !== 'false' && process.env.SSTP_PUBLIC_FILTER !== '0'; // 默认开启：剔除 public* 主机名及 219.100.37.* 公共高负载段
const SSTP_MAX_SESSIONS = Math.max(1, Number(process.env.SSTP_MAX_SESSIONS) || 150);
const SSTP_PROBE_LIMIT = Math.max(0, Number(process.env.SSTP_PROBE_LIMIT) || 0);
const SSTP_PROBE_CONCURRENCY = Math.max(0, Number(process.env.SSTP_PROBE_CONCURRENCY) || 0);
const SSTP_PROBE_TIMEOUT_MS = Math.max(1000, Math.min(10000, Number(process.env.SSTP_PROBE_TIMEOUT_MS) || 3500));
const TURN_RESULTS_URL = (process.env.TURN_RESULTS_URL ?? 'https://raw.githubusercontent.com/ToiCF/CF-Workers-TURN/main/turn_results.txt').trim();
const TURN_IPV4_LIST_URL = (process.env.TURN_IPV4_LIST_URL || 'https://raw.githubusercontent.com/pradt2/always-online-stun/master/valid_ipv4s_tcp.txt').trim();
const TURN_HOST_LIST_URL = (process.env.TURN_HOST_LIST_URL || 'https://raw.githubusercontent.com/pradt2/always-online-stun/master/valid_hosts_tcp.txt').trim();
const TURN_PROBE_TIMEOUT_MS = Math.max(1500, Math.min(12000, Number(process.env.TURN_PROBE_TIMEOUT_MS) || 4000));
const TURN_ENABLE = process.env.TURN_ENABLE !== 'false' && process.env.TURN_ENABLE !== '0';
const TURN_UDP_ONLY_FILTER = process.env.TURN_UDP_ONLY_FILTER !== 'false' && process.env.TURN_UDP_ONLY_FILTER !== '0'; // 默认开启：跳过仅 UDP 的 TURN 节点
const PROXY_ENABLE = process.env.PROXY_ENABLE !== 'false' && process.env.PROXY_ENABLE !== '0';
// Proxifly 默认拉取与探测地区列表（可直接增删二字国家码，UK 会自动映射为 GB）
const DEFAULT_PROXY_COUNTRIES = [
  'HK', 'TW', 'JP', 'KR', 'SG',
  'US', 'CA',
  'DE', 'FR', 'GB', 'PL', 'FI', 'NL',
  'MY'
];
const PROXY_COUNTRIES = (
  process.env.PROXY_COUNTRIES
    ? process.env.PROXY_COUNTRIES.split(/[,\s]+/)
    : DEFAULT_PROXY_COUNTRIES
).map(s => s.trim().toUpperCase()).map(s => s === 'UK' ? 'GB' : s).filter(s => /^[A-Z]{2}$/.test(s));
const PROXY_PROBE_TIMEOUT_MS = Math.max(1500, Math.min(10000, Number(process.env.PROXY_PROBE_TIMEOUT_MS) || 3500));
const PROXY_PROBE_CONCURRENCY = Math.max(20, Math.min(600, Number(process.env.PROXY_PROBE_CONCURRENCY) || 260));
// Proxifly 节点校验与剔除开关（均支持环境变量覆盖，方便按需调整）
const PROXY_SOCKS4_FILTER = process.env.PROXY_SOCKS4_FILTER === 'true' || process.env.PROXY_SOCKS4_FILTER === '1';        // 默认关闭：启用 socks4/socks4a（需配合预解析 IPv4 测试）；设为 true 则过滤
const PROXY_GEOIP_VERIFY = process.env.PROXY_GEOIP_VERIFY !== 'false' && process.env.PROXY_GEOIP_VERIFY !== '0';   // 通过 api.ip.sb 校验真实出口国家
const PROXY_TOR_FILTER = process.env.PROXY_TOR_FILTER !== 'false' && process.env.PROXY_TOR_FILTER !== '0';         // 默认开启：拉取 Tor 出口列表并剔除 Tor Exit 节点
const PROXY_CF_IPV4_VERIFY = process.env.PROXY_CF_IPV4_VERIFY !== 'false' && process.env.PROXY_CF_IPV4_VERIFY !== '0'; // 默认开启：通过 cloudflare.com/cdn-cgi/trace 校验访问 CF 必须为 IPv4 出口
const PROXY_CF_LOC_MATCH = process.env.PROXY_CF_LOC_MATCH === 'true' || process.env.PROXY_CF_LOC_MATCH === '1';         // 默认关闭：开启后要求 CF cdn-cgi/trace 的 loc 与 GeoIP 一致
const PROXY_CONCURRENT_RECHECK = process.env.PROXY_CONCURRENT_RECHECK !== 'false' && process.env.PROXY_CONCURRENT_RECHECK !== '0'; // 默认开启：节点初探成功后立即并发复测，剔除时好时坏的抖动节点
const PROXY_RECHECK_COUNT = Math.max(1, Math.min(5, Number(process.env.PROXY_RECHECK_COUNT) || 2));
const PROXY_GOOGLE_GEO_VERIFY = process.env.PROXY_GOOGLE_GEO_VERIFY !== 'false' && process.env.PROXY_GOOGLE_GEO_VERIFY !== '0'; // 默认开启：按目标规则通过 YouTube 提取 Google 识别地区 GL，剔除送中/送港/受限区节点
const DEFAULT_PROXY_GOOGLE_GEO_TARGETS = ['https:US']; // 支持 proto:CC、*:CC、proto:*、* 通配符（环境变量 PROXY_GOOGLE_GEO_TARGETS 逗号分隔覆盖）
const PROXY_GOOGLE_GEO_TARGETS = (
  process.env.PROXY_GOOGLE_GEO_TARGETS !== undefined
    ? process.env.PROXY_GOOGLE_GEO_TARGETS.split(/[,;\s]+/)
    : DEFAULT_PROXY_GOOGLE_GEO_TARGETS
).map(s => s.trim()).filter(Boolean);
const PROXY_GOOGLE_LOC_MATCH = process.env.PROXY_GOOGLE_LOC_MATCH === 'true' || process.env.PROXY_GOOGLE_LOC_MATCH === '1'; // 默认关闭：开启后要求 Google 识别的 GL 与节点国家完全一致
const GOOGLE_RESTRICTED_COUNTRIES = new Set(['CN', 'HK', 'MO', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU']);
const PROXY_GEMINI_VERIFY = process.env.PROXY_GEMINI_VERIFY !== 'false' && process.env.PROXY_GEMINI_VERIFY !== '0'; // 默认开启：按目标规则实测 https://gemini.google.com/app 连通与可用性
const DEFAULT_PROXY_GEMINI_TARGETS = ['https:US']; // 支持 proto:CC、*:CC、proto:*、* 通配符（环境变量 PROXY_GEMINI_TARGETS 逗号分隔覆盖）
const PROXY_GEMINI_TARGETS = (
  process.env.PROXY_GEMINI_TARGETS !== undefined
    ? process.env.PROXY_GEMINI_TARGETS.split(/[,;\s]+/)
    : DEFAULT_PROXY_GEMINI_TARGETS
).map(s => s.trim()).filter(Boolean);
const PROXY_RTT_FILTER = process.env.PROXY_RTT_FILTER !== 'false' && process.env.PROXY_RTT_FILTER !== '0'; // 默认开启：按 proto:CC:maxRttMs 规则剔除高延迟慢节点
const DEFAULT_PROXY_RTT_RULES = ['https:US:1600']; // 支持 proto:CC:ms、*:CC:ms、proto:*:ms、*:*:ms 通配符（环境变量 PROXY_RTT_RULES 逗号分隔覆盖）
const PROXY_RTT_RULES = (
  process.env.PROXY_RTT_RULES !== undefined
    ? process.env.PROXY_RTT_RULES.split(/[,;\s]+/)
    : DEFAULT_PROXY_RTT_RULES
).map(s => s.trim()).filter(Boolean);
const PROXY_GEOIP_TIMEOUT_MS = Math.max(2000, Math.min(12000, Number(process.env.PROXY_GEOIP_TIMEOUT_MS) || 4500));
const PROXY_GEOIP_CONCURRENCY = Math.max(5, Math.min(240, Number(process.env.PROXY_GEOIP_CONCURRENCY) || 100));
const PROXY_MAX_PER_COUNTRY = Math.max(0, Number(process.env.PROXY_MAX_PER_COUNTRY) || 0);


const HOT_POOL_MAX_V4 = 2000;
const HOT_POOL_MAX_V48 = 1000;
const HOT_POOL_MAX_V64 = 2000;
const PERM_MAX_LINES = 20000;
const PERM_V4_KEY = 'perm4.txt';
const PERM_V48_KEY = 'perm48.txt';
const PERM_V64_PREFIX = 'perm64-';

const SOURCE_TAG_SEP = '\u0001';
const OVERRIDE_SEP = '\u0002';

const CIDR_POLICY = {
  v4: { maxCapacity: HOT_POOL_MAX_V4, maxIps: 100, strengthK: 20 },
  v6_48: { maxCapacity: HOT_POOL_MAX_V48, maxIps: 50, strengthK: 30 },
  v6_64: { maxCapacity: HOT_POOL_MAX_V64, maxIps: 50, strengthK: 3 },
  sandboxMs: 24 * 3600 * 1000,
  ttlMs: 7 * 24 * 3600 * 1000,
  halfLifeDays: 3,
  roundMs: 4 * 3600 * 1000,
  strengthK: 25,
  persistWeight: 0.6,
  breadthWeight: 0.4,
  tenureDays: 7,
  tenureBonus: 0.07
};

const sha256 = str => crypto.createHash('sha256').update(String(str), 'utf8').digest('hex');

// ======================== Cloudflare KV REST 客户端 ========================
function assertCfEnv() {
  if (!CF_ACCOUNT_ID || !CF_KV_NAMESPACE_ID || !CF_API_TOKEN) {
    throw new Error('缺少环境变量: CF_ACCOUNT_ID / CF_KV_NAMESPACE_ID / CF_API_TOKEN');
  }
}

const kvBaseUrl = () => `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE_ID}`;

async function kvGetText(key) {
  const res = await fetch(`${kvBaseUrl()}/values/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${CF_API_TOKEN}` },
    signal: AbortSignal.timeout(15000)
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`KV GET ${key} 失败: HTTP ${res.status}`);
  return await res.text();
}

async function kvGetJson(key, fallback = null) {
  const txt = await kvGetText(key);
  if (txt === null || txt === '') return fallback;
  try { return JSON.parse(txt); } catch { return fallback; }
}

async function kvListKeys(prefix) {
  const keys = [];
  let cursor = '';
  do {
    const u = new URL(`${kvBaseUrl()}/keys`);
    if (prefix) u.searchParams.set('prefix', prefix);
    if (cursor) u.searchParams.set('cursor', cursor);
    const res = await fetch(u.toString(), {
      headers: { Authorization: `Bearer ${CF_API_TOKEN}` },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`KV LIST ${prefix} 失败: HTTP ${res.status}`);
    const data = await res.json();
    for (const k of data.result || []) {
      if (k?.name) keys.push(k.name);
    }
    cursor = data.result_info?.cursor || '';
  } while (cursor);
  return keys;
}

async function kvBulkPut(entries) {
  if (!entries.length) return;
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    const res = await fetch(`${kvBaseUrl()}/bulk`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${CF_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(chunk),
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      const err = await res.text().catch(() => '');
      throw new Error(`KV BULK PUT 失败: HTTP ${res.status} ${err.slice(0, 200)}`);
    }
  }
}

// ======================== IP 与 CIDR 工具（与 SubHub 一致） ========================
function isIPv4(addr) {
  if (!addr || typeof addr !== 'string') return false;
  const parts = addr.split('.');
  return parts.length === 4 && parts.every(p => {
    const n = Number(p);
    return !Number.isNaN(n) && n >= 0 && n <= 255 && String(n) === p;
  });
}

function isPublicIPv4(addr) {
  if (!isIPv4(addr)) return false;
  const [b0, b1, b2] = addr.split('.').map(Number);
  if (b0 === 0 || b0 === 10 || b0 === 127 || b0 >= 224) return false;
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return false;
  if (b0 === 169 && b1 === 254) return false;
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return false;
  if (b0 === 192 && (b1 === 168 || (b1 === 0 && (b2 === 0 || b2 === 2)))) return false;
  if (b0 === 198 && (b1 === 18 || b1 === 19 || (b1 === 51 && b2 === 100))) return false;
  if (b0 === 203 && b1 === 0 && b2 === 113) return false;
  return true;
}

const toIPv4Subnet24 = ip => {
  const p = ip.split('.');
  return `${p[0]}.${p[1]}.${p[2]}.0/24`;
};

function formatIPv6Prefix(groups, count, mask) {
  let end = count;
  while (end > 1 && groups[end - 1] === '0') end--;
  return `${groups.slice(0, end).join(':')}::/${mask}`;
}

function parseIPv6(rawAddr) {
  if (!rawAddr || typeof rawAddr !== 'string') return null;
  const cleaned = rawAddr.replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!cleaned.includes(':')) return null;
  const parts = cleaned.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const isValidHex = seg => /^[0-9a-f]{1,4}$/.test(seg);
  if (!left.every(isValidHex) || !right.every(isValidHex)) return null;
  let fullGroups;
  if (parts.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    fullGroups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    fullGroups = left;
  }
  const h = fullGroups.map(g => parseInt(g, 16));
  if (h.every(v => v === 0) || (h.slice(0, 7).every(v => v === 0) && h[7] === 1)) return null;
  if (h.slice(0, 5).every(v => v === 0) && h[5] === 0xffff) {
    if (!isPublicIPv4(`${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`)) return null;
  }
  if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xff00) === 0xff00) return null;
  if ((h[0] === 0x2001 && h[1] === 0xdb8) || (h[0] === 0x100 && h[1] === 0 && h[2] === 0 && h[3] === 0)) return null;
  const norm = fullGroups.map(g => g.replace(/^0+/, '') || '0');
  return {
    ip: cleaned,
    cidr48: formatIPv6Prefix(norm, 3, 48),
    cidr64: formatIPv6Prefix(norm, 4, 64)
  };
}

function ipv4ToUint32(addr) {
  if (!isIPv4(addr)) return null;
  const p = addr.split('.').map(Number);
  return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
}

function ipv6ToBigInt(rawAddr) {
  if (!rawAddr || typeof rawAddr !== 'string') return null;
  const cleaned = rawAddr.replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!cleaned.includes(':')) return null;
  const parts = cleaned.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const isHex = seg => /^[0-9a-f]{1,4}$/.test(seg);
  if (!left.every(isHex) || !right.every(isHex)) return null;
  let full;
  if (parts.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    full = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    full = left;
  }
  let val = 0n;
  for (const g of full) val = (val << 16n) | BigInt(parseInt(g, 16));
  return val;
}

const COMPILED_BLACKLIST_V4 = CIDR_BLACKLIST_V4.map(cidr => {
  const [ipStr, prefixStr] = String(cidr).trim().split('/');
  const base = ipv4ToUint32(ipStr);
  const prefix = Number(prefixStr);
  if (base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return { cidr, net: (base & mask) >>> 0, mask };
}).filter(Boolean);

const COMPILED_BLACKLIST_V6 = CIDR_BLACKLIST_V6.map(cidr => {
  const [ipStr, prefixStr] = String(cidr).trim().split('/');
  const base = ipv6ToBigInt(ipStr);
  const prefix = Number(prefixStr);
  if (base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
  const allOnes = (1n << 128n) - 1n;
  const mask = prefix === 0 ? 0n : ((allOnes << BigInt(128 - prefix)) & allOnes);
  return { cidr, net: base & mask, mask };
}).filter(Boolean);

function isBlacklistedIPv4(addr) {
  if (!CIDR_BLACKLIST_ENABLE) return false;
  const v = ipv4ToUint32(addr);
  if (v === null) return false;
  return COMPILED_BLACKLIST_V4.some(r => ((v & r.mask) >>> 0) === r.net);
}

function isBlacklistedIPv6(addr) {
  if (!CIDR_BLACKLIST_ENABLE) return false;
  const v = ipv6ToBigInt(addr);
  if (v === null) return false;
  return COMPILED_BLACKLIST_V6.some(r => (v & r.mask) === r.net);
}

function isBlacklistedAddrOrCidr(item) {
  const addr = String(item || '').trim().split('/')[0];
  if (!addr) return false;
  if (isIPv4(addr)) return isBlacklistedIPv4(addr);
  if (addr.includes(':')) return isBlacklistedIPv6(addr);
  return false;
}

function purgeHotDictByBlacklist(dict, isV6) {
  const checker = isV6 ? isBlacklistedIPv6 : isBlacklistedIPv4;
  let purged = 0;
  const out = {};
  for (const [cidr, info] of Object.entries(dict || {})) {
    const baseIp = cidr.split('/')[0];
    if (checker(baseIp)) {
      purged++;
      continue;
    }
    if (info && (Array.isArray(info.all_ips) || Array.isArray(info.sample_ips))) {
      const origAll = Array.isArray(info.all_ips) ? info.all_ips : [];
      const origSample = Array.isArray(info.sample_ips) ? info.sample_ips : [];
      const cleanAll = origAll.filter(ip => !checker(ip));
      const cleanSample = origSample.filter(ip => !checker(ip));
      if (cleanAll.length !== origAll.length || cleanSample.length !== origSample.length) {
        purged++;
        if (origAll.length > 0 && cleanAll.length === 0) continue;
        out[cidr] = {
          ...info,
          all_ips: cleanAll,
          sample_ips: cleanSample.length ? cleanSample : cleanAll.slice(0, 5),
          unique_ips: cleanAll.length || info.unique_ips || 1
        };
        continue;
      }
    }
    out[cidr] = info;
  }
  return { dict: out, purged };
}

const CF_OFFICIAL_V4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'
].map(c => {
  const [ipStr, pStr] = c.split('/');
  const base = ipv4ToUint32(ipStr);
  const p = Number(pStr);
  const mask = p === 0 ? 0 : ((0xffffffff << (32 - p)) >>> 0);
  return { net: (base & mask) >>> 0, mask };
});

const CF_OFFICIAL_V6 = [
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32',
  '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'
].map(c => {
  const [ipStr, pStr] = c.split('/');
  const base = ipv6ToBigInt(ipStr);
  const p = Number(pStr);
  const allOnes = (1n << 128n) - 1n;
  const mask = p === 0 ? 0n : ((allOnes << BigInt(128 - p)) & allOnes);
  return { net: base & mask, mask };
});

const COMPILED_DOM_EXTRA_V4 = DOMAIN_EXTRA_BLACKLIST_V4.map(c => {
  const [ipStr, pStr] = c.split('/');
  const base = ipv4ToUint32(ipStr);
  const p = Number(pStr);
  const mask = p === 0 ? 0 : ((0xffffffff << (32 - p)) >>> 0);
  return { net: (base & mask) >>> 0, mask };
});

const COMPILED_DOM_EXTRA_V6 = DOMAIN_EXTRA_BLACKLIST_V6.map(c => {
  const [ipStr, pStr] = c.split('/');
  const base = ipv6ToBigInt(ipStr);
  const p = Number(pStr);
  const allOnes = (1n << 128n) - 1n;
  const mask = p === 0 ? 0n : ((allOnes << BigInt(128 - p)) & allOnes);
  return { net: base & mask, mask };
});

let cfWhitelistV4 = [...CF_OFFICIAL_V4];
let cfWhitelistV6 = [...CF_OFFICIAL_V6];

async function loadCfAsnWhitelist() {
  if (!CIDR_POOL_CF_OFFICIAL_ONLY && !DOMAIN_FILTER_ENABLE) return;
  if (!CF_WHITELIST_ASNS.length) return;
  const v4Map = new Map(CF_OFFICIAL_V4.map(r => [`${r.net}/${r.mask}`, r]));
  const v6Map = new Map(CF_OFFICIAL_V6.map(r => [`${r.net}/${r.mask}`, r]));
  const okAsns = [];
  await Promise.all(CF_WHITELIST_ASNS.map(async asn => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const res = await fetch(`https://stat.ripe.net/data/announced-prefixes/data.json?resource=${encodeURIComponent(asn)}`, {
        headers: { 'User-Agent': 'subhub-sync/1.0' },
        signal: ctrl.signal
      });
      clearTimeout(timer);
      if (!res.ok) return;
      const json = await res.json();
      const prefixes = json?.data?.prefixes;
      if (!Array.isArray(prefixes)) return;
      okAsns.push(asn);
      for (const item of prefixes) {
        const cidr = String(item?.prefix || '').trim();
        if (!cidr || !cidr.includes('/')) continue;
        const [ipStr, pStr] = cidr.split('/');
        const p = Number(pStr);
        if (!Number.isInteger(p) || p < 0) continue;
        if (!ipStr.includes(':')) {
          if (p > 32) continue;
          const base = ipv4ToUint32(ipStr);
          if (base === null) continue;
          const mask = p === 0 ? 0 : ((0xffffffff << (32 - p)) >>> 0);
          const net = (base & mask) >>> 0;
          v4Map.set(`${net}/${mask}`, { net, mask });
        } else {
          if (p > 128) continue;
          const base = ipv6ToBigInt(ipStr);
          if (base === null) continue;
          const allOnes = (1n << 128n) - 1n;
          const mask = p === 0 ? 0n : ((allOnes << BigInt(128 - p)) & allOnes);
          const net = base & mask;
          v6Map.set(`${net}/${mask}`, { net, mask });
        }
      }
    } catch {}
  }));
  cfWhitelistV4 = [...v4Map.values()];
  cfWhitelistV6 = [...v6Map.values()];
  if (okAsns.length) {
    console.log(`  🛡️ [CF ASN 白名单] 已加载 ${okAsns.join(',')} -> IPv4=${cfWhitelistV4.length} 段, IPv6=${cfWhitelistV6.length} 段`);
  } else {
    console.warn('  ⚠️ [CF ASN 白名单] RIPEstat 拉取失败，回退使用内置静态官方段');
  }
}

function isCfOfficialV4(addr) {
  const v = ipv4ToUint32(addr);
  return v !== null && cfWhitelistV4.some(r => ((v & r.mask) >>> 0) === r.net);
}

function isCfOfficialV6(addr) {
  const v = ipv6ToBigInt(addr);
  return v !== null && cfWhitelistV6.some(r => (v & r.mask) === r.net);
}

function isCfOfficialAddrOrCidr(item) {
  const addr = String(item || '').trim().split('/')[0];
  if (!addr) return false;
  if (isIPv4(addr)) return isCfOfficialV4(addr);
  if (addr.includes(':')) return isCfOfficialV6(addr);
  return false;
}

function filterCidrMapByCfOfficial(cidrMap, isV6) {
  if (!CIDR_POOL_CF_OFFICIAL_ONLY) return cidrMap || {};
  const checker = isV6 ? isCfOfficialV6 : isCfOfficialV4;
  const out = {};
  for (const [cidr, ips] of Object.entries(cidrMap || {})) {
    const baseIp = cidr.split('/')[0];
    if (!checker(baseIp)) continue;
    out[cidr] = Array.isArray(ips) ? ips.filter(ip => checker(ip)) : ips;
  }
  return out;
}

function purgeHotDict(dict, isV6, purgeBlacklist, purgeNonCf) {
  const blChecker = isV6 ? isBlacklistedIPv6 : isBlacklistedIPv4;
  const cfChecker = isV6 ? isCfOfficialV6 : isCfOfficialV4;
  const isBad = ip => (purgeBlacklist && blChecker(ip)) || (purgeNonCf && !cfChecker(ip));
  let purged = 0;
  const out = {};
  for (const [cidr, info] of Object.entries(dict || {})) {
    const baseIp = cidr.split('/')[0];
    if (isBad(baseIp)) {
      purged++;
      continue;
    }
    if (info && (Array.isArray(info.all_ips) || Array.isArray(info.sample_ips))) {
      const origAll = Array.isArray(info.all_ips) ? info.all_ips : [];
      const origSample = Array.isArray(info.sample_ips) ? info.sample_ips : [];
      const cleanAll = origAll.filter(ip => !isBad(ip));
      const cleanSample = origSample.filter(ip => !isBad(ip));
      if (cleanAll.length !== origAll.length || cleanSample.length !== origSample.length) {
        purged++;
        if (origAll.length > 0 && cleanAll.length === 0) continue;
        out[cidr] = {
          ...info,
          all_ips: cleanAll,
          sample_ips: cleanSample.length ? cleanSample : cleanAll.slice(0, 5),
          unique_ips: cleanAll.length || info.unique_ips || 1
        };
        continue;
      }
    }
    out[cidr] = info;
  }
  return { dict: out, purged };
}

function isDomainIpBadV4(addr) {
  if (!isCfOfficialV4(addr)) return 'non_cf';
  if (isBlacklistedIPv4(addr)) return 'blacklist';
  const v = ipv4ToUint32(addr);
  if (DOMAIN_EXTRA_BLACKLIST_ENABLE && v !== null && COMPILED_DOM_EXTRA_V4.some(r => ((v & r.mask) >>> 0) === r.net)) return 'special_cf';
  return '';
}

function isDomainIpBadV6(addr) {
  if (!isCfOfficialV6(addr)) return 'non_cf';
  if (isBlacklistedIPv6(addr)) return 'blacklist';
  const v = ipv6ToBigInt(addr);
  if (DOMAIN_EXTRA_BLACKLIST_ENABLE && v !== null && COMPILED_DOM_EXTRA_V6.some(r => (v & r.mask) === r.net)) return 'special_cf';
  return '';
}

async function queryDohJson(domain, qtype, timeoutMs) {
  const url = `https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=${qtype}`;
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/dns-json', 'User-Agent': 'SubHub-Sync/3.4' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function checkDomainForCf(domain) {
  const [ra, raaaa] = await Promise.all([
    queryDohJson(domain, 'A', DOMAIN_FILTER_TIMEOUT_MS),
    queryDohJson(domain, 'AAAA', DOMAIN_FILTER_TIMEOUT_MS)
  ]);
  if (!ra && !raaaa) return { ok: true, reason: 'doh_timeout_keep' };
  const v4 = [];
  const v6 = [];
  for (const ans of ra?.Answer || []) {
    if (ans?.type === 1 && isIPv4(ans.data)) v4.push(ans.data);
  }
  for (const ans of raaaa?.Answer || []) {
    if (ans?.type === 28 && parseIPv6(ans.data)) v6.push(ans.data.toLowerCase());
  }
  if (v4.length === 0 && v6.length === 0) {
    // 仅在至少一边有明确响应且无 SERVFAIL 时判死，避免 DoH 临时异常误杀
    const sa = ra?.Status;
    const s6 = raaaa?.Status;
    if ((sa === 3 || sa === 0) || (s6 === 3 || s6 === 0)) {
      return { ok: false, reason: 'dead' };
    }
    return { ok: true, reason: 'doh_err_keep' };
  }
  for (const ip of v4) {
    const bad = isDomainIpBadV4(ip);
    if (bad) return { ok: false, reason: bad };
  }
  for (const ip of v6) {
    const bad = isDomainIpBadV6(ip);
    if (bad) return { ok: false, reason: bad };
  }
  return { ok: true, reason: 'ok' };
}

async function filterDomainsViaDoh(domains) {
  const unique = [...new Set(domains.map(d => String(d || '').trim().toLowerCase()).filter(Boolean))];
  const dropSet = new Set();
  const stats = { total: unique.length, dead: 0, non_cf: 0, blacklist: 0, special_cf: 0, timeout_kept: 0 };
  if (!unique.length) return { dropSet, stats };

  let cursor = 0;
  const workers = Math.min(DOMAIN_FILTER_CONCURRENCY, unique.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < unique.length) {
      const dom = unique[cursor++];
      const res = await checkDomainForCf(dom);
      if (!res.ok) {
        dropSet.add(dom);
        if (stats[res.reason] !== undefined) stats[res.reason]++;
      } else if (res.reason === 'doh_timeout_keep' || res.reason === 'doh_err_keep') {
        stats.timeout_kept++;
      }
    }
  }));
  return { dropSet, stats };
}

function parseItemToAddr(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.includes('://')) return null;
  const clean = trimmed.split('#')[0].trim();
  if (clean.startsWith('[')) {
    const close = clean.indexOf(']');
    return close !== -1 ? clean.slice(1, close).trim() : clean;
  }
  return (clean.match(/:/g) || []).length === 1 ? clean.split(':')[0].trim() : clean;
}

function extractIPsAndCIDRs(rawList = []) {
  const ip4Set = new Set(), ip6Set = new Set(), domainSet = new Set();
  const c4Sets = new Map(), c48Sets = new Map(), c64Sets = new Map();
  const addSet = (map, key, val) => {
    let s = map.get(key);
    if (!s) { s = new Set(); map.set(key, s); }
    s.add(val);
  };
  for (const raw of rawList) {
    const addr = parseItemToAddr(raw);
    if (!addr) continue;
    if (isPublicIPv4(addr)) {
      ip4Set.add(addr);
      addSet(c4Sets, toIPv4Subnet24(addr), addr);
    } else {
      const v6 = parseIPv6(addr);
      if (v6) {
        ip6Set.add(v6.ip);
        addSet(c48Sets, v6.cidr48, v6.ip);
        addSet(c64Sets, v6.cidr64, v6.ip);
      } else if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(addr)) {
        domainSet.add(addr);
      }
    }
  }
  const toObj = map => Object.fromEntries([...map].map(([k, s]) => [k, [...s]]));
  return {
    ip4: [...ip4Set], ip6: [...ip6Set], domains: [...domainSet],
    cidr4Map: toObj(c4Sets), cidr48Map: toObj(c48Sets), cidr64Map: toObj(c64Sets)
  };
}

function formatStamp(ms, offsetHours = 8) {
  const t = new Date(ms + offsetHours * 3600000);
  const p = n => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}+08:00`;
}

function calcCidrDynamicScore(info, nowMs, roundMs = CIDR_POLICY.roundMs, strengthK = CIDR_POLICY.strengthK) {
  const P = CIDR_POLICY;
  const lastMs = Date.parse(info?.last_seen || info?.first_seen || '') || nowMs;
  const firstMs = Date.parse(info?.first_seen || '') || lastMs;
  const idleDays = Math.max(0, (nowMs - lastMs) / 86400000);
  const ageMs = Math.max(0, nowMs - firstMs);
  const ageDays = ageMs / 86400000;
  const elapsedRounds = Math.max(1, Math.floor(ageMs / roundMs) + 1);
  const uniqueCount = info?.unique_ips || (Array.isArray(info?.all_ips) ? info.all_ips.length : 1) || 1;
  const hits = Math.max(1, info?.hits || 1);
  const persist = (Math.min(hits, elapsedRounds) + 1) / (elapsedRounds + 2);
  const breadth = 1 - Math.exp(-uniqueCount / strengthK);
  const fresh = Math.pow(0.5, idleDays / P.halfLifeDays);
  const tenure = 1 + (Math.min(ageDays, P.tenureDays) / P.tenureDays) * P.tenureBonus;
  return 100 * (P.persistWeight * persist + P.breadthWeight * breadth) * fresh * tenure;
}

function pruneAndRankCidrEntries(dict, nowMs, maxCapacity = Infinity, roundMs = CIDR_POLICY.roundMs, strengthK = CIDR_POLICY.strengthK) {
  const kept = [];
  let prunedCount = 0;
  for (const [cidr, info] of Object.entries(dict || {})) {
    if (!info) { prunedCount++; continue; }
    const lastMs = Date.parse(info.last_seen || info.first_seen || '') || nowMs;
    const hits = Math.max(1, info.hits || 1);
    if (nowMs - lastMs > CIDR_POLICY.ttlMs) { prunedCount++; continue; }
    if (hits <= 1 && (nowMs - lastMs > CIDR_POLICY.sandboxMs)) { prunedCount++; continue; }
    const isProtected = (hits <= 1) && (nowMs - lastMs <= CIDR_POLICY.sandboxMs);
    const score = calcCidrDynamicScore(info, nowMs, roundMs, strengthK);
    kept.push({ cidr, info, score, isProtected });
  }
  if (kept.length > maxCapacity) {
    kept.sort((a, b) => (a.isProtected !== b.isProtected ? (a.isProtected ? -1 : 1) : b.score - a.score));
    prunedCount += kept.length - maxCapacity;
    kept.length = maxCapacity;
  }
  kept.sort((a, b) => b.score - a.score);
  return { entries: kept.map(x => [x.cidr, x.info]), pruned: prunedCount > 0 };
}

function mergeCidrDict(targetDict, mapObj, validator, maxIps, maxCapacity, nowIso, nowMs, freshSet = null, roundMs = CIDR_POLICY.roundMs, strengthK = CIDR_POLICY.strengthK) {
  let changed = false;
  for (const [cidr, incomingIPs] of Object.entries(mapObj || {})) {
    if (!validator(cidr.split('/')[0])) continue;
    const existing = targetDict[cidr];
    const ipSet = new Set([
      ...(Array.isArray(existing?.all_ips) ? existing.all_ips : []),
      ...(Array.isArray(existing?.sample_ips) ? existing.sample_ips : []),
      ...(incomingIPs || [])
    ]);
    const prevUnique = existing ? (existing.unique_ips || 0) : 0;
    const lastMs = existing ? (Date.parse(existing.last_seen || '') || 0) : 0;
    const isFresh = !freshSet || (incomingIPs || []).some(ip => freshSet.has(ip));
    if (!existing) {
      const allList = [...ipSet].slice(0, maxIps);
      targetDict[cidr] = { hits: 1, unique_ips: allList.length, sample_ips: allList.slice(0, 5), all_ips: allList, first_seen: nowIso, last_seen: nowIso };
      changed = true;
      continue;
    }
    const firstMs = Date.parse(existing.first_seen || '') || lastMs || nowMs;
    const elapsedRounds = Math.max(1, Math.floor(Math.max(0, nowMs - firstMs) / roundMs) + 1);
    const baseHits = Math.max(1, Math.min(existing.hits || 1, elapsedRounds));
    const newRound = nowMs - lastMs >= roundMs;
    const uniqueGrew = ipSet.size > prevUnique;
    const bump = isFresh && newRound;
    const needClamp = (existing.hits || 1) > elapsedRounds;
    if (!uniqueGrew && !bump && !needClamp) continue;
    const allList = [...ipSet].slice(0, maxIps);
    targetDict[cidr] = {
      hits: baseHits + (bump ? 1 : 0),
      unique_ips: allList.length,
      sample_ips: allList.slice(0, 5),
      all_ips: allList,
      first_seen: existing.first_seen || nowIso,
      last_seen: (bump || uniqueGrew) ? nowIso : (existing.last_seen || nowIso)
    };
    changed = true;
  }
  const prunedRes = pruneAndRankCidrEntries(targetDict, nowMs, maxCapacity, roundMs, strengthK);
  if (prunedRes.pruned) changed = true;
  return { dict: Object.fromEntries(prunedRes.entries), changed };
}

// ======================== 订阅源拉取与别名元数据 ========================
function parseNoteWithOverrides(rawNote = '') {
  const str = String(rawNote || '').trim();
  const qIdx = str.indexOf('?');
  if (qIdx === -1) return { tag: str, ov: {} };
  const tag = str.slice(0, qIdx).trim();
  const ov = {};
  let matched = false;
  for (const part of str.slice(qIdx + 1).split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1).trim().toLowerCase();
    const boolVal = (v === '1' || v === 'true') ? true : ((v === '0' || v === 'false') ? false : undefined);
    if (boolVal === undefined) continue;
    if (k === 'time' || k === 'ts' || k === 'timestamp') { ov.time = boolVal; matched = true; }
    else if (k === 'alias' || k === 'meta' || k === 'src') { ov.alias = boolVal; matched = true; }
    else if (k === 'iptype' || k === 'ipmeta' || k === 'type') { ov.iptype = boolVal; matched = true; }
    else if (k === 'strip' || k === 'strip_alias') { ov.strip = boolVal; matched = true; }
  }
  return matched ? { tag, ov } : { tag: str, ov: {} };
}

const encodeOverrideMeta = ov => (ov && Object.keys(ov).length) ? (OVERRIDE_SEP + JSON.stringify(ov)) : '';

function attachSourceTag(line, sourceTag, mark = false, ov = null) {
  const idx = line.indexOf('#');
  const base = idx === -1 ? line : line.slice(0, idx);
  const existingNote = idx === -1 ? '' : line.slice(idx + 1).trim();
  const ovSuffix = encodeOverrideMeta(ov);
  if (mark) return `${base}#${existingNote}${SOURCE_TAG_SEP}${sourceTag || ''}${ovSuffix}`;
  if (!sourceTag && !ovSuffix) return line;
  const showTag = sourceTag && ov?.alias !== false;
  const noteText = showTag ? (existingNote ? `${existingNote} [${sourceTag}]` : `[${sourceTag}]`) : existingNote;
  return `${base}#${noteText}${ovSuffix}`;
}

function dedupeIpItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const addrPort = item.split('#')[0].trim().toLowerCase();
    if (!addrPort || seen.has(addrPort)) continue;
    seen.add(addrPort);
    out.push(item);
  }
  return out;
}

async function fetchRemoteApis(bestApis, appendSource = true, srcMeta = {}, nowIso = '') {
  const ipLines = [], nodeLines = [], fresh = new Set();
  let metaDirty = false;
  const results = await Promise.allSettled(bestApis.map(async api => {
    const hashIdx = api.indexOf('#');
    const rawUrl = hashIdx > -1 ? api.slice(0, hashIdx).trim() : api.trim();
    const parsedNote = hashIdx > -1 ? parseNoteWithOverrides(api.slice(hashIdx + 1)) : { tag: '', ov: {} };
    const sourceTag = appendSource ? parsedNote.tag : '';
    const sourceOv = parsedNote.ov;
    let targetUrl = rawUrl.replace(/^sub:\/\//i, 'https://');
    if (!targetUrl.startsWith('http')) targetUrl = 'https://' + targetUrl;
    const res = await fetch(targetUrl, { headers: { 'User-Agent': 'SubHub-Sync/3.4' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const lines = (await res.text()).split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
    const norm = lines.filter(l => l && !l.startsWith('#')).sort().join('\n');
    const h = sha256(norm).slice(0, 12);
    const prev = srcMeta[rawUrl];
    const changed = !prev || prev.h !== h;
    if (changed) {
      srcMeta[rawUrl] = { h, n: lines.length, c: nowIso };
      metaDirty = true;
    }
    return { rawUrl, lines, sourceTag, sourceOv, changed };
  }));

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status !== 'fulfilled') {
      console.warn(`  ❌ [拉取失败] ${bestApis[i]} -> ${r.reason?.message || r.reason}`);
      continue;
    }
    const { rawUrl, lines, sourceTag, sourceOv, changed } = r.value;
    const tagTxt = sourceTag ? ` [${sourceTag}]` : '';
    console.log(`  ${changed ? '🔄 [源有变动]' : '⏭️ [源无变动]'}${tagTxt} ${rawUrl} (${lines.length} 行)`);
    for (const line of lines) {
      if (line.includes('://')) nodeLines.push(attachSourceTag(line, sourceTag, false, sourceOv));
      else if (line.includes('.') || line.includes(':')) {
        ipLines.push(attachSourceTag(line, sourceTag, true, sourceOv));
        if (changed) {
          const addr = parseItemToAddr(line);
          if (addr) fresh.add(addr);
        }
      }
    }
  }
  return { ipLines, nodeLines, fresh, metaDirty };
}

// ======================== SSTP 并发 TLS 探测（Node 原生 node:tls） ========================
function parseVpngateCsvLine(line) {
  const cols = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur); cur = '';
    } else cur += ch;
  }
  cols.push(cur);
  return cols;
}

function parseVpngateCandidates(csvText, allowedCountries, maxSessions) {
  const stats = { totalRows: 0, badIp: 0, publicSkip: 0, wrongCountry: 0, overSessions: 0, dupIp: 0, kept: 0 };
  if (!csvText) return { items: [], stats };
  const allowedSet = new Set(allowedCountries);
  const seenIp = new Set();
  const items = [];
  for (const rawLine of csvText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*') || line.startsWith('#')) continue;
    const cols = parseVpngateCsvLine(line);
    if (cols.length < 8) continue;
    stats.totalRows++;
    const hostName = (cols[0] || '').trim();
    const ip = (cols[1] || '').trim();
    const cc = (cols[6] || '').trim().toUpperCase();
    if (!ip || !isPublicIPv4(ip)) { stats.badIp++; continue; }
    if (SSTP_PUBLIC_FILTER && (hostName.toLowerCase().startsWith('public') || ip.startsWith('219.100.37.'))) { stats.publicSkip++; continue; }
    if (!allowedSet.has(cc)) { stats.wrongCountry++; continue; }
    const sessions = parseInt(cols[7], 10);
    if (Number.isFinite(sessions) && sessions > maxSessions) { stats.overSessions++; continue; }
    if (seenIp.has(ip)) { stats.dupIp++; continue; }
    seenIp.add(ip);
    let port = 443;
    let guessed443 = false;
    if (cols[14]) {
      try {
        const ovpn = Buffer.from(cols[14].trim(), 'base64').toString('utf8');
        const isUdpOnly = /^\s*proto\s+udp/im.test(ovpn) && !/^\s*proto\s+tcp/im.test(ovpn);
        if (isUdpOnly) {
          guessed443 = true;
        } else {
          const pm = ovpn.match(/^\s*remote\s+\S+\s+(\d+)/m);
          if (pm) {
            const p = parseInt(pm[1], 10);
            if (p >= 1 && p <= 65535) port = p;
          }
        }
      } catch {}
    }
    stats.kept++;
    items.push({
      hostName, ip, port, cc, guessed443,
      score: Number(cols[2]) || 0,
      ping: Number.isFinite(Number(cols[3])) && Number(cols[3]) >= 0 ? Number(cols[3]) : 999,
      speed: Number(cols[4]) || 0,
      sessions: Number.isFinite(sessions) ? sessions : 0
    });
  }
  return { items, stats };
}

function parseVpngateHtmlCandidates(htmlText, allowedCountries, maxSessions) {
  const stats = { totalRows: 0, noSstp: 0, wrongCountry: 0, publicSkip: 0, overSessions: 0, kept: 0 };
  if (!htmlText) return { items: [], stats };
  const allowedSet = new Set(allowedCountries);
  const items = [];
  const rows = htmlText.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
  for (const row of rows) {
    if (!row.includes('.opengw.net') || !row.includes('/flags/')) continue;
    stats.totalRows++;
    const ccMatch = row.match(/\/flags\/([A-Z]{2})\.png/i);
    const cc = ccMatch ? ccMatch[1].toUpperCase() : '';
    const sstpCellMatch = row.match(/<td[^>]*>(?:(?!<\/td>)[\s\S])*?howto_sstp\.aspx(?:(?!<\/td>)[\s\S])*?<\/td>/i);
    if (!sstpCellMatch) { stats.noSstp++; continue; }
    const sstpCellPlain = sstpCellMatch[0].replace(/<wbr\s*\/?>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ');
    const sstpHostMatch = sstpCellPlain.match(/([a-z0-9.-]+\.opengw\.net)(?:\s*:\s*(\d{1,5}))?/i);
    if (!sstpHostMatch) { stats.noSstp++; continue; }

    const plain = row.replace(/<wbr\s*\/?>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
    const ipMatch = plain.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
    if (!ipMatch) continue;
    const ip = ipMatch[1];
    if (!isPublicIPv4(ip)) continue;

    const hostName = sstpHostMatch[1].replace(/\.opengw\.net$/i, '');
    const port = sstpHostMatch[2] ? parseInt(sstpHostMatch[2], 10) : 443;
    if (SSTP_PUBLIC_FILTER && (hostName.toLowerCase().startsWith('public') || ip.startsWith('219.100.37.'))) { stats.publicSkip++; continue; }
    if (!cc || !allowedSet.has(cc)) { stats.wrongCountry++; continue; }

    const sessMatch = plain.match(/(\d+)\s*(?:sessions?|会话|セッション)/i);
    const sessions = sessMatch ? parseInt(sessMatch[1], 10) : 0;
    if (Number.isFinite(sessions) && sessions > maxSessions) { stats.overSessions++; continue; }

    const pingMatch = plain.match(/Ping:\s*(\d+)\s*ms/i);
    const ping = pingMatch ? parseInt(pingMatch[1], 10) : 999;
    const speedMatch = plain.match(/([\d.,]+)\s*Mbps/i);
    const speed = speedMatch ? Math.round(parseFloat(speedMatch[1].replace(/,/g, '')) * 1e6) : 0;
    const scoreMatch = plain.match(/([\d,]+)$/);
    const score = scoreMatch ? parseInt(scoreMatch[1].replace(/,/g, ''), 10) : 0;

    stats.kept++;
    items.push({ hostName, ip, port: (port >= 1 && port <= 65535) ? port : 443, cc, score, ping, speed, sessions });
  }
  return { items, stats };
}

async function fetchVpngateHtml() {
  const url = 'https://www.vpngate.net/en/';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) SubHub-Sync/3.4' },
        signal: AbortSignal.timeout(25000)
      });
      if (res.ok) {
        const html = await res.text();
        if (html.includes('.opengw.net')) return html;
      }
    } catch {}
    if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
  }
  return '';
}

function selectBalancedCandidates(items, countries, limit = 0) {
  const buckets = new Map(countries.map(cc => [cc, []]));
  for (const it of items) buckets.get(it.cc)?.push(it);
  for (const arr of buckets.values()) {
    arr.sort((a, b) => ((a.port === 443 ? 0 : 1) - (b.port === 443 ? 0 : 1)) || (b.score - a.score) || (a.ping - b.ping));
  }
  const maxCount = limit > 0 ? limit : items.length;
  const selected = [];
  const cursors = new Map(countries.map(cc => [cc, 0]));
  while (selected.length < maxCount) {
    let progressed = false;
    for (const cc of countries) {
      if (selected.length >= maxCount) break;
      const arr = buckets.get(cc);
      const idx = cursors.get(cc) || 0;
      if (arr && idx < arr.length) {
        selected.push(arr[idx]);
        cursors.set(cc, idx + 1);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return selected;
}

function probeSstpCandidate(candidate, timeoutMs) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const targetPort = candidate.port || 443;
    let settled = false;
    let buf = '';
    const done = res => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(res);
    };
    const timer = setTimeout(() => done({ ok: false, err: 'timeout' }), timeoutMs);
    const sock = tls.connect({
      host: candidate.ip,
      port: targetPort,
      rejectUnauthorized: false,
      timeout: timeoutMs
    }, () => {
      const hostHdr = targetPort === 443 ? candidate.ip : `${candidate.ip}:${targetPort}`;
      const reqHead = Buffer.from(`SSTP_DUPLEX_POST /sra_{BA195980-CD49-458b-9E23-C84EE0ADCD75}/ HTTP/1.1\r\nHost: ${hostHdr}\r\nContent-Length: 18446744073709551615\r\nSSTPCORRELATIONID: {${crypto.randomUUID()}}\r\n\r\n`);
      const sstpCtrl = Buffer.from([0x10, 0x01, 0x00, 0x0e, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x00, 0x06, 0x00, 0x01]);
      sock.write(Buffer.concat([reqHead, sstpCtrl]));
    });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const statusLine = buf.slice(0, nl).replace(/\r$/, '');
        if (/^HTTP\/1\.[01]\s+200(?:\s|$)/i.test(statusLine)) {
          done({
            ok: true,
            node: {
              host: candidate.ip, port: targetPort, user: 'vpn', pass: 'vpn',
              cc: candidate.cc, ping: candidate.ping, rtt: Math.max(1, Date.now() - t0),
              speed: candidate.speed, score: candidate.score, sessions: candidate.sessions
            }
          });
        } else {
          done({ ok: false, err: statusLine || 'non-200' });
        }
      }
    });
    sock.on('error', e => done({ ok: false, err: e.message }));
    sock.on('timeout', () => done({ ok: false, err: 'socket_timeout' }));
    sock.on('end', () => done({ ok: false, err: 'eof' }));
  });
}

function isCompleteVpngateCsv(text, requireEofMarker = false) {
  if (!text) return false;
  const lines = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.length < 5) return false;
  if (requireEofMarker) {
    const lastLine = lines[lines.length - 1];
    if (!lastLine.startsWith('*')) return false;
  }
  return true;
}

async function fetchCsvWithRetries(url, { retries = 3, timeoutMs = 40000, requireEofMarker = false, label = url } = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'SubHub-Sync/3.4' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        const text = await res.text();
        if (isCompleteVpngateCsv(text, requireEofMarker)) return text;
        console.warn(`  ⚠️ [${label}] 第 ${attempt}/${retries} 次拉取不完整 (缺少末尾 * 完结标记或行数过少)`);
      } else {
        console.warn(`  ⚠️ [${label}] 第 ${attempt}/${retries} 次返回 HTTP ${res.status}`);
      }
    } catch (e) {
      console.warn(`  ⚠️ [${label}] 第 ${attempt}/${retries} 次拉取失败: ${e?.message || e}`);
    }
    if (attempt < retries) await new Promise(r => setTimeout(r, 2000 * attempt));
  }
  return '';
}

async function fetchSstpCsv() {
  const isOfficial = /vpngate\.net\/api\/iphone/i.test(DEFAULT_VPNGATE_URL);
  const csvText = await fetchCsvWithRetries(DEFAULT_VPNGATE_URL, {
    retries: 3,
    timeoutMs: isOfficial ? 40000 : 15000,
    requireEofMarker: isOfficial,
    label: 'vpngate'
  });
  return { csvText, sourceName: 'vpngate' };
}

async function runSstpProbe(csvText, sourceName, oldAliveList = [], htmlText = '') {
  if (!csvText && !htmlText) return { alive: [], sourceName, probed: 0, reprobed: 0, error: 'fetch_failed' };
  const csvRes = parseVpngateCandidates(csvText, DEFAULT_SSTP_COUNTRIES, SSTP_MAX_SESSIONS);
  const htmlRes = parseVpngateHtmlCandidates(htmlText, DEFAULT_SSTP_COUNTRIES, SSTP_MAX_SESSIONS);
  console.log(`  📋 [CSV 过滤漏斗] 源=${sourceName} | 总行=${csvRes.stats.totalRows} -> 保留=${csvRes.stats.kept} (非目标国=${csvRes.stats.wrongCountry}, public跳过=${csvRes.stats.publicSkip}, 会话>${SSTP_MAX_SESSIONS}=${csvRes.stats.overSessions}, 无效IP=${csvRes.stats.badIp})`);
  if (htmlText) {
    console.log(`  🌐 [HTML MS-SSTP] 总行=${htmlRes.stats.totalRows} -> 保留=${htmlRes.stats.kept} (非目标国=${htmlRes.stats.wrongCountry}, 无SSTP=${htmlRes.stats.noSstp}, public跳过=${htmlRes.stats.publicSkip}, 会话>${SSTP_MAX_SESSIONS}=${htmlRes.stats.overSessions})`);
  }
  const merged = [...csvRes.items];
  const byIp = new Map();
  merged.forEach((c, idx) => byIp.set(c.ip, idx));
  const mergedSeen = new Set(merged.map(c => `${c.ip}:${c.port}`));
  let htmlAdded = 0;
  for (const h of htmlRes.items) {
    const key = `${h.ip}:${h.port}`;
    const prevIdx = byIp.get(h.ip);
    if (prevIdx !== undefined && merged[prevIdx].guessed443 && h.port !== 443) {
      mergedSeen.delete(`${merged[prevIdx].ip}:${merged[prevIdx].port}`);
      merged[prevIdx] = { ...merged[prevIdx], port: h.port, guessed443: false };
      mergedSeen.add(key);
      htmlAdded++;
    } else if (!mergedSeen.has(key)) {
      mergedSeen.add(key);
      merged.push(h);
      htmlAdded++;
    }
  }
  if (htmlAdded > 0) console.log(`  ➕ [HTML 补充] 去重后新增 ${htmlAdded} 个 MS-SSTP 候选`);
  const candidates = selectBalancedCandidates(merged, DEFAULT_SSTP_COUNTRIES, SSTP_PROBE_LIMIT);
  const seen = new Set(candidates.map(c => `${c.ip}:${c.port}`));
  const allowedSet = new Set(DEFAULT_SSTP_COUNTRIES);
  let reprobed = 0;
  for (const prev of oldAliveList || []) {
    if (!prev?.host || !isPublicIPv4(prev.host)) continue;
    const port = Number(prev.port) || 443;
    const cc = String(prev.cc || '').toUpperCase();
    if (!allowedSet.has(cc)) continue;
    const key = `${prev.host}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reprobed++;
    candidates.push({
      hostName: prev.hostName || '',
      ip: prev.host,
      port,
      cc,
      score: Number(prev.score) || 0,
      ping: Number.isFinite(Number(prev.ping)) ? Number(prev.ping) : 999,
      speed: Number(prev.speed) || 0,
      sessions: Number(prev.sessions) || 0
    });
  }
  const alive = [];
  const failReasons = new Map();
  const ccStats = new Map();
  const ensureCc = cc => {
    let s = ccStats.get(cc);
    if (!s) { s = { total: 0, ok: 0, fail: 0 }; ccStats.set(cc, s); }
    return s;
  };
  const classifyErr = err => {
    const msg = String(err || 'unknown').trim();
    if (/^(timeout|socket_timeout)$/i.test(msg)) return '超时 (timeout)';
    if (/ECONNREFUSED/i.test(msg)) return '连接被拒绝 (ECONNREFUSED)';
    if (/ECONNRESET|hang up|^eof$/i.test(msg)) return '连接重置/断开 (RESET/EOF)';
    if (/EHOSTUNREACH|ENETUNREACH/i.test(msg)) return '路由不可达 (UNREACH)';
    if (/^HTTP\/1\.[01]\s+\d+/i.test(msg)) return `非200响应 (${msg.slice(0, 20)})`;
    if (/non-200/i.test(msg)) return '非200响应 (non-200)';
    if (/TLS|SSL|CERT|ERR_TLS|wrong version|handshake/i.test(msg)) return 'TLS 握手失败';
    return msg.slice(0, 32);
  };
  const step = SSTP_PROBE_CONCURRENCY > 0 ? SSTP_PROBE_CONCURRENCY : Math.max(1, candidates.length);
  for (let i = 0; i < candidates.length; i += step) {
    const batch = candidates.slice(i, i + step);
    const results = await Promise.all(batch.map(async c => ({ c, r: await probeSstpCandidate(c, SSTP_PROBE_TIMEOUT_MS) })));
    for (const { c, r } of results) {
      const st = ensureCc(c.cc);
      st.total++;
      if (r.ok && r.node) {
        st.ok++;
        alive.push(r.node);
      } else {
        st.fail++;
        const reason = classifyErr(r.err);
        let entry = failReasons.get(reason);
        if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
        entry.count++;
        if (entry.samples.length < 3) entry.samples.push(`${c.ip}:${c.port}(${c.cc})`);
      }
    }
  }
  alive.sort((a, b) => (b.score - a.score) || (a.rtt - b.rtt));
  return { alive, sourceName, probed: candidates.length, reprobed, failReasons, ccStats };
}

function printSstpProbeReport(sstpRes) {
  const { alive, probed, ccStats, failReasons } = sstpRes;
  const failedTotal = Math.max(0, probed - alive.length);
  const visLen = s => [...String(s)].reduce((n, ch) => n + (/[\u2E80-\u9FFF\uFF00-\uFFEF]/.test(ch) ? 2 : 1), 0);
  const pad = (s, w) => {
    const str = String(s);
    return str + ' '.repeat(Math.max(0, w - visLen(str)));
  };

  console.log('  ┌──────────┬────────┬────────┬────────┬──────────┐');
  console.log('  │ 地区     │ 候选   │ 存活   │ 失败   │ 存活率   │');
  console.log('  ├──────────┼────────┼────────┼────────┼──────────┤');
  for (const [cc, st] of [...(ccStats || new Map()).entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rate = st.total ? `${((st.ok / st.total) * 100).toFixed(1)}%` : '0.0%';
    console.log(`  │ ${pad(cc, 8)} │ ${pad(st.total, 6)} │ ${pad(st.ok, 6)} │ ${pad(st.fail, 6)} │ ${pad(rate, 8)} │`);
  }
  console.log('  └──────────┴────────┴────────┴────────┴──────────┘');

  const sortedFails = [...(failReasons || new Map()).entries()].sort((a, b) => b[1].count - a[1].count);
  if (sortedFails.length > 0) {
    console.log('  ┌──────────────────────────────────┬──────┬────────┬─────────────────────────────────────────────┐');
    console.log('  │ 失败原因                         │ 数量 │ 占比   │ 示例节点                                    │');
    console.log('  ├──────────────────────────────────┼──────┼────────┼─────────────────────────────────────────────┤');
    for (const [reason, info] of sortedFails) {
      const pct = failedTotal ? `${((info.count / failedTotal) * 100).toFixed(1)}%` : '0.0%';
      const samples = info.samples.join(', ').slice(0, 43);
      console.log(`  │ ${pad(reason, 32)} │ ${pad(info.count, 4)} │ ${pad(pct, 6)} │ ${pad(samples, 43)} │`);
    }
    console.log('  └──────────────────────────────────┴──────┴────────┴─────────────────────────────────────────────┘');
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      '### SSTP 节点探测统计',
      '',
      `> 候选总数: **${probed}** | 存活: **${alive.length}** | 失败: **${failedTotal}**` + (sstpRes.reprobed ? ` | 历史补测: **${sstpRes.reprobed}**` : ''),
      '',
      '| 地区 | 候选 | 存活 | 失败 | 存活率 |',
      '| --- | ---: | ---: | ---: | ---: |'
    ];
    for (const [cc, st] of [...(ccStats || new Map()).entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const rate = st.total ? `${((st.ok / st.total) * 100).toFixed(1)}%` : '0.0%';
      md.push(`| ${cc} | ${st.total} | ${st.ok} | ${st.fail} | ${rate} |`);
    }
    if (sortedFails.length > 0) {
      md.push('', '| 失败原因 | 数量 | 占比 | 示例节点 |', '| --- | ---: | ---: | --- |');
      for (const [reason, info] of sortedFails) {
        const pct = failedTotal ? `${((info.count / failedTotal) * 100).toFixed(1)}%` : '0.0%';
        md.push(`| ${reason} | ${info.count} | ${pct} | ${info.samples.join(', ')} |`);
      }
    }
    md.push('');
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join('\n') + '\n', 'utf8'); } catch {}
  }
}


// ======================== TURN TCP 并发中继探测（仅免密开放节点或显式凭证） ========================
const STUN_MAGIC = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
const STUN_MT = { ALLOC_REQ: 0x0003, ALLOC_OK: 0x0103, ALLOC_ERR: 0x0113, PERM_REQ: 0x0008, PERM_OK: 0x0108, CONN_REQ: 0x000a, CONN_OK: 0x010a, BIND_REQ: 0x000b, BIND_OK: 0x010b };
const STUN_AT = { USER: 0x0006, INTEGRITY: 0x0008, ERROR: 0x0009, PEER: 0x0012, REALM: 0x0014, NONCE: 0x0015, TRANSPORT: 0x0019, CONNID: 0x002a, SOFTWARE: 0x8022 };

function stunAttr(type, val) {
  const pad = (4 - (val.length % 4)) % 4;
  const b = Buffer.alloc(4 + val.length + pad);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(val.length, 2);
  val.copy(b, 4);
  return b;
}

function stunMsg(type, tid, attrs = []) {
  const body = Buffer.concat(attrs);
  const hdr = Buffer.alloc(20);
  hdr.writeUInt16BE(type, 0);
  hdr.writeUInt16BE(body.length, 2);
  STUN_MAGIC.copy(hdr, 4);
  tid.copy(hdr, 8);
  return Buffer.concat([hdr, body]);
}

function stunXorPeer(ip, port) {
  const b = Buffer.alloc(8);
  b[1] = 1;
  b.writeUInt16BE(port ^ 0x2112, 2);
  const parts = ip.split('.');
  for (let i = 0; i < 4; i++) b[4 + i] = (Number(parts[i]) || 0) ^ STUN_MAGIC[i];
  return b;
}

function stunSign(msg, key) {
  if (!key) return msg;
  const copy = Buffer.from(msg);
  copy.writeUInt16BE(msg.length - 20 + 24, 2);
  const hmac = crypto.createHmac('sha1', key).update(copy).digest();
  return Buffer.concat([copy, stunAttr(STUN_AT.INTEGRITY, hmac)]);
}

function stunParse(buf) {
  if (!buf || buf.length < 20) return null;
  if (!buf.subarray(4, 8).equals(STUN_MAGIC)) return null;
  const ml = buf.readUInt16BE(2);
  if (buf.length < 20 + ml) return null;
  const attrs = {};
  for (let o = 20; o + 4 <= 20 + ml;) {
    const t = buf.readUInt16BE(o);
    const l = buf.readUInt16BE(o + 2);
    if (o + 4 + l > 20 + ml) break;
    attrs[t] = buf.subarray(o + 4, o + 4 + l);
    o += 4 + l + ((4 - (l % 4)) % 4);
  }
  const errData = attrs[STUN_AT.ERROR];
  const errCode = (errData && errData.length >= 4) ? ((errData[2] & 7) * 100 + errData[3]) : 0;
  return { type: buf.readUInt16BE(0), attrs, errCode, totalLen: 20 + ml };
}

function connectTcpWithTimeout(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      sock.destroy();
      reject(new Error('timeout'));
    }, timeoutMs);
    sock.once('connect', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', err => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function createStunReader(sock) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let waiter = null;
  const tryFlush = () => {
    if (!waiter) return;
    if (buf.length >= 20) {
      if (!buf.subarray(4, 8).equals(STUN_MAGIC)) {
        const w = waiter; waiter = null; w.rej(new Error('non_stun'));
        return;
      }
      const ml = buf.readUInt16BE(2);
      if (buf.length >= 20 + ml) {
        const pkt = stunParse(buf.subarray(0, 20 + ml));
        buf = buf.subarray(20 + ml);
        const w = waiter; waiter = null; w.res(pkt);
        return;
      }
    }
    if (ended) {
      const w = waiter; waiter = null; w.rej(new Error('eof'));
    }
  };
  sock.on('data', chunk => { buf = Buffer.concat([buf, chunk]); tryFlush(); });
  sock.on('end', () => { ended = true; tryFlush(); });
  sock.on('close', () => { ended = true; tryFlush(); });
  sock.on('error', err => {
    ended = true;
    if (waiter) { const w = waiter; waiter = null; w.rej(err); }
  });
  return timeoutMs => new Promise((res, rej) => {
    const t = setTimeout(() => {
      if (waiter && waiter.rej === wrappedRej) waiter = null;
      rej(new Error('timeout'));
    }, timeoutMs);
    const wrappedRes = v => { clearTimeout(t); res(v); };
    const wrappedRej = e => { clearTimeout(t); rej(e); };
    waiter = { res: wrappedRes, rej: wrappedRej };
    tryFlush();
  });
}

const COUNTRY_NAME_TO_CC = {
  'united states': 'US', 'united states of america': 'US', 'usa': 'US',
  'china': 'CN', 'hong kong': 'HK', 'macao': 'MO', 'macau': 'MO', 'taiwan': 'TW', 'taiwan, province of china': 'TW', 'chinese taipei': 'TW', '中華民國': 'TW', '台湾': 'TW',
  'japan': 'JP', 'south korea': 'KR', 'korea': 'KR', 'korea (south)': 'KR', 'republic of korea': 'KR', 'korea, republic of': 'KR', '韩国': 'KR',
  'singapore': 'SG', 'germany': 'DE', 'france': 'FR', 'united kingdom': 'GB', 'uk': 'GB', 'great britain': 'GB',
  'russia': 'RU', 'russian federation': 'RU', 'netherlands': 'NL', 'the netherlands': 'NL',
  'canada': 'CA', 'australia': 'AU', 'india': 'IN', 'brazil': 'BR', 'poland': 'PL',
  'sweden': 'SE', 'finland': 'FI', 'italy': 'IT', 'spain': 'ES', 'switzerland': 'CH',
  'turkey': 'TR', 'türkiye': 'TR', 'vietnam': 'VN', 'viet nam': 'VN', 'indonesia': 'ID',
  'thailand': 'TH', 'malaysia': 'MY', 'philippines': 'PH', 'ukraine': 'UA',
  'czechia': 'CZ', 'czech republic': 'CZ', 'austria': 'AT', 'belgium': 'BE', 'norway': 'NO',
  'denmark': 'DK', 'ireland': 'IE', 'portugal': 'PT', 'romania': 'RO', 'hungary': 'HU',
  'greece': 'GR', 'israel': 'IL', 'united arab emirates': 'AE', 'saudi arabia': 'SA',
  'south africa': 'ZA', 'mexico': 'MX', 'argentina': 'AR', 'chile': 'CL', 'colombia': 'CO',
  'new zealand': 'NZ', 'kazakhstan': 'KZ', 'luxembourg': 'LU', 'bulgaria': 'BG',
  'latvia': 'LV', 'lithuania': 'LT', 'estonia': 'EE', 'slovakia': 'SK', 'slovenia': 'SI',
  'croatia': 'HR', 'serbia': 'RS', 'moldova': 'MD', 'belarus': 'BY', 'georgia': 'GE',
  'armenia': 'AM', 'azerbaijan': 'AZ', 'pakistan': 'PK', 'bangladesh': 'BD', 'egypt': 'EG',
  'nigeria': 'NG', 'kenya': 'KE', 'iceland': 'IS', 'cyprus': 'CY', 'malta': 'MT',
  'peru': 'PE', 'venezuela': 'VE', 'ecuador': 'EC', 'uruguay': 'UY', 'panama': 'PA',
  'costa rica': 'CR', 'cambodia': 'KH', 'myanmar': 'MM', 'laos': 'LA', 'mongolia': 'MN',
  'uzbekistan': 'UZ', 'iran': 'IR', 'iraq': 'IQ', 'jordan': 'JO', 'qatar': 'QA',
  'kuwait': 'KW', 'bahrain': 'BH', 'oman': 'OM', 'morocco': 'MA', 'algeria': 'DZ', 'tunisia': 'TN'
};

function normalizeCountryCode(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (/^[A-Za-z]{2}$/.test(s)) {
    const u = s.toUpperCase();
    return u === 'UK' ? 'GB' : u;
  }
  return COUNTRY_NAME_TO_CC[s.toLowerCase()] || '';
}

function parseTurnCandidateLine(raw) {
  let s = String(raw || '').trim();
  if (!s || s.startsWith('#') || s.startsWith('//')) return null;
  if (/^turn:\/\//i.test(s)) s = s.slice(7);
  s = s.split('#')[0].split('/')[0].trim();
  let user = '', pass = '', hostPort = s;
  const at = s.lastIndexOf('@');
  if (at !== -1) {
    const cred = s.slice(0, at);
    hostPort = s.slice(at + 1);
    const col = cred.indexOf(':');
    if (col === -1) user = cred;
    else { user = cred.slice(0, col); pass = cred.slice(col + 1); }
  }
  if (hostPort.startsWith('[')) return null; // 跳过 IPv6（Actions 默认无 IPv6 出口）
  const col = hostPort.lastIndexOf(':');
  const host = col !== -1 ? hostPort.slice(0, col).trim() : hostPort.trim();
  const port = col !== -1 ? (parseInt(hostPort.slice(col + 1), 10) || 3478) : 3478;
  if (!host || !(port >= 1 && port <= 65535)) return null;
  return { host, port, user, pass };
}

function parseTurnResultsLine(raw) {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('#') || s.startsWith('//')) return null;
  const parts = s.split(/\s+/);
  const hostPort = parts[0] || '';
  const mode = (parts[1] || '').toUpperCase();
  if (!hostPort || hostPort.startsWith('[')) return null;
  if (TURN_UDP_ONLY_FILTER && mode === 'UDP') return null; // 仅探测支持 TCP/ALL 的 TURN 节点
  const col = hostPort.lastIndexOf(':');
  const host = col !== -1 ? hostPort.slice(0, col).trim() : hostPort.trim();
  const port = col !== -1 ? (parseInt(hostPort.slice(col + 1), 10) || 3478) : 3478;
  if (!host || !(port >= 1 && port <= 65535)) return null;
  let user = '', pass = '';
  const credMatch = s.match(/\bCRED\(([^)]*)\)/);
  if (credMatch) {
    const credStr = credMatch[1];
    const ci = credStr.indexOf(':');
    if (ci === -1) user = credStr;
    else { user = credStr.slice(0, ci); pass = credStr.slice(ci + 1); }
  } else if (!/\bNO_AUTH\b/.test(s)) {
    return null;
  }
  return { host, port, user, pass };
}

async function fetchTurnCandidates(oldTurnList = []) {
  const seen = new Set();
  const credHostPorts = new Set();
  const list = [];
  const addItem = (item, source) => {
    if (!item?.host) return;
    const hp = `${item.host}:${item.port}`;
    if (!item.user && credHostPorts.has(hp)) return;
    if (item.user) credHostPorts.add(hp);
    const key = `${hp}:${item.user || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ ...item, source });
  };

  for (const line of (process.env.TURN_CANDIDATES || '').split(/[\r\n,;]+/)) {
    const parsed = parseTurnResultsLine(line) || parseTurnCandidateLine(line);
    if (parsed) addItem(parsed, 'env');
  }

  const [resultsRes, v4Res, hostRes] = await Promise.allSettled([
    TURN_RESULTS_URL ? fetch(TURN_RESULTS_URL, { signal: AbortSignal.timeout(15000) }).then(r => r.ok ? r.text() : '') : Promise.resolve(''),
    TURN_IPV4_LIST_URL ? fetch(TURN_IPV4_LIST_URL, { signal: AbortSignal.timeout(15000) }).then(r => r.ok ? r.text() : '') : Promise.resolve(''),
    TURN_HOST_LIST_URL ? fetch(TURN_HOST_LIST_URL, { signal: AbortSignal.timeout(15000) }).then(r => r.ok ? r.text() : '') : Promise.resolve('')
  ]);

  if (resultsRes.status === 'fulfilled' && resultsRes.value) {
    for (const line of resultsRes.value.split(/\r?\n/)) {
      const parsed = parseTurnResultsLine(line);
      if (parsed && isPublicIPv4(parsed.host)) addItem(parsed, 'turn-results');
    }
  }

  if (v4Res.status === 'fulfilled' && v4Res.value) {
    for (const line of v4Res.value.split(/\r?\n/)) {
      const parsed = parseTurnCandidateLine(line);
      if (parsed && isPublicIPv4(parsed.host)) addItem(parsed, 'stun-v4');
    }
  }

  if (hostRes.status === 'fulfilled' && hostRes.value) {
    const hostEntries = hostRes.value.split(/\r?\n/).map(parseTurnCandidateLine).filter(x => x && !isIPv4(x.host));
    await Promise.all(hostEntries.map(async entry => {
      try {
        const res = await dns.lookup(entry.host, { family: 4 });
        if (res?.address && isPublicIPv4(res.address)) {
          addItem({ ...entry, host: res.address, domain: entry.host }, 'stun-host');
        }
      } catch {}
    }));
  }

  let reprobed = 0;
  for (const prev of oldTurnList || []) {
    if (!prev?.host || !isPublicIPv4(prev.host)) continue;
    const item = { host: prev.host, port: Number(prev.port) || 3478, user: prev.user || '', pass: prev.pass || '', cc: prev.cc || '' };
    const key = `${item.host}:${item.port}:${item.user}`;
    if (!seen.has(key)) {
      reprobed++;
      addItem(item, 'reprobe');
    }
  }
  return { list, reprobed };
}

async function probeTurnTcpCandidate(cand, verifyIp, verifyHost, timeoutMs) {
  const t0 = Date.now();
  let ctrl = null, data = null;
  const close = () => {
    try { ctrl?.destroy(); } catch {}
    try { data?.destroy(); } catch {}
  };
  try {
    ctrl = await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
    const readCtrl = createStunReader(ctrl);
    const tid = () => crypto.randomBytes(12);
    const tp = Buffer.from([6, 0, 0, 0]); // TCP
    ctrl.write(stunMsg(STUN_MT.ALLOC_REQ, tid(), [stunAttr(STUN_AT.TRANSPORT, tp)]));
    let r = await readCtrl(timeoutMs);
    if (!r) { close(); return { ok: false, err: 'no_resp' }; }
    const sw = r.attrs[STUN_AT.SOFTWARE] ? r.attrs[STUN_AT.SOFTWARE].toString('utf8').replace(/\0/g, '').trim() : '';

    let key = null;
    let aa = [];
    if (r.type === STUN_MT.ALLOC_ERR) {
      if (r.errCode === 401 && cand.user && cand.pass) {
        const realm = (r.attrs[STUN_AT.REALM] || Buffer.alloc(0)).toString('utf8');
        const nonce = r.attrs[STUN_AT.NONCE] || Buffer.alloc(0);
        key = crypto.createHash('md5').update(`${cand.user}:${realm}:${cand.pass}`).digest();
        aa = [stunAttr(STUN_AT.USER, Buffer.from(cand.user)), stunAttr(STUN_AT.REALM, Buffer.from(realm)), stunAttr(STUN_AT.NONCE, nonce)];
        ctrl.write(stunSign(stunMsg(STUN_MT.ALLOC_REQ, tid(), [stunAttr(STUN_AT.TRANSPORT, tp), ...aa]), key));
        r = await readCtrl(timeoutMs);
      } else if (r.errCode === 401) {
        close();
        return { ok: false, err: 'auth_required' };
      } else {
        close();
        return { ok: false, err: `alloc_err_${r.errCode || r.type}` };
      }
    }
    if (!r || r.type !== STUN_MT.ALLOC_OK) {
      close();
      return { ok: false, err: r?.errCode ? `alloc_err_${r.errCode}` : 'alloc_failed' };
    }

    const peer = stunAttr(STUN_AT.PEER, stunXorPeer(verifyIp, 443));
    const permMsg = stunSign(stunMsg(STUN_MT.PERM_REQ, tid(), [peer, ...aa]), key);
    const connMsg = stunSign(stunMsg(STUN_MT.CONN_REQ, tid(), [peer, ...aa]), key);
    ctrl.write(Buffer.concat([permMsg, connMsg]));

    const pr = await readCtrl(timeoutMs);
    if (!pr || pr.type !== STUN_MT.PERM_OK) {
      close();
      return { ok: false, err: pr?.errCode ? `perm_err_${pr.errCode}` : 'perm_failed' };
    }
    const cr = await readCtrl(timeoutMs);
    const connId = cr?.attrs?.[STUN_AT.CONNID];
    if (!cr || cr.type !== STUN_MT.CONN_OK || !connId) {
      close();
      return { ok: false, err: cr?.errCode ? `conn_err_${cr.errCode}` : 'conn_failed' };
    }

    data = await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
    const readData = createStunReader(data);
    data.write(stunSign(stunMsg(STUN_MT.BIND_REQ, tid(), [stunAttr(STUN_AT.CONNID, connId), ...aa]), key));
    const br = await readData(timeoutMs);
    if (!br || br.type !== STUN_MT.BIND_OK) {
      close();
      return { ok: false, err: br?.errCode ? `bind_err_${br.errCode}` : 'bind_failed' };
    }

    // 通过 TURN 隧道真实完成一次 TLS + HTTP 请求并尝试读取出口地区
    const verifyPath = verifyHost === 'ipinfo.io' ? '/json' : (verifyHost === 'cloudflare.com' ? '/cdn-cgi/trace' : '/');
    const geo = await new Promise((resolve, reject) => {
      const t = setTimeout(() => { try { tsock.destroy(); } catch {} reject(new Error('tls_timeout')); }, timeoutMs);
      const tsock = tls.connect({ socket: data, servername: verifyHost }, () => {
        tsock.write(`GET ${verifyPath} HTTP/1.1\r\nHost: ${verifyHost}\r\nAccept: application/json\r\nUser-Agent: Mozilla/5.0\r\nConnection: close\r\n\r\n`);
      });
      let raw = '';
      tsock.on('data', chunk => {
        if (raw.length < 16384) raw += chunk.toString('utf8');
      });
      tsock.on('end', () => {
        clearTimeout(t);
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return reject(new Error('relay_bad_http'));
        const head = raw.slice(0, idx);
        let body = raw.slice(idx + 4);
        if (/transfer-encoding:\s*chunked/i.test(head)) {
          let decoded = '';
          let pos = 0;
          while (pos < body.length) {
            const crlf = body.indexOf('\r\n', pos);
            if (crlf === -1) break;
            const size = parseInt(body.slice(pos, crlf).split(';')[0].trim(), 16);
            if (!Number.isFinite(size) || size <= 0) break;
            decoded += body.slice(crlf + 2, crlf + 2 + size);
            pos = crlf + 2 + size + 2;
          }
          if (decoded) body = decoded;
        }
        let cc = '';
        let rawCountry = '';
        try {
          const j = JSON.parse(body);
          const rawName = String(j?.location?.country || j?.country || '').trim();
          cc = normalizeCountryCode(j?.location?.country_code || j?.country_code || rawName);
          if (!cc && rawName) rawCountry = rawName;
        } catch {
          const m = body.match(/"country_code"\s*:\s*"([A-Z]{2})"/i)
            || body.match(/"country"\s*:\s*"([^"]+)"/i)
            || body.match(/^loc=([A-Z]{2})$/m);
          if (m) {
            cc = normalizeCountryCode(m[1]);
            if (!cc) rawCountry = String(m[1] || '').trim();
          }
        }
        resolve({ cc, rawCountry, geoDiag: (cc || rawCountry) ? '' : `${head.split('\r\n')[0]} | ${body.replace(/\s+/g, ' ').slice(0, 100)}` });
      });
      tsock.on('error', err => { clearTimeout(t); reject(err); });
    });

    close();
    return {
      ok: true,
      rawCountry: geo.rawCountry || '',
      geoDiag: geo.geoDiag || '',
      node: {
        host: cand.host,
        port: cand.port,
        user: cand.user || '',
        pass: cand.pass || '',
        cc: geo.cc || cand.cc || '',
        rtt: Math.max(1, Date.now() - t0),
        sw
      }
    };
  } catch (e) {
    close();
    return { ok: false, err: e?.code || e?.message || 'error' };
  }
}

async function runTurnProbe(oldTurnList = []) {
  const { list, reprobed } = await fetchTurnCandidates(oldTurnList);
  if (!list.length) return { alive: [], probed: 0, reprobed: 0, failReasons: new Map() };
  let verifyHost = 'api.ipapi.is';
  let verifyIp = '';
  try {
    const res = await dns.lookup(verifyHost, { family: 4 });
    verifyIp = res?.address || '';
  } catch {}
  if (!verifyIp) {
    verifyHost = 'cloudflare.com';
    verifyIp = '1.1.1.1';
  }

  const classifyTurnErr = err => {
    const m = String(err || '');
    if (/timeout/i.test(m)) return '超时 (timeout)';
    if (/ECONNREFUSED/i.test(m)) return '连接被拒绝 (ECONNREFUSED)';
    if (/auth_required/i.test(m)) return '需要认证 (401)';
    if (/non_stun|eof|ECONNRESET/i.test(m)) return '非STUN/连接重置';
    if (/alloc_err|perm_err|conn_err|bind_err/i.test(m)) return `TURN拒绝 (${m.slice(0, 20)})`;
    return m.slice(0, 30) || '未知错误';
  };

  const alive = [];
  const failReasons = new Map();
  const unmappedCountries = new Map();
  let geoDiagSample = '';
  const results = await Promise.all(list.map(async c => ({ c, r: await probeTurnTcpCandidate(c, verifyIp, verifyHost, TURN_PROBE_TIMEOUT_MS) })));
  for (const { c, r } of results) {
    if (r.ok && r.node) {
      alive.push(r.node);
      if (!r.node.cc && r.rawCountry) {
        unmappedCountries.set(r.rawCountry, (unmappedCountries.get(r.rawCountry) || 0) + 1);
      }
      if (!r.node.cc && !geoDiagSample && r.geoDiag) geoDiagSample = r.geoDiag;
    } else {
      const reason = classifyTurnErr(r.err);
      let entry = failReasons.get(reason);
      if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
      entry.count++;
      if (entry.samples.length < 3) entry.samples.push(`${c.host}:${c.port}`);
    }
  }
  alive.sort((a, b) => a.rtt - b.rtt);
  return { alive, probed: list.length, reprobed, failReasons, unmappedCountries, geoDiagSample };
}

function printTurnProbeReport(turnRes) {
  const { alive, probed, reprobed, failReasons } = turnRes;
  const failedTotal = Math.max(0, probed - alive.length);
  const visLen = s => [...String(s)].reduce((n, ch) => n + (/[\u2E80-\u9FFF\uFF00-\uFFEF]/.test(ch) ? 2 : 1), 0);
  const pad = (s, w) => { const str = String(s); return str + ' '.repeat(Math.max(0, w - visLen(str))); };
  const sortedFails = [...(failReasons || new Map()).entries()].sort((a, b) => b[1].count - a[1].count);

  const ccMap = new Map();
  for (const n of alive) {
    const k = n.cc || '未知';
    ccMap.set(k, (ccMap.get(k) || 0) + 1);
  }
  const sortedCc = [...ccMap.entries()].sort((a, b) => {
    if (a[0] === '未知') return 1;
    if (b[0] === '未知') return -1;
    return b[1] - a[1] || a[0].localeCompare(b[0]);
  });

  if (sortedCc.length > 0) {
    const maxRows = 15;
    const rows = sortedCc.slice(0, maxRows);
    if (sortedCc.length > maxRows) {
      const rest = sortedCc.slice(maxRows);
      const restSum = rest.reduce((s, [, c]) => s + c, 0);
      rows.push([`其他(${rest.length}国)`, restSum]);
    }
    console.log('  ┌──────────────┬──────┬────────┐');
    console.log('  │ TURN 地区    │ 存活 │ 占比   │');
    console.log('  ├──────────────┼──────┼────────┤');
    for (const [cc, cnt] of rows) {
      const pct = alive.length ? `${((cnt / alive.length) * 100).toFixed(1)}%` : '0.0%';
      console.log(`  │ ${pad(cc, 12)} │ ${pad(cnt, 4)} │ ${pad(pct, 6)} │`);
    }
    console.log('  └──────────────┴──────┴────────┘');
    if (sortedCc.length > maxRows) {
      const restList = sortedCc.slice(maxRows).map(([c, n]) => `${c}:${n}`).join(' ');
      console.log(`  📌 其他(${sortedCc.length - maxRows}国) 明细: ${restList}`);
    }
  }
  if (turnRes.unmappedCountries?.size > 0) {
    const unmappedList = [...turnRes.unmappedCountries.entries()].sort((a, b) => b[1] - a[1]).map(([name, cnt]) => `${name}(${cnt})`).join(', ');
    console.log(`  ℹ️ [未映射国家全称] ${unmappedList}`);
  }

  if (sortedFails.length > 0) {
    console.log('  ┌──────────────────────────────────┬──────┬────────┬─────────────────────────────────────────────┐');
    console.log('  │ TURN 失败原因                    │ 数量 │ 占比   │ 示例节点                                    │');
    console.log('  ├──────────────────────────────────┼──────┼────────┼─────────────────────────────────────────────┤');
    for (const [reason, info] of sortedFails) {
      const pct = failedTotal ? `${((info.count / failedTotal) * 100).toFixed(1)}%` : '0.0%';
      console.log(`  │ ${pad(reason, 32)} │ ${pad(info.count, 4)} │ ${pad(pct, 6)} │ ${pad(info.samples.join(', ').slice(0, 43), 43)} │`);
    }
    console.log('  └──────────────────────────────────┴──────┴────────┴─────────────────────────────────────────────┘');
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      '### TURN TCP 中继探测统计',
      '',
      `> 候选总数: **${probed}** | 存活: **${alive.length}** | 失败: **${failedTotal}**` + (reprobed ? ` | 历史补测: **${reprobed}**` : '')
    ];
    if (sortedCc.length > 0) {
      md.push('', '| TURN 地区 | 存活 | 占比 |', '| --- | ---: | ---: |');
      for (const [cc, cnt] of sortedCc) {
        const pct = alive.length ? `${((cnt / alive.length) * 100).toFixed(1)}%` : '0.0%';
        md.push(`| ${cc} | ${cnt} | ${pct} |`);
      }
    }
    if (sortedFails.length > 0) {
      md.push('', '| TURN 失败原因 | 数量 | 占比 | 示例节点 |', '| --- | ---: | ---: | --- |');
      for (const [reason, info] of sortedFails) {
        const pct = failedTotal ? `${((info.count / failedTotal) * 100).toFixed(1)}%` : '0.0%';
        md.push(`| ${reason} | ${info.count} | ${pct} | ${info.samples.join(', ')} |`);
      }
    }
    md.push('');
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join('\n') + '\n', 'utf8'); } catch {}
  }
}


// ======================== Proxifly 代理池探测 (HTTP / HTTPS / SOCKS5) ========================
function parseProxiflyUrlLine(raw, cc) {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('#')) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  let proto = u.protocol.replace(':', '').toLowerCase();
  if (proto === 'socks4' || proto === 'socks4a') {
    if (PROXY_SOCKS4_FILTER) return null; // 过滤掉 socks4
    proto = 'socks4';
  }
  if (proto !== 'http' && proto !== 'https' && proto !== 'socks5' && proto !== 'socks4') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').trim();
  if (!host || !isPublicIPv4(host)) return null;
  const port = Number(u.port) || (proto === 'https' ? 443 : (proto === 'http' ? 80 : 1080));
  if (!(port >= 1 && port <= 65535)) return null;
  return {
    proto,
    host,
    port,
    user: decodeURIComponent(u.username || ''),
    pass: decodeURIComponent(u.password || ''),
    cc: String(cc || '').toUpperCase()
  };
}

async function fetchProxiflyCandidates(oldPools = {}) {
  const seen = new Set();
  const list = [];
  let rawTotal = 0;
  let socks4Filtered = 0;
  const addItem = item => {
    if (!item?.host) return;
    const key = `${item.proto}://${item.host}:${item.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
  };

  await Promise.all(PROXY_COUNTRIES.map(async cc => {
    const urls = [
      `https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/${cc}/data.txt`,
      `https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/countries/${cc}/data.txt`
    ];
    let body = '';
    for (const url of urls) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (res.ok) { body = await res.text(); break; }
      } catch {}
    }
    if (!body) return;
    for (const line of body.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      rawTotal++;
      if (PROXY_SOCKS4_FILTER && /^socks4a?:\/\//i.test(s)) { socks4Filtered++; continue; }
      const parsed = parseProxiflyUrlLine(s, cc);
      if (parsed) addItem(parsed);
    }
  }));

  let reprobed = 0;
  for (const proto of (PROXY_SOCKS4_FILTER ? ['http', 'https', 'socks5'] : ['http', 'https', 'socks5', 'socks4'])) {
    const arr = Array.isArray(oldPools?.[proto]) ? oldPools[proto] : [];
    for (const prev of arr) {
      if (!prev?.host || !isPublicIPv4(prev.host)) continue;
      const cc = String(prev.cc || '').toUpperCase();
      if (PROXY_COUNTRIES.length && !PROXY_COUNTRIES.includes(cc)) continue;
      const key = `${proto}://${prev.host}:${prev.port}`;
      if (!seen.has(key)) {
        reprobed++;
        addItem({ proto, host: prev.host, port: Number(prev.port), user: prev.user || '', pass: prev.pass || '', cc });
      }
    }
  }
  return { list, rawTotal, socks4Filtered, reprobed };
}

function connectTlsWithTimeout(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const sock = tls.connect({ host, port, rejectUnauthorized: false }, () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(sock);
    });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      reject(new Error('timeout'));
    }, timeoutMs);
    sock.on('error', err => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function probeHttpProxyCandidate(cand, targetIp, timeoutMs) {
  const t0 = Date.now();
  let sock = null;
  try {
    sock = cand.proto === 'https'
      ? await connectTlsWithTimeout(cand.host, cand.port, timeoutMs)
      : await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
    const authHdr = (cand.user || cand.pass)
      ? `Proxy-Authorization: Basic ${Buffer.from(`${cand.user}:${cand.pass}`).toString('base64')}\r\n`
      : '';
    sock.write(`CONNECT ${targetIp}:443 HTTP/1.1\r\nHost: ${targetIp}:443\r\n${authHdr}Proxy-Connection: keep-alive\r\n\r\n`);
    const head = await new Promise((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      const onData = chunk => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\r\n\r\n');
        if (idx !== -1) {
          clearTimeout(t);
          sock.off('data', onData);
          resolve(buf.slice(0, idx));
        } else if (buf.length > 4096) {
          clearTimeout(t);
          sock.off('data', onData);
          reject(new Error('bad_http_head'));
        }
      };
      sock.on('data', onData);
      sock.once('error', err => { clearTimeout(t); reject(err); });
      sock.once('end', () => { clearTimeout(t); reject(new Error('eof')); });
    });
    const statusLine = head.split('\r\n')[0] || '';
    const m = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
    if (!m) { try { sock.destroy(); } catch {} return { ok: false, err: 'non_http' }; }
    if (m[1] !== '200') { try { sock.destroy(); } catch {} return { ok: false, err: `http_${m[1]}` }; }
    try { sock.destroy(); } catch {}
    const node = { host: cand.host, port: cand.port, cc: cand.cc, rtt: Math.max(1, Date.now() - t0) };
    if (cand.user || cand.pass) { node.user = cand.user; node.pass = cand.pass; }
    return { ok: true, node };
  } catch (e) {
    try { sock?.destroy(); } catch {}
    return { ok: false, err: e?.code || e?.message || 'error' };
  }
}

async function probeSocks5Candidate(cand, targetIp, timeoutMs) {
  const t0 = Date.now();
  let sock = null;
  try {
    sock = await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
    let buf = Buffer.alloc(0);
    let waiter = null;
    const readBytes = (n, ms) => new Promise((res, rej) => {
      const check = () => {
        if (buf.length >= n) {
          const out = buf.subarray(0, n);
          buf = buf.subarray(n);
          const w = waiter; waiter = null;
          if (w) clearTimeout(w.t);
          res(out);
          return true;
        }
        return false;
      };
      const t = setTimeout(() => { waiter = null; rej(new Error('timeout')); }, ms);
      waiter = { check, rej, t };
      check();
    });
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (waiter) waiter.check();
    });
    sock.once('error', err => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(err); } });
    sock.once('end', () => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(new Error('eof')); } });

    const hasAuth = Boolean(cand.user || cand.pass);
    sock.write(hasAuth ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
    const greet = await readBytes(2, timeoutMs);
    if (greet[0] !== 5) { try { sock.destroy(); } catch {} return { ok: false, err: 'non_socks5' }; }
    if (greet[1] === 2) {
      if (!hasAuth) { try { sock.destroy(); } catch {} return { ok: false, err: 'auth_required' }; }
      const u = Buffer.from(cand.user);
      const p = Buffer.from(cand.pass);
      sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
      const ares = await readBytes(2, timeoutMs);
      if (ares[1] !== 0) { try { sock.destroy(); } catch {} return { ok: false, err: 'auth_failed' }; }
    } else if (greet[1] !== 0) {
      try { sock.destroy(); } catch {}
      return { ok: false, err: `socks_method_${greet[1]}` };
    }

    const ipParts = targetIp.split('.').map(Number);
    const req = Buffer.from([5, 1, 0, 1, ipParts[0], ipParts[1], ipParts[2], ipParts[3], 1, 187]); // 443 = 0x01BB
    sock.write(req);
    const rep = await readBytes(4, timeoutMs);
    if (rep[0] !== 5 || rep[1] !== 0) {
      try { sock.destroy(); } catch {}
      return { ok: false, err: `socks_rep_${rep[1]}` };
    }
    try { sock.destroy(); } catch {}
    const node = { host: cand.host, port: cand.port, cc: cand.cc, rtt: Math.max(1, Date.now() - t0) };
    if (cand.user || cand.pass) { node.user = cand.user; node.pass = cand.pass; }
    return { ok: true, node };
  } catch (e) {
    try { sock?.destroy(); } catch {}
    return { ok: false, err: e?.code || e?.message || 'error' };
  }
}

function decodeChunkedBody(buf) {
  let pos = 0;
  const parts = [];
  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos);
    if (lineEnd === -1) break;
    const sizeHex = buf.subarray(pos, lineEnd).toString('ascii').split(';')[0].trim();
    const size = parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size < 0) break;
    pos = lineEnd + 2;
    if (size === 0) break;
    if (pos + size > buf.length) {
      parts.push(buf.subarray(pos));
      break;
    }
    parts.push(buf.subarray(pos, pos + size));
    pos += size + 2;
  }
  return Buffer.concat(parts);
}

const s4HostIpCache = new Map();
async function resolveHostIpv4ForS4(targetHost) {
  if (isPublicIPv4(targetHost) || isIPv4(targetHost)) return targetHost;
  const key = String(targetHost || '').trim().toLowerCase();
  const cached = s4HostIpCache.get(key);
  if (cached && Date.now() - cached.at < 300000) return cached.ip;
  try {
    const res = await dns.lookup(key, { family: 4 });
    if (res?.address && isIPv4(res.address)) {
      s4HostIpCache.set(key, { ip: res.address, at: Date.now() });
      return res.address;
    }
  } catch {}
  const doh = await queryDohJson(key, 'A', 3000);
  for (const ans of doh?.Answer || []) {
    if (ans?.type === 1 && isIPv4(ans.data)) {
      s4HostIpCache.set(key, { ip: ans.data, at: Date.now() });
      return ans.data;
    }
  }
  throw new Error('s4_dns_no_ipv4');
}

async function probeSocks4Candidate(cand, targetIp, timeoutMs) {
  const t0 = Date.now();
  let sock = null;
  try {
    const resolvedIp = await resolveHostIpv4ForS4(targetIp);
    sock = await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
    let buf = Buffer.alloc(0);
    let waiter = null;
    const readBytes = (n, ms) => new Promise((res, rej) => {
      const check = () => {
        if (buf.length >= n) {
          const out = buf.subarray(0, n);
          buf = buf.subarray(n);
          const w = waiter; waiter = null;
          if (w) clearTimeout(w.t);
          res(out);
          return true;
        }
        return false;
      };
      const t = setTimeout(() => { waiter = null; rej(new Error('timeout')); }, ms);
      waiter = { check, rej, t };
      check();
    });
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (waiter) waiter.check();
    });
    sock.once('error', err => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(err); } });
    sock.once('end', () => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(new Error('eof')); } });

    const ipParts = resolvedIp.split('.').map(Number);
    const userBuf = Buffer.from(cand.user || '', 'utf8');
    const req = Buffer.concat([
      Buffer.from([4, 1, 1, 187, ipParts[0], ipParts[1], ipParts[2], ipParts[3]]),
      userBuf,
      Buffer.from([0])
    ]);
    sock.write(req);
    const rep = await readBytes(8, timeoutMs);
    if (rep[1] !== 0x5a) {
      try { sock.destroy(); } catch {}
      return { ok: false, err: `socks4_rep_${rep[1]}` };
    }
    try { sock.destroy(); } catch {}
    const node = { host: cand.host, port: cand.port, cc: cand.cc, rtt: Math.max(1, Date.now() - t0) };
    if (cand.user) node.user = cand.user;
    return { ok: true, node };
  } catch (e) {
    try { sock?.destroy(); } catch {}
    return { ok: false, err: e?.code || e?.message || 'error' };
  }
}

async function openTunnelForGeoip(cand, proto, targetHost, targetPort, timeoutMs) {
  if (proto === 'socks4') {
    let sock = null;
    try {
      const targetIp = await resolveHostIpv4ForS4(targetHost);
      sock = await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
      let buf = Buffer.alloc(0);
      let waiter = null;
      const readBytes = (n, ms) => new Promise((res, rej) => {
        const check = () => {
          if (buf.length >= n) {
            const out = buf.subarray(0, n);
            buf = buf.subarray(n);
            const w = waiter; waiter = null;
            if (w) clearTimeout(w.t);
            res(out);
            return true;
          }
          return false;
        };
        const t = setTimeout(() => { waiter = null; rej(new Error('geoip_s4_timeout')); }, ms);
        waiter = { check, rej, t };
        check();
      });
      const onData = chunk => {
        buf = Buffer.concat([buf, chunk]);
        if (waiter) waiter.check();
      };
      const onErr = err => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(err); } };
      const onEnd = () => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(new Error('geoip_s4_eof')); } };
      sock.on('data', onData);
      sock.once('error', onErr);
      sock.once('end', onEnd);

      const ipParts = targetIp.split('.').map(Number);
      const userBuf = Buffer.from(cand.user || '', 'utf8');
      const req = Buffer.concat([
        Buffer.from([4, 1, (targetPort >> 8) & 0xff, targetPort & 0xff, ipParts[0], ipParts[1], ipParts[2], ipParts[3]]),
        userBuf,
        Buffer.from([0])
      ]);
      sock.write(req);
      const rep = await readBytes(8, timeoutMs);
      if (rep[1] !== 0x5a) throw new Error(`geoip_s4_rep_${rep[1]}`);
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('end', onEnd);
      if (buf.length > 0) sock.unshift(buf);
      return sock;
    } catch (err) {
      try { sock?.destroy(); } catch {}
      throw err;
    }
  }
  if (proto === 'socks5') {
    let sock = null;
    try {
      sock = await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
    let buf = Buffer.alloc(0);
    let waiter = null;
    const readBytes = (n, ms) => new Promise((res, rej) => {
      const check = () => {
        if (buf.length >= n) {
          const out = buf.subarray(0, n);
          buf = buf.subarray(n);
          const w = waiter; waiter = null;
          if (w) clearTimeout(w.t);
          res(out);
          return true;
        }
        return false;
      };
      const t = setTimeout(() => { waiter = null; rej(new Error('geoip_socks_timeout')); }, ms);
      waiter = { check, rej, t };
      check();
    });
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (waiter) waiter.check();
    };
    const onErr = err => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(err); } };
    const onEnd = () => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.rej(new Error('geoip_socks_eof')); } };
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('end', onEnd);

    const hasAuth = Boolean(cand.user || cand.pass);
    sock.write(hasAuth ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
    const greet = await readBytes(2, timeoutMs);
    if (greet[0] !== 5) throw new Error('geoip_non_socks5');
    if (greet[1] === 2) {
      if (!hasAuth) throw new Error('geoip_auth_required');
      const u = Buffer.from(cand.user);
      const p = Buffer.from(cand.pass);
      sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
      const ares = await readBytes(2, timeoutMs);
      if (ares[1] !== 0) throw new Error('geoip_auth_failed');
    } else if (greet[1] !== 0) {
      throw new Error(`geoip_socks_method_${greet[1]}`);
    }

    const hostBuf = Buffer.from(targetHost, 'ascii');
    const req = Buffer.concat([
      Buffer.from([5, 1, 0, 3, hostBuf.length]),
      hostBuf,
      Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
    ]);
    sock.write(req);
    const rep = await readBytes(4, timeoutMs);
    if (rep[0] !== 5 || rep[1] !== 0) throw new Error(`geoip_socks_rep_${rep[1]}`);
    const atyp = rep[3];
    if (atyp === 1) await readBytes(6, timeoutMs);
    else if (atyp === 4) await readBytes(18, timeoutMs);
    else if (atyp === 3) {
      const lenBuf = await readBytes(1, timeoutMs);
      await readBytes(lenBuf[0] + 2, timeoutMs);
    }
    sock.off('data', onData);
    sock.off('error', onErr);
    sock.off('end', onEnd);
      if (buf.length > 0) sock.unshift(buf);
      return sock;
    } catch (err) {
      try { sock?.destroy(); } catch {}
      throw err;
    }
  }

  let sock = null;
  try {
    sock = proto === 'https'
      ? await connectTlsWithTimeout(cand.host, cand.port, timeoutMs)
      : await connectTcpWithTimeout(cand.host, cand.port, timeoutMs);
  const authHdr = (cand.user || cand.pass)
    ? `Proxy-Authorization: Basic ${Buffer.from(`${cand.user}:${cand.pass}`).toString('base64')}\r\n`
    : '';
  sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${authHdr}Proxy-Connection: keep-alive\r\n\r\n`);
  await new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => reject(new Error('geoip_connect_timeout')), timeoutMs);
    const cleanup = () => {
      clearTimeout(t);
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('end', onEnd);
    };
    const onErr = err => { cleanup(); reject(err); };
    const onEnd = () => { cleanup(); reject(new Error('geoip_connect_eof')); };
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx !== -1) {
        const head = buf.subarray(0, idx).toString('utf8');
        const rest = buf.subarray(idx + 4);
        cleanup();
        const m = (head.split('\r\n')[0] || '').match(/^HTTP\/1\.[01]\s+(\d{3})/i);
        if (!m || m[1] !== '200') {
          reject(new Error(`geoip_connect_${m ? m[1] : 'bad'}`));
          return;
        }
        if (rest.length > 0) sock.unshift(rest);
        resolve();
      } else if (buf.length > 4096) {
        cleanup();
        reject(new Error('geoip_connect_head_overflow'));
      }
    };
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('end', onEnd);
  });
  return sock;
  } catch (err) {
    try { sock?.destroy(); } catch {}
    throw err;
  }
}

async function fetchTorExitSet() {
  const urls = [
    'https://check.torproject.org/torbulkexitlist',
    'https://www.dan.me.uk/torlist/?exit'
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'SubHub-Sync/3.4' },
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) continue;
      const text = await res.text();
      const set = new Set();
      for (const line of text.split(/\r?\n/)) {
        const ip = line.trim();
        if (ip && !ip.startsWith('#') && isPublicIPv4(ip)) set.add(ip);
      }
      if (set.size > 0) {
        console.log(`  🛡️ [Tor 列表] 已加载 ${set.size} 个 Tor 出口 IP`);
        return set;
      }
    } catch {}
  }
  console.warn('  ⚠️ [Tor 列表] 拉取失败，跳过 Tor 出口过滤');
  return new Set();
}

async function verifyProxyViaCfTrace(cand, proto, timeoutMs, torExitSet = null) {
  let tunnel = null;
  let tlsSock = null;
  try {
    tunnel = await openTunnelForGeoip(cand, proto, 'www.cloudflare.com', 443, timeoutMs);
    tlsSock = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: tunnel, servername: 'www.cloudflare.com', rejectUnauthorized: true });
      const t = setTimeout(() => { try { s.destroy(); } catch {} reject(new Error('cf_tls_timeout')); }, timeoutMs);
      s.once('secureConnect', () => { clearTimeout(t); resolve(s); });
      s.once('error', err => { clearTimeout(t); reject(err); });
    });
    tlsSock.write('GET /cdn-cgi/trace HTTP/1.1\r\nHost: www.cloudflare.com\r\nUser-Agent: curl/8.5.0\r\nConnection: close\r\n\r\n');
    const raw = await new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      const t = setTimeout(() => reject(new Error('cf_http_timeout')), timeoutMs);
      const cleanup = () => {
        clearTimeout(t);
        tlsSock.off('data', onData);
        tlsSock.off('error', onErr);
        tlsSock.off('end', onEnd);
      };
      const onData = c => {
        chunks.push(c);
        total += c.length;
        if (total > 32768) { cleanup(); resolve(Buffer.concat(chunks)); }
      };
      const onErr = err => { cleanup(); reject(err); };
      const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
      tlsSock.on('data', onData);
      tlsSock.once('error', onErr);
      tlsSock.once('end', onEnd);
    });
    try { tlsSock.destroy(); } catch {}
    try { tunnel.destroy(); } catch {}

    const sep = raw.indexOf('\r\n\r\n');
    if (sep === -1) return { ok: false, err: 'cf_bad_http' };
    const headStr = raw.subarray(0, sep).toString('utf8');
    const statusMatch = (headStr.split('\r\n')[0] || '').match(/^HTTP\/1\.[01]\s+(\d{3})/i);
    if (!statusMatch || statusMatch[1] !== '200') {
      return { ok: false, err: `cf_http_${statusMatch ? statusMatch[1] : 'bad'}` };
    }
    let bodyBuf = raw.subarray(sep + 4);
    if (/transfer-encoding:\s*chunked/i.test(headStr)) {
      bodyBuf = decodeChunkedBody(bodyBuf);
    }
    const body = bodyBuf.toString('utf8');
    const cfIp = (body.match(/^ip=([^\r\n]+)$/m)?.[1] || '').trim();
    const cfLoc = normalizeCountryCode((body.match(/^loc=([^\r\n]+)$/m)?.[1] || '').trim());
    if (PROXY_TOR_FILTER && torExitSet?.has(cfIp)) {
      return { ok: false, err: 'tor_exit' };
    }
    if (PROXY_CF_IPV4_VERIFY && !isPublicIPv4(cfIp)) {
      return { ok: false, err: 'cf_not_ipv4' };
    }
    if (PROXY_CF_LOC_MATCH && cand.cc && cfLoc && cfLoc !== cand.cc) {
      return { ok: false, err: `cf_loc_mismatch_${cfLoc}` };
    }
    return { ok: true, cfIp, cfLoc };
  } catch (e) {
    try { tlsSock?.destroy(); } catch {}
    try { tunnel?.destroy(); } catch {}
    return { ok: false, err: e?.code || e?.message || 'cf_error' };
  }
}

function matchesProtoCountryTargets(targets, proto, cc) {
  if (!Array.isArray(targets) || !targets.length) return false;
  const p = String(proto || '').trim().toLowerCase();
  const c = normalizeCountryCode(cc);
  for (const rawRule of targets) {
    const rule = String(rawRule || '').trim();
    if (!rule) continue;
    if (rule === '*' || /^all$/i.test(rule)) return true;
    const colon = rule.indexOf(':');
    if (colon === -1) continue;
    const pRule = rule.slice(0, colon).trim().toLowerCase();
    const cRuleRaw = rule.slice(colon + 1).trim();
    const pMatch = pRule === '*' || pRule === 'all' || pRule === p;
    const cMatch = cRuleRaw === '*' || /^all$/i.test(cRuleRaw) || (c && normalizeCountryCode(cRuleRaw) === c);
    if (pMatch && cMatch) return true;
  }
  return false;
}

function matchesGoogleGeoTarget(proto, cc) {
  return PROXY_GOOGLE_GEO_VERIFY && matchesProtoCountryTargets(PROXY_GOOGLE_GEO_TARGETS, proto, cc);
}

function matchesGeminiTarget(proto, cc) {
  return PROXY_GEMINI_VERIFY && matchesProtoCountryTargets(PROXY_GEMINI_TARGETS, proto, cc);
}

function getMaxRttLimitForTarget(proto, cc) {
  if (!PROXY_RTT_FILTER || !PROXY_RTT_RULES.length) return 0;
  const p = String(proto || '').trim().toLowerCase();
  const c = normalizeCountryCode(cc);
  let bestLimit = 0;
  for (const rawRule of PROXY_RTT_RULES) {
    const rule = String(rawRule || '').trim();
    if (!rule) continue;
    const parts = rule.split(':');
    if (parts.length !== 3) continue;
    const pRule = parts[0].trim().toLowerCase();
    const cRuleRaw = parts[1].trim();
    const maxMs = Number(parts[2].trim());
    if (!Number.isFinite(maxMs) || maxMs <= 0) continue;
    const pMatch = pRule === '*' || pRule === 'all' || pRule === p;
    const cMatch = cRuleRaw === '*' || /^all$/i.test(cRuleRaw) || (c && normalizeCountryCode(cRuleRaw) === c);
    if (pMatch && cMatch) {
      if (bestLimit === 0 || maxMs < bestLimit) bestLimit = maxMs;
    }
  }
  return bestLimit;
}

async function verifyProxyViaGemini(cand, proto, timeoutMs) {
  let tunnel = null;
  let tlsSock = null;
  try {
    tunnel = await openTunnelForGeoip(cand, proto, 'gemini.google.com', 443, timeoutMs);
    tlsSock = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: tunnel, servername: 'gemini.google.com', rejectUnauthorized: true });
      const t = setTimeout(() => { try { s.destroy(); } catch {} reject(new Error('gemini_tls_timeout')); }, timeoutMs);
      s.once('secureConnect', () => { clearTimeout(t); resolve(s); });
      s.once('error', err => { clearTimeout(t); reject(err); });
    });
    tlsSock.write(
      'GET /app HTTP/1.1\r\n' +
      'Host: gemini.google.com\r\n' +
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\n' +
      'Accept-Language: en-US,en;q=0.9\r\n' +
      'Accept-Encoding: identity\r\n' +
      'Connection: close\r\n\r\n'
    );
    const result = await new Promise((resolve, reject) => {
      let textBuf = '';
      let headerParsed = false;
      let statusCode = 0;
      let total = 0;
      const t = setTimeout(() => reject(new Error('gemini_http_timeout')), timeoutMs);
      const cleanup = () => {
        clearTimeout(t);
        tlsSock.off('data', onData);
        tlsSock.off('error', onErr);
        tlsSock.off('end', onEnd);
      };
      const onData = c => {
        total += c.length;
        textBuf += c.toString('utf8');
        if (!headerParsed) {
          const sep = textBuf.indexOf('\r\n\r\n');
          if (sep !== -1) {
            headerParsed = true;
            const headStr = textBuf.slice(0, sep);
            const mStatus = (headStr.split('\r\n')[0] || '').match(/^HTTP\/1\.[01]\s+(\d{3})/i);
            statusCode = mStatus ? Number(mStatus[1]) : 0;
            const loc = (headStr.match(/^location:\s*([^\r\n]+)/im)?.[1] || '').trim();
            if (statusCode === 429 || statusCode === 403 || (statusCode >= 300 && statusCode < 400 && /\/sorry|unsupported|faq/i.test(loc))) {
              cleanup();
              resolve({ blocked: true, statusCode });
              return;
            }
            if (statusCode !== 200) {
              cleanup();
              resolve({ badStatus: statusCode });
              return;
            }
            textBuf = textBuf.slice(sep + 4);
          }
        }
        if (headerParsed) {
          if (/isn't available in your|not available in your country|\/sorry\//i.test(textBuf)) {
            cleanup();
            resolve({ regionBlocked: true });
            return;
          }
          if (textBuf.length >= 16384 || total >= 24576) {
            cleanup();
            resolve({ ok: textBuf.length > 0 });
          }
        }
      };
      const onErr = err => { cleanup(); reject(err); };
      const onEnd = () => { cleanup(); resolve({ ok: headerParsed && statusCode === 200 && textBuf.length > 0 }); };
      tlsSock.on('data', onData);
      tlsSock.once('error', onErr);
      tlsSock.once('end', onEnd);
    });
    try { tlsSock.destroy(); } catch {}
    try { tunnel.destroy(); } catch {}

    if (result.blocked) return { ok: false, err: `gemini_blocked_${result.statusCode}` };
    if (result.regionBlocked) return { ok: false, err: 'gemini_region_blocked' };
    if (result.badStatus) return { ok: false, err: `gemini_http_${result.badStatus}` };
    if (!result.ok) return { ok: false, err: 'gemini_empty' };
    return { ok: true };
  } catch (e) {
    try { tlsSock?.destroy(); } catch {}
    try { tunnel?.destroy(); } catch {}
    return { ok: false, err: e?.code || e?.message || 'gemini_error' };
  }
}

async function verifyProxyViaGoogleGeo(cand, proto, timeoutMs) {
  let tunnel = null;
  let tlsSock = null;
  try {
    tunnel = await openTunnelForGeoip(cand, proto, 'www.youtube.com', 443, timeoutMs);
    tlsSock = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: tunnel, servername: 'www.youtube.com', rejectUnauthorized: true });
      const t = setTimeout(() => { try { s.destroy(); } catch {} reject(new Error('google_tls_timeout')); }, timeoutMs);
      s.once('secureConnect', () => { clearTimeout(t); resolve(s); });
      s.once('error', err => { clearTimeout(t); reject(err); });
    });
    tlsSock.write(
      'GET /premium HTTP/1.1\r\n' +
      'Host: www.youtube.com\r\n' +
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\n' +
      'Accept-Language: en-US,en;q=0.9\r\n' +
      'Accept-Encoding: identity\r\n' +
      'Connection: close\r\n\r\n'
    );
    const result = await new Promise((resolve, reject) => {
      let textBuf = '';
      let headerParsed = false;
      let statusCode = 0;
      let total = 0;
      const t = setTimeout(() => reject(new Error('google_http_timeout')), timeoutMs);
      const cleanup = () => {
        clearTimeout(t);
        tlsSock.off('data', onData);
        tlsSock.off('error', onErr);
        tlsSock.off('end', onEnd);
      };
      const onData = c => {
        total += c.length;
        textBuf += c.toString('utf8');
        if (!headerParsed) {
          const sep = textBuf.indexOf('\r\n\r\n');
          if (sep !== -1) {
            headerParsed = true;
            const headStr = textBuf.slice(0, sep);
            const mStatus = (headStr.split('\r\n')[0] || '').match(/^HTTP\/1\.[01]\s+(\d{3})/i);
            statusCode = mStatus ? Number(mStatus[1]) : 0;
            if (statusCode === 429 || statusCode === 403 || (statusCode >= 300 && statusCode < 400 && /\/sorry/i.test(headStr))) {
              cleanup();
              resolve({ blocked: true, statusCode });
              return;
            }
            if (statusCode !== 200) {
              cleanup();
              resolve({ badStatus: statusCode });
              return;
            }
            textBuf = textBuf.slice(sep + 4);
          }
        }
        if (headerParsed) {
          const mGl = textBuf.match(/"(?:INNERTUBE_CONTEXT_)?GL":"([A-Z]{2})"/);
          if (mGl) {
            cleanup();
            resolve({ gl: normalizeCountryCode(mGl[1]) });
            return;
          }
          if (textBuf.length > 16384) {
            textBuf = textBuf.slice(-4096);
          }
        }
        if (total >= 131072) {
          cleanup();
          resolve({ gl: '' });
        }
      };
      const onErr = err => { cleanup(); reject(err); };
      const onEnd = () => { cleanup(); resolve({ gl: '' }); };
      tlsSock.on('data', onData);
      tlsSock.once('error', onErr);
      tlsSock.once('end', onEnd);
    });
    try { tlsSock.destroy(); } catch {}
    try { tunnel.destroy(); } catch {}

    if (result.blocked) return { ok: false, err: `google_blocked_${result.statusCode}` };
    if (result.badStatus) return { ok: false, err: `google_http_${result.badStatus}` };
    const gl = result.gl || '';
    if (!gl) return { ok: false, err: 'google_gl_missing' };
    if (GOOGLE_RESTRICTED_COUNTRIES.has(gl)) {
      return { ok: false, err: `google_restricted_${gl}` };
    }
    if (PROXY_GOOGLE_LOC_MATCH && cand.cc && gl !== cand.cc) {
      return { ok: false, err: `google_loc_mismatch_${gl}` };
    }
    return { ok: true, gl };
  } catch (e) {
    try { tlsSock?.destroy(); } catch {}
    try { tunnel?.destroy(); } catch {}
    return { ok: false, err: e?.code || e?.message || 'google_error' };
  }
}

async function verifyProxyViaIpSb(cand, proto, timeoutMs, torExitSet = null) {
  const t0 = Date.now();
  let tunnel = null;
  let tlsSock = null;
  try {
    tunnel = await openTunnelForGeoip(cand, proto, 'api.ip.sb', 443, timeoutMs);
    tlsSock = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: tunnel, servername: 'api.ip.sb', rejectUnauthorized: true });
      const t = setTimeout(() => { try { s.destroy(); } catch {} reject(new Error('geoip_tls_timeout')); }, timeoutMs);
      s.once('secureConnect', () => { clearTimeout(t); resolve(s); });
      s.once('error', err => { clearTimeout(t); reject(err); });
    });
    tlsSock.write('GET /geoip HTTP/1.1\r\nHost: api.ip.sb\r\nUser-Agent: curl/8.5.0\r\nAccept: application/json\r\nConnection: close\r\n\r\n');
    const raw = await new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      const t = setTimeout(() => reject(new Error('geoip_http_timeout')), timeoutMs);
      const cleanup = () => {
        clearTimeout(t);
        tlsSock.off('data', onData);
        tlsSock.off('error', onErr);
        tlsSock.off('end', onEnd);
      };
      const onData = c => {
        chunks.push(c);
        total += c.length;
        if (total > 65536) { cleanup(); resolve(Buffer.concat(chunks)); }
      };
      const onErr = err => { cleanup(); reject(err); };
      const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
      tlsSock.on('data', onData);
      tlsSock.once('error', onErr);
      tlsSock.once('end', onEnd);
    });
    try { tlsSock.destroy(); } catch {}
    try { tunnel.destroy(); } catch {}

    const sep = raw.indexOf('\r\n\r\n');
    if (sep === -1) return { ok: false, err: 'geoip_bad_http' };
    const headStr = raw.subarray(0, sep).toString('utf8');
    const statusMatch = (headStr.split('\r\n')[0] || '').match(/^HTTP\/1\.[01]\s+(\d{3})/i);
    if (!statusMatch || statusMatch[1] !== '200') {
      return { ok: false, err: `geoip_http_${statusMatch ? statusMatch[1] : 'bad'}` };
    }
    let bodyBuf = raw.subarray(sep + 4);
    if (/transfer-encoding:\s*chunked/i.test(headStr)) {
      bodyBuf = decodeChunkedBody(bodyBuf);
    }
    const json = JSON.parse(bodyBuf.toString('utf8').trim());
    if (!json || typeof json !== 'object' || (!json.ip && !json.country_code)) {
      return { ok: false, err: 'geoip_invalid_json' };
    }
    const exitIp = String(json.ip || '').trim();
    if (PROXY_TOR_FILTER && exitIp && torExitSet?.has(exitIp)) {
      return { ok: false, err: 'tor_exit' };
    }
    const cc = normalizeCountryCode(json.country_code) || normalizeCountryCode(cand.cc) || cand.cc;
    const verifiedNode = {
      ...cand,
      cc,
      rtt: Math.max(1, Date.now() - t0)
    };
    return { ok: true, node: verifiedNode };
  } catch (e) {
    try { tlsSock?.destroy(); } catch {}
    try { tunnel?.destroy(); } catch {}
    return { ok: false, err: e?.code || e?.message || 'geoip_error' };
  }
}

async function runProxiflyProbe(oldPools = {}) {
  const oldStreakMap = new Map();
  for (const proto of ['http', 'https', 'socks5', 'socks4']) {
    const prevList = Array.isArray(oldPools?.[proto]) ? oldPools[proto] : [];
    for (const n of prevList) {
      if (n && n.host && n.port) {
        const s = Number(n.streak);
        oldStreakMap.set(`${proto}:${n.host}:${n.port}`, Number.isFinite(s) && s >= 1 ? Math.floor(s) : 1);
      }
    }
  }
  const [{ list, rawTotal, socks4Filtered, reprobed }, torExitSet] = await Promise.all([
    fetchProxiflyCandidates(oldPools),
    PROXY_TOR_FILTER ? fetchTorExitSet() : Promise.resolve(new Set())
  ]);
  const aliveByProto = { http: [], https: [], socks5: [], socks4: [] };
  const statsByProto = {
    http: { probed: 0, alive: 0, kept: 0 },
    https: { probed: 0, alive: 0, kept: 0 },
    socks5: { probed: 0, alive: 0, kept: 0 },
    socks4: { probed: 0, alive: 0, kept: 0 }
  };
  const failReasons = new Map();
  if (!list.length) return { aliveByProto, statsByProto, rawTotal, socks4Filtered, reprobed, probed: 0, failReasons };

  const targetIp = '1.1.1.1';
  const classifyProxyErr = err => {
    const m = String(err || '');
    if (/timeout/i.test(m)) return '超时 (timeout)';
    if (/ECONNREFUSED/i.test(m)) return '连接被拒绝 (ECONNREFUSED)';
    if (/auth_required|http_407|auth_failed/i.test(m)) return '需要认证 (407/Auth)';
    if (/http_\d+/i.test(m)) return `HTTP拒绝 (${m})`;
    if (/socks4?_rep_\d+/i.test(m)) return `SOCKS拒绝 (${m})`;
    if (/eof|ECONNRESET|non_http|non_socks5|bad_http/i.test(m)) return '协议异常/连接重置';
    return m.slice(0, 30) || '未知错误';
  };

  let cursor = 0;
  const workerCount = Math.min(PROXY_PROBE_CONCURRENCY, list.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < list.length) {
      const cand = list[cursor++];
      statsByProto[cand.proto].probed++;
      if (PROXY_TOR_FILTER && torExitSet.has(cand.host)) {
        const reason = 'Tor出口剔除';
        let entry = failReasons.get(reason);
        if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
        entry.count++;
        if (entry.samples.length < 3) entry.samples.push(`${cand.proto}://${cand.host}:${cand.port}`);
        continue;
      }
      const probeOnce = () => cand.proto === 'socks5'
        ? probeSocks5Candidate(cand, targetIp, PROXY_PROBE_TIMEOUT_MS)
        : (cand.proto === 'socks4'
          ? probeSocks4Candidate(cand, targetIp, PROXY_PROBE_TIMEOUT_MS)
          : probeHttpProxyCandidate(cand, targetIp, PROXY_PROBE_TIMEOUT_MS));
      const r = await probeOnce();
      if (r.ok && r.node) {
        let finalNode = r.node;
        let recheckErr = null;
        if (PROXY_CONCURRENT_RECHECK && PROXY_RECHECK_COUNT > 0) {
          const rechecks = await Promise.all(
            Array.from({ length: PROXY_RECHECK_COUNT }, () => probeOnce())
          );
          const failed = rechecks.find(x => !x || !x.ok || !x.node);
          if (failed) {
            recheckErr = `并发复测失败 (${classifyProxyErr(failed.err)})`;
          } else {
            const totalRtt = r.node.rtt + rechecks.reduce((acc, x) => acc + (x.node.rtt || 0), 0);
            finalNode = { ...r.node, rtt: Math.round(totalRtt / (1 + rechecks.length)) };
          }
        }
        if (recheckErr) {
          let entry = failReasons.get(recheckErr);
          if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(recheckErr, entry); }
          entry.count++;
          if (entry.samples.length < 3) entry.samples.push(`${cand.proto}://${cand.host}:${cand.port}`);
        } else {
          statsByProto[cand.proto].alive++;
          aliveByProto[cand.proto].push(finalNode);
        }
      } else {
        const reason = classifyProxyErr(r.err);
        let entry = failReasons.get(reason);
        if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
        entry.count++;
        if (entry.samples.length < 3) entry.samples.push(`${cand.proto}://${cand.host}:${cand.port}`);
      }
    }
  }));

  const stage2Stats = {
    geoip: { tested: 0, passed: 0 },
    rtt: { tested: 0, passed: 0 },
    cf: { tested: 0, passed: 0 },
    google: { tested: 0, passed: 0 },
    gemini: { tested: 0, passed: 0 },
  };
  if (PROXY_GEOIP_VERIFY || PROXY_CF_IPV4_VERIFY || PROXY_CF_LOC_MATCH || (PROXY_GOOGLE_GEO_VERIFY && PROXY_GOOGLE_GEO_TARGETS.length > 0) || (PROXY_GEMINI_VERIFY && PROXY_GEMINI_TARGETS.length > 0) || (PROXY_RTT_FILTER && PROXY_RTT_RULES.length > 0)) {
    const stage1Items = [];
    for (const proto of ['http', 'https', 'socks5', 'socks4']) {
      for (const n of aliveByProto[proto]) {
        stage1Items.push({ proto, node: n });
      }
      aliveByProto[proto] = [];
    }
    if (stage1Items.length > 0) {
      let gCursor = 0;
      const gWorkers = Math.min(PROXY_GEOIP_CONCURRENCY, stage1Items.length);
      await Promise.all(Array.from({ length: gWorkers }, async () => {
        while (gCursor < stage1Items.length) {
          const item = stage1Items[gCursor++];
          let nextNode = item.node;
          if (PROXY_GEOIP_VERIFY) {
            stage2Stats.geoip.tested++;
            const vr = await verifyProxyViaIpSb(nextNode, item.proto, PROXY_GEOIP_TIMEOUT_MS, torExitSet);
            if (!vr.ok || !vr.node) {
              const reason = vr.err === 'tor_exit'
                ? 'Tor出口剔除'
                : `GeoIP失败 (${String(vr.err || 'unknown').slice(0, 24)})`;
              let entry = failReasons.get(reason);
              if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
              entry.count++;
              if (entry.samples.length < 3) entry.samples.push(`${item.proto}://${item.node.host}:${item.node.port}`);
              continue;
            }
            stage2Stats.geoip.passed++;
            nextNode = vr.node;
          }
          const rttLimit = getMaxRttLimitForTarget(item.proto, nextNode.cc);
          if (rttLimit > 0) {
            stage2Stats.rtt.tested++;
            if (typeof nextNode.rtt === 'number' && nextNode.rtt > rttLimit) {
              const reason = `延迟超限 (>${rttLimit}ms)`;
              let entry = failReasons.get(reason);
              if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
              entry.count++;
              if (entry.samples.length < 3) entry.samples.push(`${item.proto}://${item.node.host}:${item.node.port}(${nextNode.rtt}ms)`);
              continue;
            }
            stage2Stats.rtt.passed++;
          }
          if (PROXY_CF_IPV4_VERIFY || PROXY_CF_LOC_MATCH) {
            stage2Stats.cf.tested++;
            const cfRes = await verifyProxyViaCfTrace(nextNode, item.proto, PROXY_GEOIP_TIMEOUT_MS, torExitSet);
            if (!cfRes.ok) {
              const reason = cfRes.err === 'tor_exit'
                ? 'Tor出口剔除'
                : (cfRes.err === 'cf_not_ipv4'
                  ? 'CF出口非IPv4'
                  : (String(cfRes.err || '').startsWith('cf_loc_mismatch_')
                    ? 'CF地区不一致'
                    : `CF校验失败 (${String(cfRes.err || 'unknown').slice(0, 24)})`));
              let entry = failReasons.get(reason);
              if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
              entry.count++;
              if (entry.samples.length < 3) entry.samples.push(`${item.proto}://${item.node.host}:${item.node.port}`);
              continue;
            }
            stage2Stats.cf.passed++;
          }
          if (matchesGoogleGeoTarget(item.proto, nextNode.cc)) {
            stage2Stats.google.tested++;
            const gRes = await verifyProxyViaGoogleGeo(nextNode, item.proto, Math.max(PROXY_GEOIP_TIMEOUT_MS, 6000));
            if (!gRes.ok) {
              const errStr = String(gRes.err || 'unknown');
              const reason = errStr.startsWith('google_restricted_')
                ? `Google受限地区 (${errStr.slice('google_restricted_'.length)})`
                : (errStr.startsWith('google_loc_mismatch_')
                  ? `Google地区不一致 (${errStr.slice('google_loc_mismatch_'.length)})`
                  : `Google校验失败 (${errStr.slice(0, 24)})`);
              let entry = failReasons.get(reason);
              if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
              entry.count++;
              if (entry.samples.length < 3) entry.samples.push(`${item.proto}://${item.node.host}:${item.node.port}`);
              continue;
            }
            stage2Stats.google.passed++;
          }
          if (matchesGeminiTarget(item.proto, nextNode.cc)) {
            stage2Stats.gemini.tested++;
            const gemRes = await verifyProxyViaGemini(nextNode, item.proto, Math.max(PROXY_GEOIP_TIMEOUT_MS, 6000));
            if (!gemRes.ok) {
              const errStr = String(gemRes.err || 'unknown');
              const reason = errStr === 'gemini_region_blocked'
                ? 'Gemini地区不可用'
                : (errStr.startsWith('gemini_blocked_')
                  ? `Gemini风控拦截 (${errStr.slice('gemini_blocked_'.length)})`
                  : `Gemini不可达 (${errStr.slice(0, 24)})`);
              let entry = failReasons.get(reason);
              if (!entry) { entry = { count: 0, samples: [] }; failReasons.set(reason, entry); }
              entry.count++;
              if (entry.samples.length < 3) entry.samples.push(`${item.proto}://${item.node.host}:${item.node.port}`);
              continue;
            }
            stage2Stats.gemini.passed++;
          }
          aliveByProto[item.proto].push(nextNode);
        }
      }));
    }
  }

  // 累加跨轮次连续存活次数 (streak)，按 streak 降序 + rtt 升序排列（仅当显式设置 PROXY_MAX_PER_COUNTRY > 0 时裁剪）
  for (const proto of ['http', 'https', 'socks5', 'socks4']) {
    for (const n of aliveByProto[proto]) {
      const prevStreak = oldStreakMap.get(`${proto}:${n.host}:${n.port}`) || 0;
      n.streak = Math.min(999, prevStreak + 1);
    }
    aliveByProto[proto].sort((a, b) => ((b.streak || 1) - (a.streak || 1)) || (a.rtt - b.rtt));
    if (PROXY_MAX_PER_COUNTRY > 0) {
      const byCc = new Map();
      const capped = [];
      for (const n of aliveByProto[proto]) {
        const c = (byCc.get(n.cc) || 0) + 1;
        if (c <= PROXY_MAX_PER_COUNTRY) {
          byCc.set(n.cc, c);
          capped.push(n);
        }
      }
      aliveByProto[proto] = capped;
    }
    const arr = aliveByProto[proto];
    statsByProto[proto].kept = arr.length;
    if (arr.length > 0) {
      let minRtt = Infinity, maxRtt = 0, sum = 0;
      for (const n of arr) {
        const r = n.rtt || 0;
        if (r < minRtt) minRtt = r;
        if (r > maxRtt) maxRtt = r;
        sum += r;
      }
      statsByProto[proto].minRtt = minRtt === Infinity ? 0 : minRtt;
      statsByProto[proto].avgRtt = Math.round(sum / arr.length);
      statsByProto[proto].maxRtt = maxRtt;
    }
  }

  return { aliveByProto, statsByProto, rawTotal, socks4Filtered, reprobed, probed: list.length, failReasons, stage2Stats };
}

function printProxiflyProbeReport(proxyRes) {
  const { aliveByProto, statsByProto, probed, failReasons } = proxyRes;
  const totalAlive = statsByProto.http.alive + statsByProto.https.alive + statsByProto.socks5.alive + statsByProto.socks4.alive;
  const totalKept = statsByProto.http.kept + statsByProto.https.kept + statsByProto.socks5.kept + statsByProto.socks4.kept;
  const failedTotal = Math.max(0, probed - totalAlive);
  const visLen = s => [...String(s)].reduce((n, ch) => n + (/[\u2E80-\u9FFF\uFF00-\uFFEF]/.test(ch) ? 2 : 1), 0);
  const pad = (s, w) => { const str = String(s); return str + ' '.repeat(Math.max(0, w - visLen(str))); };

  const fmtRtt = st => st.kept ? `${st.minRtt}/${st.avgRtt}/${st.maxRtt}` : '-';
  console.log('  ┌──────────┬────────┬────────┬──────────────────┬──────────────────────────────────────┐');
  console.log('  │ 代理类型 │ 候选   │ 存活   │ 延迟 min/avg/max │ 地区分布                             │');
  console.log('  ├──────────┼────────┼────────┼──────────────────┼──────────────────────────────────────┤');
  for (const proto of ['http', 'https', 'socks5', 'socks4']) {
    const st = statsByProto[proto];
    const ccMap = {};
    for (const n of aliveByProto[proto]) ccMap[n.cc] = (ccMap[n.cc] || 0) + 1;
    const ccStr = Object.entries(ccMap).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(' ') || '无';
    console.log(`  │ ${pad(proto.toUpperCase(), 8)} │ ${pad(st.probed, 6)} │ ${pad(st.kept, 6)} │ ${pad(fmtRtt(st), 16)} │ ${pad(ccStr.slice(0, 36), 36)} │`);
  }
  console.log('  └──────────┴────────┴────────┴──────────────────┴──────────────────────────────────────┘');
  const s2 = proxyRes.stage2Stats;
  if (s2) {
    const parts = [];
    if (PROXY_GEOIP_VERIFY) parts.push(`GeoIP ${s2.geoip.passed}/${s2.geoip.tested}`);
    if (PROXY_RTT_FILTER && PROXY_RTT_RULES.length && s2.rtt.tested > 0) parts.push(`RTT[${PROXY_RTT_RULES.join(',')}] ${s2.rtt.passed}/${s2.rtt.tested}`);
    if (PROXY_CF_IPV4_VERIFY || PROXY_CF_LOC_MATCH) parts.push(`CF-IPv4 ${s2.cf.passed}/${s2.cf.tested}`);
    if (PROXY_GOOGLE_GEO_VERIFY && PROXY_GOOGLE_GEO_TARGETS.length) {
      parts.push(`Google地区[${PROXY_GOOGLE_GEO_TARGETS.join(',')}] ${s2.google.passed}/${s2.google.tested}`);
    }
    if (PROXY_GEMINI_VERIFY && PROXY_GEMINI_TARGETS.length) {
      parts.push(`Gemini可用[${PROXY_GEMINI_TARGETS.join(',')}] ${s2.gemini.passed}/${s2.gemini.tested}`);
    }
    if (parts.length) console.log(`  🧪 [二阶段校验] ${parts.join(' | ')}`);
  }

  const sortedFails = [...(failReasons || new Map()).entries()].sort((a, b) => b[1].count - a[1].count);
  if (sortedFails.length > 0) {
    console.log('  ┌──────────────────────────────────┬──────┬────────┬─────────────────────────────────────────────┐');
    console.log('  │ 代理失败原因                     │ 数量 │ 占比   │ 示例节点                                    │');
    console.log('  ├──────────────────────────────────┼──────┼────────┼─────────────────────────────────────────────┤');
    for (const [reason, info] of sortedFails.slice(0, 15)) {
      const pct = failedTotal ? `${((info.count / failedTotal) * 100).toFixed(1)}%` : '0.0%';
      console.log(`  │ ${pad(reason, 32)} │ ${pad(info.count, 4)} │ ${pad(pct, 6)} │ ${pad(info.samples.join(', ').slice(0, 43), 43)} │`);
    }
    console.log('  └──────────────────────────────────┴──────┴────────┴─────────────────────────────────────────────┘');
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      '### Proxifly 代理池探测统计',
      '',
      `> 候选总数: **${probed}** (已过滤 socks4: **${proxyRes.socks4Filtered}**) | 存活全量入池: **${totalKept}**`,
      '',
      '| 代理类型 | 候选 | 存活 | 延迟 min/avg/max (ms) | 地区分布 |',
      '| --- | ---: | ---: | --- | --- |'
    ];
    for (const proto of ['http', 'https', 'socks5', 'socks4']) {
      const st = statsByProto[proto];
      const ccMap = {};
      for (const n of aliveByProto[proto]) ccMap[n.cc] = (ccMap[n.cc] || 0) + 1;
      const ccStr = Object.entries(ccMap).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(' ') || '无';
      md.push(`| ${proto.toUpperCase()} | ${st.probed} | ${st.kept} | ${fmtRtt(st)} | ${ccStr} |`);
    }
    md.push('');
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join('\n') + '\n', 'utf8'); } catch {}
  }
}

function buildOutboundPoolSummary(pools = {}) {
  const summary = { total: 0 };
  for (const [proto, arr] of Object.entries(pools)) {
    const list = Array.isArray(arr) ? arr : [];
    const ccCount = {};
    for (const n of list) {
      const cc = String(n?.cc || '').trim().toUpperCase() || 'UNKNOWN';
      ccCount[cc] = (ccCount[cc] || 0) + 1;
    }
    const sortedCc = Object.fromEntries(Object.entries(ccCount).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
    summary[proto] = { total: list.length, countries: sortedCc };
    summary.total += list.length;
  }
  return summary;
}

function formatOutboundPoolReleaseJson(poolData) {
  const sources = poolData.sources || (poolData.source ? { sstp: poolData.source } : {});
  const total = poolData.summary?.total ?? Object.values(poolData.pools || {}).reduce((n, a) => n + (Array.isArray(a) ? a.length : 0), 0);
  const lines = [
    '{',
    `  "version": ${JSON.stringify(poolData.version)},`,
    `  "updated": ${JSON.stringify(poolData.updated)},`,
    `  "sources": ${JSON.stringify(sources)},`,
    `  "total": ${JSON.stringify(total)},`,
    '  "summary": {'
  ];
  const sumEntries = Object.entries(poolData.summary || {});
  sumEntries.forEach(([k, v], idx) => {
    const comma = idx < sumEntries.length - 1 ? ',' : '';
    lines.push(`    ${JSON.stringify(k)}: ${JSON.stringify(v)}${comma}`);
  });
  lines.push('  },', '  "pools": {');
  const entries = Object.entries(poolData.pools || {});
  entries.forEach(([proto, arr], idx) => {
    const comma = idx < entries.length - 1 ? ',' : '';
    if (!Array.isArray(arr) || arr.length === 0) {
      lines.push(`    ${JSON.stringify(proto)}: []${comma}`);
    } else {
      lines.push(`    ${JSON.stringify(proto)}: [`);
      arr.forEach((item, i) => {
        const itemComma = i < arr.length - 1 ? ',' : '';
        lines.push(`      ${JSON.stringify(item)}${itemComma}`);
      });
      lines.push(`    ]${comma}`);
    }
  });
  lines.push('  }', '}');
  return lines.join('\n');
}

// ======================== 主同步流程 ========================
async function main() {
  assertCfEnv();
  const nowMs = Date.now();
  const nowIso = formatStamp(nowMs, 8);
  const kvBulkWrites = [];
  const releaseHashes = fs.existsSync('subhub_hashes.json') ? JSON.parse(fs.readFileSync('subhub_hashes.json', 'utf8')) : {};
  let releaseChanged = false;

  const writeReleaseAsset = (filename, content) => {
    const fp = path.join(OUT_DIR, filename);
    if (!content || content.length === 0) {
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
      if (releaseHashes[filename]) {
        delete releaseHashes[filename];
        releaseChanged = true;
      }
      return false;
    }
    const h = sha256(content);
    if (FORCE_UPDATE || releaseHashes[filename] !== h) {
      fs.writeFileSync(fp, content, 'utf8');
      releaseHashes[filename] = h;
      releaseChanged = true;
      return true;
    }
    return false;
  };

  console.log('==> 1. 读取全局 ADD.txt 与配置...');
  const srcMeta = (await kvGetJson('src_meta.json', {})) || {};
  let srcMetaDirty = false;

  const [addRaw, cfgJson, oldPoolRaw] = await Promise.all([
    kvGetText('ADD.txt'),
    kvGetJson('config.json', {}),
    kvGetText('best_ips_pool.txt')
  ]);
  const lines = (addRaw || '').split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
  const bestApis = [], localIps = [];
  for (const l of lines) {
    if (/^(sub|https?):\/\//i.test(l)) bestApis.push(l);
    else if (!l.includes('://')) localIps.push(l);
  }

  // 清理 src_meta.json 中已从 ADD.txt 移除的失效链接
  const activeRawUrls = new Set(bestApis.map(a => {
    const hi = a.indexOf('#');
    return (hi > -1 ? a.slice(0, hi) : a).trim();
  }));
  for (const oldUrl of Object.keys(srcMeta)) {
    if (oldUrl.startsWith('__')) continue;
    if (!activeRawUrls.has(oldUrl)) {
      delete srcMeta[oldUrl];
      srcMetaDirty = true;
    }
  }

  const allFreshSet = new Set();
  for (const l of localIps) {
    const a = parseItemToAddr(l);
    if (a) allFreshSet.add(a);
  }

  const appendSource = cfgJson?.优选订阅生成?.追加源别名 !== false;
  const { ipLines, nodeLines, fresh, metaDirty } = bestApis.length
    ? await fetchRemoteApis(bestApis, appendSource, srcMeta, nowIso)
    : { ipLines: [], nodeLines: [], fresh: new Set(), metaDirty: false };
  if (metaDirty) srcMetaDirty = true;
  for (const a of fresh) allFreshSet.add(a);

  const rawDedupedIps = dedupeIpItems(ipLines);
  let filteredNewIpCount = 0;
  const dedupedIps = rawDedupedIps.filter(item => {
    const addr = parseItemToAddr(item);
    if (addr && isBlacklistedAddrOrCidr(addr)) {
      filteredNewIpCount++;
      return false;
    }
    return true;
  });
  const filteredLocalIps = localIps.filter(item => {
    const addr = parseItemToAddr(item);
    if (addr && isBlacklistedAddrOrCidr(addr)) {
      filteredNewIpCount++;
      return false;
    }
    return true;
  });
  if (filteredNewIpCount > 0) {
    console.log(`  🧹 [黑名单过滤] 已剔除新拉取命中黑名单 IP: ${filteredNewIpCount} 条`);
  }

  let finalDedupedIps = dedupedIps;
  let finalLocalIps = filteredLocalIps;
  await loadCfAsnWhitelist();
  if (DOMAIN_FILTER_ENABLE) {
    const candidateDomains = [];
    for (const item of [...dedupedIps, ...filteredLocalIps]) {
      const addr = parseItemToAddr(item);
      if (addr && !isIPv4(addr) && !parseIPv6(addr) && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(addr)) {
        candidateDomains.push(addr.toLowerCase());
      }
    }
    if (candidateDomains.length > 0) {
      const tDom0 = Date.now();
      const { dropSet, stats } = await filterDomainsViaDoh(candidateDomains);
      const sec = ((Date.now() - tDom0) / 1000).toFixed(1);
      if (dropSet.size > 0) {
        finalDedupedIps = dedupedIps.filter(item => {
          const addr = parseItemToAddr(item);
          return !(addr && dropSet.has(addr.toLowerCase()));
        });
        finalLocalIps = filteredLocalIps.filter(item => {
          const addr = parseItemToAddr(item);
          return !(addr && dropSet.has(addr.toLowerCase()));
        });
      }
      console.log(`  🌐 [域名 DoH 过滤] 检测 ${stats.total} 个域名 (${sec}s) -> 剔除 ${dropSet.size} 个 (失效=${stats.dead}, 非CF=${stats.non_cf}, 黑名单=${stats.blacklist}, 特殊段=${stats.special_cf}${stats.timeout_kept ? `, 超时保留=${stats.timeout_kept}` : ''})`);
    }
  }

  const poolText = [...nodeLines, ...finalDedupedIps].join('\n');
  const newPoolHash = sha256(poolText);
  const oldPoolHash = sha256(oldPoolRaw || '');

  if (FORCE_UPDATE || newPoolHash !== oldPoolHash) {
    kvBulkWrites.push({ key: 'best_ips_pool.txt', value: poolText });
    console.log(`==> [KV 更新] best_ips_pool.txt: ${dedupedIps.length} 条优选 IP, ${nodeLines.length} 条外部节点`);
  } else {
    console.log('==> [KV 跳过] best_ips_pool.txt 内容哈希未变');
  }

  const allAggregatedIps = [...finalLocalIps, ...finalDedupedIps];
  const anyUpstreamChanged = fresh.size > 0 || finalLocalIps.length > 0;
  const ext = allAggregatedIps.length > 0 ? extractIPsAndCIDRs(allAggregatedIps) : { ip4: [], ip6: [], domains: [], cidr4Map: {}, cidr48Map: {}, cidr64Map: {} };
  // 无论上游文本是否变动，均按过滤后结果比对哈希并更新当前优选拆分与现算网段
  const poolCidr4Map = filterCidrMapByCfOfficial(ext.cidr4Map, false);
  const poolCidr48Map = filterCidrMapByCfOfficial(ext.cidr48Map, true);
  const poolCidr64Map = filterCidrMapByCfOfficial(ext.cidr64Map, true);

  if (allAggregatedIps.length > 0) {
    writeReleaseAsset('yxip-v4.txt', ext.ip4.join('\n'));
    writeReleaseAsset('yxip-v6.txt', ext.ip6.join('\n'));
    writeReleaseAsset('yxip-domain.txt', ext.domains.join('\n'));
    writeReleaseAsset('cidr4.txt', Object.keys(poolCidr4Map).join('\n'));
    writeReleaseAsset('cidr48.txt', Object.keys(poolCidr48Map).join('\n'));
    writeReleaseAsset('cidr64.txt', Object.keys(poolCidr64Map).join('\n'));
  }

  console.log(`==> 2. 更新 CIDR 热库与永续池 (历史黑名单清洗: ${PURGE_EXISTING_POOLS ? '开启' : '关闭'}, 历史非CF清洗: ${PURGE_NON_CF_EXISTING ? '开启' : '关闭'}, 新入库CF白名单: ${CIDR_POOL_CF_OFFICIAL_ONLY ? '开启' : '关闭'})...`);
  if ((allAggregatedIps.length > 0 && (anyUpstreamChanged || FORCE_UPDATE)) || PURGE_EXISTING_POOLS || PURGE_NON_CF_EXISTING) {

    const [g4, raw6, perm4Raw, perm48Raw] = await Promise.all([
      kvGetJson('hot_cidr4.json', {}),
      kvGetJson('hot_cidr6.json', {}),
      kvGetText(PERM_V4_KEY),
      kvGetText(PERM_V48_KEY)
    ]);

    let baseG4 = g4 || {};
    let hotPurged4 = 0;
    if (PURGE_EXISTING_POOLS || PURGE_NON_CF_EXISTING) {
      const p = purgeHotDict(baseG4, false, PURGE_EXISTING_POOLS, PURGE_NON_CF_EXISTING);
      baseG4 = p.dict;
      hotPurged4 = p.purged;
    }
    const res4 = mergeCidrDict(baseG4, poolCidr4Map, ip => isPublicIPv4(ip) && (!CIDR_POOL_CF_OFFICIAL_ONLY || isCfOfficialV4(ip)), CIDR_POLICY.v4.maxIps, CIDR_POLICY.v4.maxCapacity, nowIso, nowMs, allFreshSet, CIDR_POLICY.roundMs, CIDR_POLICY.v4.strengthK);
    const hot4Changed = res4.changed || hotPurged4 > 0;
    console.log(`  📊 热库统计: /24=${Object.keys(res4.dict).length} (${hot4Changed ? '有更新' : '无变化'}${hotPurged4 ? `, 历史清洗剔除 ${hotPurged4}` : ''})`);
    if (hot4Changed || FORCE_UPDATE) {
      kvBulkWrites.push({ key: 'hot_cidr4.json', value: JSON.stringify(res4.dict) });
    }
    writeReleaseAsset('hot_cidr4.json', JSON.stringify(res4.dict));
    writeReleaseAsset('hot_cidr4.txt', Object.keys(res4.dict).join('\n'));

    let baseG48 = raw6?.v48 || {};
    let baseG64 = raw6?.v64 || {};
    let hotPurged48 = 0, hotPurged64 = 0;
    if (PURGE_EXISTING_POOLS || PURGE_NON_CF_EXISTING) {
      const p48 = purgeHotDict(baseG48, true, PURGE_EXISTING_POOLS, PURGE_NON_CF_EXISTING);
      baseG48 = p48.dict;
      hotPurged48 = p48.purged;
      const p64 = purgeHotDict(baseG64, true, PURGE_EXISTING_POOLS, PURGE_NON_CF_EXISTING);
      baseG64 = p64.dict;
      hotPurged64 = p64.purged;
    }
    const r48 = mergeCidrDict(baseG48, poolCidr48Map, ip => Boolean(parseIPv6(ip)) && (!CIDR_POOL_CF_OFFICIAL_ONLY || isCfOfficialV6(ip)), CIDR_POLICY.v6_48.maxIps, CIDR_POLICY.v6_48.maxCapacity, nowIso, nowMs, allFreshSet, CIDR_POLICY.roundMs, CIDR_POLICY.v6_48.strengthK);
    const r64 = mergeCidrDict(baseG64, poolCidr64Map, ip => Boolean(parseIPv6(ip)) && (!CIDR_POOL_CF_OFFICIAL_ONLY || isCfOfficialV6(ip)), CIDR_POLICY.v6_64.maxIps, CIDR_POLICY.v6_64.maxCapacity, nowIso, nowMs, allFreshSet, CIDR_POLICY.roundMs, CIDR_POLICY.v6_64.strengthK);
    const hot48Changed = r48.changed || hotPurged48 > 0;
    const hot64Changed = r64.changed || hotPurged64 > 0;
    console.log(`  📊 热库统计: /48=${Object.keys(r48.dict).length} (${hot48Changed ? '有更新' : '无变化'}${hotPurged48 ? `, 剔除 ${hotPurged48}` : ''}), /64=${Object.keys(r64.dict).length} (${hot64Changed ? '有更新' : '无变化'}${hotPurged64 ? `, 剔除 ${hotPurged64}` : ''})`);
    if (hot48Changed || hot64Changed || FORCE_UPDATE) {
      kvBulkWrites.push({ key: 'hot_cidr6.json', value: JSON.stringify({ updated_at: nowIso, v48: r48.dict, v64: r64.dict }) });
    }
    writeReleaseAsset('hot_cidr6.json', JSON.stringify({ updated_at: nowIso, v48: r48.dict, v64: r64.dict }));
    writeReleaseAsset('hot_cidr48.txt', Object.keys(r48.dict).join('\n'));
    writeReleaseAsset('hot_cidr64.txt', Object.keys(r64.dict).join('\n'));

    const mergePerm = (existingTxt, incoming, purgeBlacklist = false, purgeNonCfExisting = false, filterIncomingCf = false) => {
      const rawLines = (existingTxt || '').split('\n').map(s => s.trim()).filter(Boolean);
      const set = new Set();
      let removed = 0;
      for (const line of rawLines) {
        if ((purgeBlacklist && isBlacklistedAddrOrCidr(line)) || (purgeNonCfExisting && !isCfOfficialAddrOrCidr(line))) {
          removed++;
          continue;
        }
        set.add(line);
      }
      const beforeAdd = set.size;
      for (const line of incoming) {
        if (set.size >= PERM_MAX_LINES) break;
        if (line && !isBlacklistedAddrOrCidr(line) && (!filterIncomingCf || isCfOfficialAddrOrCidr(line))) set.add(line);
      }
      return { text: [...set].join('\n'), added: set.size - beforeAdd, removed };
    };

    const p4 = mergePerm(perm4Raw, Object.keys(poolCidr4Map), PURGE_EXISTING_POOLS, PURGE_NON_CF_EXISTING, CIDR_POOL_CF_OFFICIAL_ONLY);
    if (p4.added > 0 || p4.removed > 0) kvBulkWrites.push({ key: PERM_V4_KEY, value: p4.text });
    writeReleaseAsset('perm4.txt', p4.text);

    const p48 = mergePerm(perm48Raw, Object.keys(poolCidr48Map), PURGE_EXISTING_POOLS, PURGE_NON_CF_EXISTING, CIDR_POOL_CF_OFFICIAL_ONLY);
    if (p48.added > 0 || p48.removed > 0) kvBulkWrites.push({ key: PERM_V48_KEY, value: p48.text });
    writeReleaseAsset('perm48.txt', p48.text);

    const groups64 = new Map();
    for (const c of Object.keys(poolCidr64Map)) {
      const g = c.split(':')[0].toLowerCase();
      if (!groups64.has(g)) groups64.set(g, []);
      groups64.get(g).push(c);
    }
    const existing64Keys = await kvListKeys(PERM_V64_PREFIX);
    const allPerm64Chunks = [];
    let perm64PurgedTotal = 0;
    for (const k of new Set([...existing64Keys, ...[...groups64.keys()].map(g => `${PERM_V64_PREFIX}${g}.txt`)])) {
      const gName = k.slice(PERM_V64_PREFIX.length, -4);
      const oldTxt = (await kvGetText(k)) || '';
      const inc = groups64.get(gName) || [];
      const merged = mergePerm(oldTxt, inc, PURGE_EXISTING_POOLS, PURGE_NON_CF_EXISTING, CIDR_POOL_CF_OFFICIAL_ONLY);
      perm64PurgedTotal += merged.removed;
      if (merged.added > 0 || merged.removed > 0) kvBulkWrites.push({ key: k, value: merged.text });
      if (merged.text || merged.removed > 0) {
        writeReleaseAsset(k, merged.text);
      }
      if (merged.text) {
        allPerm64Chunks.push(merged.text);
      }
    }
    if (PURGE_EXISTING_POOLS || PURGE_NON_CF_EXISTING) {
      console.log(`  🧹 [永续池清洗] perm4 剔除=${p4.removed}, perm48 剔除=${p48.removed}, perm64 剔除=${perm64PurgedTotal}`);
    }
    writeReleaseAsset('perm64.txt', allPerm64Chunks.join('\n'));
  }

  console.log('==> 3. 检查 SSTP / TURN 源表与节点可用性...');
  const oldPool = await kvGetJson(OUTBOUND_POOL_KV_KEY, {});
  const oldAliveList = Array.isArray(oldPool?.pools?.sstp) ? oldPool.pools.sstp : [];
  const oldTurnList = Array.isArray(oldPool?.pools?.turn) ? oldPool.pools.turn : [];
  let nextSstpList = oldAliveList;
  let nextSstpSource = oldPool?.source || 'vpngate';
  let poolDirty = false;

  if (!SSTP_ENABLE) {
    console.log(`  ⏭️ [SSTP 已禁用] SSTP_ENABLE=false，沿用历史 ${oldAliveList.length} 个节点`);
  } else {
  const [{ csvText, sourceName }, htmlText] = await Promise.all([fetchSstpCsv(), fetchVpngateHtml()]);
  const csvHash = csvText ? sha256(csvText).slice(0, 12) : '';
  const prevCsvHash = srcMeta.__sstp_csv__?.h || '';
  const csvChanged = Boolean(csvHash && csvHash !== prevCsvHash);
  const sstpAgeMs = nowMs - (Number(oldPool?.updated) || 0);
  const sstpMinIntervalMs = (Number(process.env.SSTP_MIN_INTERVAL_HOURS) || 3) * 3600 * 1000;
  nextSstpSource = oldPool?.source || sourceName;

  if (!FORCE_UPDATE && oldAliveList.length > 0 && !csvChanged && sstpAgeMs < sstpMinIntervalMs) {
    const minsAgo = Math.round(sstpAgeMs / 60000);
    console.log(`  ⏭️ [SSTP 跳过探测] servers.csv 未变动且距上次探测仅 ${minsAgo} 分钟，沿用现有 ${oldAliveList.length} 个存活节点`);
  } else {
    console.log(`  🔍 开始并发探测 SSTP (${csvChanged ? 'servers.csv 有变动' : (FORCE_UPDATE ? '强制更新' : '定时复检')})...`);
    if (csvHash && csvChanged) {
      srcMeta.__sstp_csv__ = { h: csvHash, c: nowIso };
      srcMetaDirty = true;
    }
    const sstpRes = await runSstpProbe(csvText, sourceName, oldAliveList, htmlText);
    const byCc = {};
    for (const n of sstpRes.alive) byCc[n.cc] = (byCc[n.cc] || 0) + 1;
    const reprobeTag = sstpRes.reprobed ? `, 含历史补测 ${sstpRes.reprobed}` : '';
    console.log(`  📡 SSTP 探测完成: 存活 ${sstpRes.alive.length}/${sstpRes.probed}${reprobeTag} (${Object.entries(byCc).map(([k, v]) => `${k}:${v}`).join(' ') || '无'})`);
    printSstpProbeReport(sstpRes);
    if (sstpRes.alive.length > 0) {
      const oldSet = new Set(oldAliveList.map(n => `${n.host}:${n.port}`));
      const newSet = new Set(sstpRes.alive.map(n => `${n.host}:${n.port}`));
      const added = [...newSet].filter(x => !oldSet.has(x));
      const removed = [...oldSet].filter(x => !newSet.has(x));
      const normAlive = [...newSet].sort().join('\n');
      const normOld = [...oldSet].sort().join('\n');
      nextSstpList = sstpRes.alive;
      nextSstpSource = sstpRes.sourceName;
      if (FORCE_UPDATE || sha256(normAlive) !== sha256(normOld)) {
        poolDirty = true;
        console.log(`  ✅ [SSTP 池变动] 新增 ${added.length} 个, 下线 ${removed.length} 个`);
        if (added.length) console.log(`     + 新增: ${added.slice(0, 8).join(', ')}${added.length > 8 ? ' ...' : ''}`);
        if (removed.length) console.log(`     - 下线: ${removed.slice(0, 8).join(', ')}${removed.length > 8 ? ' ...' : ''}`);
      }
    } else {
      console.warn('  ⚠️ 本轮 SSTP 探测存活为 0，保留 KV 历史节点池');
    }
  }
  }

  let nextTurnList = oldTurnList;
  if (TURN_ENABLE) {
    console.log('  🔍 开始并发探测 TURN TCP 池 (valid_ipv4s_tcp + valid_hosts_tcp)...');
    const turnRes = await runTurnProbe(oldTurnList);
    const turnByCc = {};
    for (const n of turnRes.alive) {
      const k = n.cc || '未知';
      turnByCc[k] = (turnByCc[k] || 0) + 1;
    }
    const turnTopCc = Object.entries(turnByCc).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}:${v}`).join(' ');
    const turnReprobeTag = turnRes.reprobed ? `, 含历史补测 ${turnRes.reprobed}` : '';
    console.log(`  📡 TURN 探测完成: 存活 ${turnRes.alive.length}/${turnRes.probed}${turnReprobeTag}${turnTopCc ? ` (${turnTopCc})` : ''}`);
    if (turnRes.geoDiagSample) console.log(`  ℹ️ [TURN GeoIP 诊断示例] ${turnRes.geoDiagSample}`);
    printTurnProbeReport(turnRes);
    if (turnRes.alive.length > 0 || oldTurnList.length > 0) {
      const oldTurnSet = new Set(oldTurnList.map(n => `${n.host}:${n.port}`));
      const newTurnSet = new Set(turnRes.alive.map(n => `${n.host}:${n.port}`));
      const normTurnNew = [...newTurnSet].sort().join('\n');
      const normTurnOld = [...oldTurnSet].sort().join('\n');
      if (turnRes.alive.length > 0) {
        nextTurnList = turnRes.alive;
        if (FORCE_UPDATE || sha256(normTurnNew) !== sha256(normTurnOld)) {
          poolDirty = true;
          console.log(`  ✅ [TURN 池变动] 当前存活 ${nextTurnList.length} 个`);
        }
      } else {
        console.warn('  ⚠️ 本轮 TURN 探测存活为 0，保留 KV 历史 TURN 池');
      }
    }
  }

  let nextHttpList = Array.isArray(oldPool?.pools?.http) ? oldPool.pools.http : [];
  let nextHttpsList = Array.isArray(oldPool?.pools?.https) ? oldPool.pools.https : [];
  let nextSocks5List = Array.isArray(oldPool?.pools?.socks5) ? oldPool.pools.socks5 : [];
  let nextSocks4List = Array.isArray(oldPool?.pools?.socks4) ? oldPool.pools.socks4 : [];
  if (PROXY_ENABLE) {
    console.log(`  🔍 开始并发探测 Proxifly 代理 (${PROXY_COUNTRIES.join(',')}, ${PROXY_SOCKS4_FILTER ? '过滤' : '启用'} socks4)...`);
    const proxyRes = await runProxiflyProbe(oldPool?.pools || {});
    const totalAlive = proxyRes.statsByProto.http.alive + proxyRes.statsByProto.https.alive + proxyRes.statsByProto.socks5.alive + proxyRes.statsByProto.socks4.alive;
    const totalKept = proxyRes.statsByProto.http.kept + proxyRes.statsByProto.https.kept + proxyRes.statsByProto.socks5.kept + proxyRes.statsByProto.socks4.kept;
    console.log(`  📡 Proxifly 探测完成: 原始 ${proxyRes.rawTotal} 条 (过滤 socks4=${proxyRes.socks4Filtered}) -> 实测 ${proxyRes.probed} -> 存活全量入池 ${totalKept}`);
    printProxiflyProbeReport(proxyRes);
    const checkProtoUpdate = (proto, nextArr, oldArr) => {
      if (nextArr.length === 0) return oldArr;
      const oldSet = new Set(oldArr.map(n => `${n.host}:${n.port}:${n.streak || 0}`));
      const newSet = new Set(nextArr.map(n => `${n.host}:${n.port}:${n.streak || 0}`));
      if (FORCE_UPDATE || sha256([...newSet].sort().join('\n')) !== sha256([...oldSet].sort().join('\n'))) {
        poolDirty = true;
      }
      return nextArr;
    };
    nextHttpList = checkProtoUpdate('http', proxyRes.aliveByProto.http, nextHttpList);
    nextHttpsList = checkProtoUpdate('https', proxyRes.aliveByProto.https, nextHttpsList);
    nextSocks5List = checkProtoUpdate('socks5', proxyRes.aliveByProto.socks5, nextSocks5List);
    nextSocks4List = PROXY_SOCKS4_FILTER ? [] : checkProtoUpdate('socks4', proxyRes.aliveByProto.socks4, nextSocks4List);
  }

  if (nextSstpList.length > 0 || nextTurnList.length > 0 || nextHttpList.length > 0 || nextHttpsList.length > 0 || nextSocks5List.length > 0 || nextSocks4List.length > 0) {
    const nextPools = {
      ...(oldPool?.pools || {}),
      sstp: nextSstpList,
      turn: nextTurnList,
      http: nextHttpList,
      https: nextHttpsList,
      socks5: nextSocks5List,
      socks4: nextSocks4List
    };
    const poolData = {
      version: 2,
      updated: nowMs,
      sources: {
        sstp: nextSstpSource || 'vpngate',
        turn: 'always-online-stun',
        proxy: 'proxifly'
      },
      summary: buildOutboundPoolSummary(nextPools),
      pools: nextPools
    };
    const statLabel = `SSTP=${nextSstpList.length}, TURN=${nextTurnList.length}, HTTP=${nextHttpList.length}, HTTPS=${nextHttpsList.length}, SOCKS5=${nextSocks5List.length}, SOCKS4=${nextSocks4List.length}`;
    if (poolDirty || FORCE_UPDATE) {
      kvBulkWrites.push({ key: OUTBOUND_POOL_KV_KEY, value: JSON.stringify(poolData) });
      console.log(`  ✅ [KV 更新] outbounds_pool.json (${statLabel})`);
    } else {
      console.log(`  ⏭️ [KV 跳过] outbounds_pool.json 未变 (${statLabel})`);
    }
    writeReleaseAsset('outbounds_pool.json', formatOutboundPoolReleaseJson(poolData));
  }

  if (srcMetaDirty) {
    kvBulkWrites.push({ key: 'src_meta.json', value: JSON.stringify(srcMeta) });
  }
  writeReleaseAsset('src_meta.json', JSON.stringify(srcMeta, null, 2));

  if (kvBulkWrites.length > 0) {
    console.log(`==> 4. 批量写入 CF KV (${kvBulkWrites.length} 个键)...`);
    await kvBulkPut(kvBulkWrites);
  } else {
    console.log('==> 4. CF KV 无变更，跳过写入');
  }

  if (releaseChanged) {
    fs.writeFileSync(path.join(OUT_DIR, 'subhub_hashes.json'), JSON.stringify(releaseHashes, null, 2));
    console.log('==> 5. 检测到 Release 资产变化，准备覆盖上传至 [subhub-data]');
  } else {
    console.log('==> 5. Release 资产哈希均未变化，跳过上传');
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `release_changed=${releaseChanged}\n`);
  }
}

main().then(() => {
  process.exit(0);
}).catch(err => {
  console.error('❌ subhub_sync 执行失败:', err);
  process.exit(1);
});
