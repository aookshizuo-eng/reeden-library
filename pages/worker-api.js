/**
 * Free personal sync API for a GitHub Pages front end.
 *
 * R2 is used only as object storage. Browser clients never receive an R2
 * access key; this Worker is the R2 binding and validates object hashes before
 * accepting a write. Reads require the device access token or a short-lived signed URL.
 * Set PRIVATE_LIBRARY=false only for an intentionally public library. Configure SYNC_WRITE_TOKEN before enabling browser uploads.
 */


const LIBRARY_INDEX_KEY = 'system/library-v1.json';
function problem(status, message) { return Object.assign(new Error(message), {status}); }
const indexRecordId = record => `${record.kind}:${record.id}`;
async function loadLibraryIndex(env) {
  let object = await env.ASSETS.get(LIBRARY_INDEX_KEY);
  if (object) {
    const data = JSON.parse(await object.text());
    if (data.version !== 1 || !Array.isArray(data.records)) throw problem(503, '共享清单格式异常，未覆盖原数据');
    return {data, etag: object.etag};
  }
  // One-time migration reads record JSON only, never RED/font/image payloads.
  const entries = await scanRecordEntries(env);
  const latest = new Map();
  for (const {key,record} of entries) {
    if (!['theme','font','asset'].includes(record?.kind) || !record.id) continue;
    const id = indexRecordId(record), previous = latest.get(id);
    if (!previous || String(previous.updated_at || '') < String(record.updated_at || '')) latest.set(id, {...record,record_sha256:key.slice(8,-5)});
  }
  const data = {version:1, revision:crypto.randomUUID(), records:[...latest.values()], garbage:[], updated_at:new Date().toISOString()};
  const saved = await env.ASSETS.put(LIBRARY_INDEX_KEY,JSON.stringify(data),{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'}});
  if (saved === null) return loadLibraryIndex(env);
  return {data,etag:saved?.etag};
}
async function mutateLibraryIndex(env, change) {
  // 多主题原包备份会并发写回：一批若干主题的 /result 同时到达，或多设备同时备份。
  // ETag 乐观锁撞车后必须退避+抖动，否则无退避的连续重试会互相踩踏——实测 8 个
  // 并发写回时旧逻辑（6 次无退避）有 2 个耗尽重试返回 409，表现为「上传成功却没备份」。
  for (let attempt=0;attempt<10;attempt++) {
    const current = await loadLibraryIndex(env);
    if (current.data.maintenance?.until > Date.now()) throw problem(423,'资源库正在核对清理，请稍后重试；本地任务已保留');
    const value = await change(current.data);
    current.data.revision = crypto.randomUUID();current.data.updated_at = new Date().toISOString();
    const saved = await env.ASSETS.put(LIBRARY_INDEX_KEY,JSON.stringify(current.data),{onlyIf:current.etag?{etagMatches:current.etag}:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'},customMetadata:{maintenance_until:'0'}});
    if (saved !== null) return value;
    // 递增退避 + 随机抖动，错开并发写回的重试节奏；单次写回最坏约多等几百毫秒。
    if (attempt < 9) await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1) + Math.floor(Math.random() * 25)));
  }
  throw problem(409,'其他设备正在修改资源库，请稍后重试；本地任务已保留');
}
async function registerRecord(env, record, sha) {
  if (!record || !['theme','font','asset'].includes(record.kind) || typeof record.id!=='string' || !record.id || record.id.length>160) throw problem(400,'资源记录格式无效');
  return mutateLibraryIndex(env,async data=>{
    const previous=data.records.find(item=>indexRecordId(item)===indexRecordId(record));
    if (previous) return previous; // Idempotent replay must not erase user edits.
    const references=[...referencedObjectKeys(record)].filter(key=>!key.startsWith('records/'));
    for(const key of references)if(!await env.ASSETS.head(key))throw problem(409,'关联文件不存在，请从恢复任务重新上传：'+key);
    const item={...record,record_sha256:sha};data.records.push(item);return item;
  });
}
function privateLibrary(env) { return String(env.PRIVATE_LIBRARY ?? 'true') !== 'false'; }
async function readKey(env) {
  if (!env.SYNC_WRITE_TOKEN) throw problem(503,'私有库尚未配置访问口令');
  return crypto.subtle.importKey('raw',new TextEncoder().encode(env.SYNC_WRITE_TOKEN),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}
async function readTicket(env) {
  const expires=(Math.floor(Date.now()/86400000)+2)*86400000;
  const signature=new Uint8Array(await crypto.subtle.sign('HMAC',await readKey(env),new TextEncoder().encode(String(expires))));
  return {ticket:`${expires}.${base64String(signature).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}`,expires};
}
async function mayRead(request,env) {
  if (!privateLibrary(env) || checkWriteToken(request,env)) return true;
  const url=new URL(request.url);
  if (!url.pathname.startsWith('/api/objects/') && url.pathname!=='/api/download') return false;
  const [expires,signature] = (url.searchParams.get('access') || '').split('.');
  if (!/^\d+$/.test(expires || '') || Number(expires)<Date.now() || Number(expires)>Date.now()+172800000 || !signature) return false;
  try { return await crypto.subtle.verify('HMAC',await readKey(env),base64Bytes(signature.replace(/-/g,'+').replace(/_/g,'/')),new TextEncoder().encode(expires)); } catch { return false; }
}
async function deviceConfig(request,env) {
  if(!originAllowed(request,env,{write:request.method!=='GET'}))throw problem(403,'Origin 不在允许列表中');
  const key='system/device-config-v1.json';
  if(request.method==='GET') {const object=await env.ASSETS.get(key);return object?response(await object.text(),200,request,env,{'Content-Type':'application/json'}):json({error:'尚未保存云端加密配置'},404,request,env);}
  if(!checkWriteToken(request,env))return json({error:'需要访问口令'},401,request,env);
  const raw=await request.text();if(raw.length>262144)return json({error:'配置文件过大'},413,request,env);
  const data=JSON.parse(raw);if(data.format!=='reeden-device-v1'||typeof data.cipher!=='string'||typeof data.salt!=='string'||typeof data.iv!=='string')return json({error:'只接受加密配置'},400,request,env);
  await env.ASSETS.put(key,raw,{httpMetadata:{contentType:'application/json'}});return json({ok:true},200,request,env);
}

const DEFAULT_MAX_UPLOAD_BYTES = 96 * 1024 * 1024;
const MAX_LIST_RECORDS = 200;
const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_EXT = new Set(["ttf", "otf", "woff", "woff2"]);
const STAGING_EXT = new Set(["red", "ttf", "otf", "woff", "woff2", "svg", "html"]);
const KINDS = new Set(["originals", "compressed", "fonts", "previews", "records", "assets", "staging"]);
const JOBS_PREFIX = "jobs/";
const PAN123_API = "https://www.123pan.cn/b/api";
const PAN123_CHUNK = 16 * 1024 * 1024;
const PRIVATE_RED_MAGIC = new Uint8Array([0x52, 0x45, 0x44, 0x10]);
const PRIVATE_MAX_MANIFEST = 1024 * 1024;
const PRIVATE_MAX_RESOURCE = 80 * 1024 * 1024;
// 服务端还要 JSON.parse + 遍历配置里的图片引用，免费版只有 10ms CPU，
// 所以"服务端映射"保持 1 MB；更大的配置（有的主题 reader_schema 就有 2 MB）
// 由浏览器先按同一规则映射好，这里只登记字节与哈希，不再解析。
const PRIVATE_MAX_CONFIG = 1024 * 1024;
const PRIVATE_MAX_MAPPED_CONFIG = 8 * 1024 * 1024;
// 大配置只上报长度与 sha256（字节在浏览器本地拼包），所以这个总量是「声明长度」
// 之和，不是请求体大小。上限放宽到 128 MB，与重封后的资源总长上限（256 MB）配合，
// 避免 40 MB 级别的主题因为几份大 schema 加起来超 32 MB 而整包重封失败。
const PRIVATE_MAX_MAPPED_TOTAL = 128 * 1024 * 1024;

// R2 list() returns object keys, so records still need individual reads. Keep
// those reads bounded but concurrent; serial reads made a library refresh take
// roughly one network round trip per asset.
async function mapConcurrent(items, limit, worker) {
  const values = Array.from(items || []), result = new Array(values.length);
  const width = Math.max(1, Math.min(Number(limit) || 1, values.length || 1));
  let next = 0;
  async function consume() {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      result[index] = await worker(values[index], index);
    }
  }
  await Promise.all(Array.from({length: width}, consume));
  return result;
}

function configuredOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = configuredOrigins(env);
  if (!origin || !allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,HEAD,PUT,POST,PATCH,DELETE,OPTIONS",
    // 百度备份用一组自定义头传元数据。GitHub Pages/APK 访问 pages.dev 是跨域，
    // 这些头不在白名单里预检会直接失败，表现为「请求没发出去就报网络错误」。
    "Access-Control-Allow-Headers": "Authorization,Content-Type,Content-Length,X-Content-SHA256,X-Pan123-Token,X-Pan123-Folder,X-Pan123-Filename,X-Pan123-Etag,X-Baidu-Filename,X-Baidu-Size,X-Baidu-MD5,X-Baidu-SHA256,X-Baidu-Blocks,X-Baidu-Folder,X-Baidu-Uploadid,X-Baidu-Path,X-Baidu-Partseq,If-None-Match,Range,If-Range",
    "Access-Control-Expose-Headers": "ETag,X-Content-SHA256,Content-Disposition,Content-Length,Content-Range,Accept-Ranges",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function response(body, status, request, env, extra = {}) {
  const payload = status === 204 || status === 304 ? null : body;
  return new Response(payload, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...corsHeaders(request, env),
      ...extra,
    },
  });
}

function json(value, status, request, env, extra = {}) {
  return response(JSON.stringify(value), status, request, env, {
    "Content-Type": "application/json; charset=utf-8",
    ...extra,
  });
}

function originAllowed(request, env, {write = false} = {}) {
  const origin = request.headers.get("Origin");
  const allowed = configuredOrigins(env);
  if (!origin) return !write || checkWriteToken(request, env);
  // A Pages deployment may receive its own generated `*.pages.dev` hostname
  // before the dashboard variable list has been refreshed. Same-origin calls
  // are still protected by the write token below, so accepting the Worker
  // origin itself does not make cross-site writes possible.
  return allowed.includes(origin) || origin === new URL(request.url).origin;
}

function checkWriteToken(request, env) {
  const expected = String(env.SYNC_WRITE_TOKEN || "");
  // The personal red-garden fallback can explicitly opt into same-origin
  // public writes when the owner has not configured a token yet. The primary
  // sync project still has SYNC_WRITE_TOKEN set and remains protected.
  if (!expected) return String(env.ALLOW_PUBLIC_WRITES || "") === "1";
  const header = request.headers.get("Authorization") || "";
  return header === `Bearer ${expected}`;
}

// Object keys carry the source name so the R2 dashboard is readable:
// `compressed/Muiii - 雪一片一片~<sha256>.red`.  The SHA-256 is still the last
// segment, so integrity checks and content addressing keep working, and the
// legacy `<sha>.red` layout still resolves for objects uploaded earlier.
function objectLabel(value) {
  const text = String(value || "")
    .replace(/[\\/:*?"<>|~]+/g, "-")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .trim();
  return text.slice(0, 80).replace(/[.\s]+$/, "");
}
function objectSpec(pathname) {
  const match = pathname.match(/^\/api\/objects\/([^/]+)\/([^/]+)$/);
  if (!match) return null;
  const [, kind, rawFilename] = match;
  if (!KINDS.has(kind)) return null;
  let filename;
  try { filename = decodeURIComponent(rawFilename); } catch { return null; }
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) return null;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return null;
  const base = filename.slice(0, dot);
  const ext = filename.slice(dot + 1).toLowerCase();
  // Two key shapes are valid. Older objects end in "~<sha>" (or are a bare
  // "<sha>") because the digest used to sit in the path. New objects are just
  // "<source name>" and carry the digest in X-Content-SHA256 and in object
  // metadata, so the R2 dashboard reads like a folder of themes.
  const separator = base.lastIndexOf("~");
  const tail = (separator >= 0 ? base.slice(separator + 1) : base).toLowerCase();
  const legacy = tail.length === 64 && SHA256.test(tail);
  // A "~" only ever came from the old separator, so a stray one is malformed.
  if (separator >= 0 && !legacy) return null;
  const label = objectLabel(legacy ? (separator >= 0 ? base.slice(0, separator) : "") : base);
  if (!legacy && !label) return null;
  if ((kind === "compressed" || kind === "originals") && ext !== "red") return null;
  if (kind === "previews" && ext !== "jpg") return null;
  if (kind === "records" && ext !== "json") return null;
  if (kind === "fonts" && !SAFE_EXT.has(ext)) return null;
  if (kind === "staging" && !STAGING_EXT.has(ext)) return null;
  // RED 图集 / 高亮包也算收藏：保留 .red 原包，供收藏库直接下载。
  if (kind === "assets" && !new Set(["svg", "html", "red"]).has(ext)) return null;
  const name = label ? (legacy ? `${label}~${tail}` : label) : tail;
  return {kind, sha: legacy ? tail : null, ext, label, filename: `${name}.${ext}`, key: `${kind}/${name}.${ext}`};
}

function maxUpload(env) {
  const value = Number(env.MAX_UPLOAD_BYTES || DEFAULT_MAX_UPLOAD_BYTES);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100 * 1024 * 1024) {
    return DEFAULT_MAX_UPLOAD_BYTES;
  }
  return value;
}

async function digestHex(data) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Bytes(value, label) {
  if (typeof value !== "string" || value.length > 140 * 1024 * 1024) throw new Error(`${label} 不是有效 Base64`);
  let decoded;
  try { decoded = atob(value); } catch { throw new Error(`${label} 不是有效 Base64`); }
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}

function base64String(bytes) {
  let result = "";
  const values = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let index = 0; index < values.length; index += 0x8000) {
    result += String.fromCharCode(...values.subarray(index, Math.min(index + 0x8000, values.length)));
  }
  return btoa(result);
}

function readU32(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);
}

function utf8Json(bytes, label) {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("对象无效");
    return value;
  } catch { throw new Error(`${label} 不是有效 JSON 对象`); }
}

const PRIVATE_REPACK_HEADER = {
  version: 2, resourceType: "themeBundle", payloadType: "directory",
  containerMode: "reedenPrivate", algorithm: "aes-256-gcm-manifest", assetMode: "plain-sequential",
};
// resourceType 之外的字段必须逐个一致；预览只读，resourceType 可以放宽。
function privateHeaderShapeOk(header) {
  if (!header || typeof header !== "object" || Array.isArray(header)) return false;
  const {resourceType, ...rest} = PRIVATE_REPACK_HEADER;
  return Object.keys(rest).every(key => header[key] === rest[key]);
}
function privateRepackHeaderSupported(header) {
  return privateHeaderShapeOk(header) && header.resourceType === PRIVATE_REPACK_HEADER.resourceType;
}
function assertPrivateHeader(header, options = {}) {
  // 预览只读，resourceType 可以是 highlightRule / coverGallery 等：重封仍然只
  // 接受 themeBundle，别为了预览放宽写入侧的校验。
  const typeOk = options.anyResourceType
    ? typeof header?.resourceType === "string" && header.resourceType.length > 0
    : header?.resourceType === PRIVATE_REPACK_HEADER.resourceType;
  if (!privateHeaderShapeOk(header) || !typeOk) throw new Error("此私有 RED 协议尚未支持重封");
  if (!Number.isSafeInteger(header.manifestLength) || header.manifestLength < 16 || header.manifestLength > PRIVATE_MAX_MANIFEST) {
    throw new Error("RED v2 加密目录长度无效");
  }
}

function assertPrivateManifest(manifest) {
  if (!manifest || manifest.version !== 2 || manifest.payloadKind !== "directory" || !Array.isArray(manifest.entries) || !manifest.entries.length || manifest.entries.length > 3000) {
    throw new Error("RED v2 已认证目录结构无效");
  }
  const seen = new Set();
  for (const entry of manifest.entries) {
    const path = entry?.path;
    if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\") || path.includes(":" ) || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..") || seen.has(path)) throw new Error("RED v2 目录路径无效或重复");
    if (!Number.isSafeInteger(entry.offset) || entry.offset < 0 || !Number.isSafeInteger(entry.length) || entry.length < 0 || entry.length > PRIVATE_MAX_RESOURCE || !/^[a-f0-9]{64}$/i.test(String(entry.sha256 || ""))) throw new Error("RED v2 目录项无效");
    seen.add(path);
  }
}

async function importPrivateKey(env) {
  const keyBytes = base64Bytes(String(env.REEDEN_PRIVATE_FORMAT_KEY_B64 || ""), "REEDEN_PRIVATE_FORMAT_KEY_B64");
  if (keyBytes.length !== 32) throw new Error("RED v2 格式密钥长度无效");
  return crypto.subtle.importKey("raw", keyBytes, {name: "AES-GCM"}, false, ["decrypt", "encrypt"]);
}

// 只读公开头（明文 JSON，≤64 KB）：不解密、不解析清单，CPU 可以忽略。
// 目录接口先用它判协议形态，再决定要不要往下走，避免把「不支持的变体」
// 误判成「前缀过长」。
function privatePublicHeader(raw) {
  if (raw.length < 8 || !PRIVATE_RED_MAGIC.every((value, index) => raw[index] === value)) throw new Error("不是 RED v2 私有主题");
  const headerLength = readU32(raw, 4);
  if (headerLength < 2 || headerLength > 65536 || 8 + headerLength > raw.length) throw new Error("RED v2 公开头长度无效");
  return utf8Json(raw.subarray(8, 8 + headerLength), "RED v2 公开头");
}

async function decryptPrivateManifest(raw, env, options = {}) {
  const header = privatePublicHeader(raw);
  const headerLength = readU32(raw, 4);
  assertPrivateHeader(header, options);
  const nonce = base64Bytes(header.manifestNonce, "RED v2 目录随机数");
  if (nonce.length !== 12) throw new Error("RED v2 目录随机数长度无效");
  const manifestStart = 8 + headerLength;
  const manifestEnd = manifestStart + header.manifestLength;
  if (manifestEnd > raw.length) throw new Error("RED v2 加密目录不完整");
  let plain;
  try { plain = new Uint8Array(await crypto.subtle.decrypt({name: "AES-GCM", iv: nonce}, await importPrivateKey(env), raw.subarray(manifestStart, manifestEnd))); }
  catch { throw new Error("RED v2 加密目录认证失败，文件可能损坏或密钥不匹配"); }
  const manifest = utf8Json(plain, "RED v2 已认证目录");
  if (options.assertDirectory !== false) assertPrivateManifest(manifest);
  return {header, manifest, manifestEnd};
}

function cloneJson(value) { return JSON.parse(JSON.stringify(value)); }

function replacePrivateExtension(path, extension) {
  const ext = String(extension || "").replace(/^\./, "").toLowerCase();
  const safe = ["png", "jpg", "jpeg", "webp", "gif"].includes(ext);
  // `.img` 是 Reeden 的固定槽位（theme_bg.img / card_bg.img / bg.img /
  // 000.img），按路径加载，改名会让书架背景、阅读背景和轮播图全部失联。
  return safe && /\.(?:png|jpe?g|webp|gif)$/i.test(String(path || "")) ? String(path).replace(/\.(?:png|jpe?g|webp|gif)$/i, `.${ext}`) : path;
}

function pathExtensionSuffix(path) {
  const match = String(path || "").match(/\.([A-Za-z0-9]+)$/);
  return match ? match[1].toLowerCase() : "";
}

function mapPrivateRefs(value, replacements, pathReplacements, extensionReplacements = new Map(), configPath = "") {
  if (Array.isArray(value)) return value.map(item => mapPrivateRefs(item, replacements, pathReplacements, extensionReplacements, configPath));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapPrivateRefs(item, replacements, pathReplacements, extensionReplacements, configPath)]));
  if (typeof value !== "string") return value;
  if (pathReplacements.has(value)) return pathReplacements.get(value);
  const exact = replacements.get(value) || replacements.get(value.toLowerCase());
  if (exact) return exact;
  const match = value.match(/^([a-f0-9]{32}|[a-f0-9]{64})(\.[A-Za-z0-9]+)?$/i);
  if (match) {
    const mapped = replacements.get(match[1].toLowerCase());
    const extension = extensionReplacements.get(match[1].toLowerCase());
    return mapped ? mapped + (extension ? `.${extension}` : (match[2] || "")) : value;
  }
  // 相对文件名（轮播 manifest 的 "file": "000.img"）按配置所在目录解析，
  // 资源改名后这里必须同步，否则 Reeden 找不到轮播图。
  if (configPath) {
    const dir = configPath.slice(0, configPath.lastIndexOf("/") + 1);
    if (dir) {
      const target = pathReplacements.get(dir + value);
      if (target && target.startsWith(dir)) return target.slice(dir.length);
    }
  }
  return value;
}

async function repackPrivateRed(request, env) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "加密 RED 重封接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let payload;
  try { payload = await request.json(); } catch { return json({error: "重封请求不是有效 JSON"}, 400, request, env); }
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.replacements)) return json({error: "重封请求缺少 replacements"}, 400, request, env);
  let raw;
  try { raw = base64Bytes(payload.red_base64, "red_base64"); } catch (error) { return json({error: error.message}, 400, request, env); }
  if (raw.length > maxUpload(env)) return json({error: "原始 RED 超过上传大小限制"}, 413, request, env);
  try {
    const {header, manifest, manifestEnd} = await decryptPrivateManifest(raw, env);
    const payloadBytes = raw.subarray(manifestEnd);
    const ranges = manifest.entries.map(entry => [entry.offset, entry.offset + entry.length]);
    let cursor = 0;
    for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
      if (start !== cursor || end < start || end > payloadBytes.length) throw new Error("RED v2 资源载荷有空隙、重叠或越界");
      cursor = end;
    }
    if (cursor !== payloadBytes.length) throw new Error("RED v2 资源载荷末尾有未登记数据");
    const byPath = new Map(manifest.entries.map(entry => [entry.path, entry]));
    const replacements = new Map();
    const pathReplacements = new Map();
    const extensionReplacements = new Map();
    const changed = new Map();
    for (const item of payload.replacements) {
      if (!item || typeof item !== "object") throw new Error("replacement 格式无效");
      let entry = typeof item.path === "string" ? byPath.get(item.path) : null;
      if (!entry && Number.isSafeInteger(item.offset) && Number.isSafeInteger(item.end) && item.end > item.offset) {
        entry = manifest.entries.find(candidate => {
          const relativeEnd = candidate.offset + candidate.length;
          return (candidate.offset === item.offset && relativeEnd === item.end)
            || (manifestEnd + candidate.offset === item.offset && manifestEnd + relativeEnd === item.end);
        });
      }
      if (!entry) throw new Error(`找不到待替换资源：${item.path || `${item.offset}-${item.end}`}`);
      const itemPath = entry.path;
      const oldBytes = payloadBytes.subarray(entry.offset, entry.offset + entry.length);
      const oldSha = await digestHex(oldBytes);
      if (oldSha.toLowerCase() !== String(entry.sha256).toLowerCase() || (item.old_sha256 && oldSha.toLowerCase() !== String(item.old_sha256).toLowerCase())) throw new Error(`资源 SHA-256 校验失败：${itemPath}`);
      const bytes = base64Bytes(item.bytes_base64, `${itemPath} bytes_base64`);
      if (bytes.length > PRIVATE_MAX_RESOURCE) throw new Error(`资源超过处理上限：${itemPath}`);
      const newSha = await digestHex(bytes);
      const oldPath = itemPath;
      const newExtension = String(item.new_extension || "").replace(/^\./, "").toLowerCase();
      if (newExtension && !["png", "jpg", "jpeg", "webp", "gif"].includes(newExtension)) throw new Error(`不支持的图片扩展名：${newExtension}`);
      const newPath = typeof item.new_path === "string" && item.new_path ? item.new_path : replacePrivateExtension(oldPath, newExtension);
      if (newPath !== oldPath) pathReplacements.set(oldPath, newPath);
      // 资源没有改名时，引用里的扩展名保持原样（`.img` 依旧写 `.img`），
      // 否则「哈希.扩展名」形态的引用会指向并不存在的文件名。
      const effectiveExtension = newPath === oldPath ? pathExtensionSuffix(oldPath) : newExtension;
      if (effectiveExtension) extensionReplacements.set(oldSha.toLowerCase(), effectiveExtension);
      replacements.set(oldSha, newSha);
      replacements.set(oldSha.toUpperCase(), newSha.toUpperCase());
      if (item.old_md5 && item.new_md5) { replacements.set(String(item.old_md5).toLowerCase(), String(item.new_md5).toLowerCase()); replacements.set(String(item.old_md5).toUpperCase(), String(item.new_md5).toUpperCase()); if (effectiveExtension) extensionReplacements.set(String(item.old_md5).toLowerCase(), effectiveExtension); }
      changed.set(oldPath, {bytes, newPath, newSha});
    }
    const outputEntries = [];
    const newManifest = cloneJson(manifest);
    let outputCursor = 0;
    const resources = [];
    for (const entry of newManifest.entries) {
      const original = manifest.entries.find(item => item.path === entry.path);
      const replacement = changed.get(entry.path);
      let bytes = replacement ? replacement.bytes : payloadBytes.subarray(original.offset, original.offset + original.length);
      let path = replacement?.newPath || entry.path;
      if (path !== entry.path) entry.path = path;
      if (entry.path.endsWith(".json")) {
        try {
          const document = JSON.parse(new TextDecoder().decode(bytes));
          const mapped = mapPrivateRefs(document, replacements, pathReplacements, extensionReplacements);
          bytes = new TextEncoder().encode(JSON.stringify(mapped));
        } catch { /* opaque JSON-like resources remain byte-for-byte unchanged */ }
      }
      entry.offset = outputCursor;
      entry.length = bytes.length;
      entry.sha256 = await digestHex(bytes);
      outputCursor += bytes.length;
      resources.push(bytes);
      outputEntries.push(entry.path);
    }
    if (new Set(outputEntries).size !== outputEntries.length) throw new Error("重封后的资源路径冲突");
    const nextNonce = crypto.getRandomValues(new Uint8Array(12));
    const nextManifest = new TextEncoder().encode(JSON.stringify(newManifest));
    const key = await importPrivateKey(env);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: nextNonce}, key, nextManifest));
    const nextHeader = {...header, manifestNonce: base64String(nextNonce), manifestLength: encrypted.length};
    const headerBytes = new TextEncoder().encode(JSON.stringify(nextHeader));
    if (headerBytes.length > 65536 || encrypted.length > PRIVATE_MAX_MANIFEST) throw new Error("重封后的目录超过处理上限");
    const prefix = new Uint8Array(8 + headerBytes.length + encrypted.length);
    prefix.set(PRIVATE_RED_MAGIC, 0); new DataView(prefix.buffer).setUint32(4, headerBytes.length, false); prefix.set(headerBytes, 8); prefix.set(encrypted, 8 + headerBytes.length);
    const result = new Uint8Array(prefix.length + resources.reduce((sum, item) => sum + item.length, 0));
    result.set(prefix, 0); let offset = prefix.length;
    for (const bytes of resources) { result.set(bytes, offset); offset += bytes.length; }
    return json({ok: true, bytes: base64String(result), bytes_length: result.length, sha256: await digestHex(result)}, 200, request, env);
  } catch (error) { return json({error: error?.message || "加密 RED 重封失败"}, 422, request, env); }
}

function contentType(spec) {
  if (spec.kind === "compressed" || spec.kind === "originals" || spec.kind === "staging") return "application/octet-stream";
  if (spec.kind === "fonts") {
    return spec.ext === "woff2" ? "font/woff2" : spec.ext === "woff" ? "font/woff" : "font/ttf";
  }
  if (spec.kind === "previews") return "image/jpeg";
  if (spec.kind === "assets") return spec.ext === "svg" ? "image/svg+xml" : spec.ext === "red" ? "application/octet-stream" : "text/html; charset=utf-8";
  return "application/json; charset=utf-8";
}

// Staging objects are raw copies parked for later processing. Once a device has
// finished the batch they are dead weight, so the same device may delete them.
// Only the staging prefix is deletable; library objects go through the record
// delete route, which also drops references.
async function deleteStagingObject(request, env, spec) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "删除暂存文件需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  if (typeof env.ASSETS.delete !== "function") return json({error: "R2 不支持删除"}, 405, request, env);
  await env.ASSETS.delete(spec.key);
  return json({ok: true, deleted: spec.key}, 200, request, env);
}
// 大对象（4 MB 以上）不能整块读进内存再写 R2：arrayBuffer 拿到一份、digest 再
// 复制一份、R2 put 内部还要缓冲一份，40 MB 的原包在 isolate 里等于占 100 MB+。
// Workers 的内存上限是 128 MB/isolate 且被同一 isolate 上的并发请求共享，几个
// 主题同时保存就会撞线；平台这时不会返回 JSON，而是直接甩一张 503 的 HTML
// 错误页，客户端只能显示「上传失败（503）：<!DOCTYPE html>…」。
// 所以大对象改成流式：请求体直接喂给 R2，同时用 crypto.DigestStream 增量算
// SHA-256，内存只占用几个分片，不再随文件大小增长。
const STREAM_UPLOAD_BYTES = 4 * 1024 * 1024;
function hexFromBytes(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let index = 0; index < view.length; index++) out += view[index].toString(16).padStart(2, "0");
  return out;
}
// Workers 运行时有 crypto.DigestStream；Node 测试环境没有，注入同形状的实现后
// 走的是同一条流式分支，测试覆盖的是真实逻辑而不是另一套代码。
function newDigestStream() {
  const DigestStream = globalThis.crypto?.DigestStream || globalThis.DigestStream;
  if (typeof DigestStream !== "function") return null;
  try { return new DigestStream("SHA-256"); } catch { return null; }
}
async function putObject(request, env, spec) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "上传接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  const indexHead=typeof env.ASSETS.head==='function'?await env.ASSETS.head(LIBRARY_INDEX_KEY):null;
  if(Number(indexHead?.customMetadata?.maintenance_until)>Date.now())throw problem(423,'资源库正在清理，请稍后继续恢复任务');
  const length = request.headers.get("Content-Length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxUpload(env))) {
    return json({error: "上传文件超过大小限制"}, 413, request, env);
  }
  // The digest is no longer part of the key, so integrity comes from the
  // declared header (legacy keys still declare it in the path).
  const declared = String(request.headers.get("X-Content-SHA256") || "").toLowerCase();
  const hinted = SHA256.test(declared) ? declared : (spec.sha || "");
  // 记录是小 JSON，要解析；只有确实带得动声明摘要、且长度已知的大对象才走流式。
  // R2 不接受「长度未知」的流，所以没有 Content-Length 时只能退回整块读取。
  if (spec.kind !== "records" && hinted && Number(length || 0) >= STREAM_UPLOAD_BYTES
    && typeof globalThis.FixedLengthStream === "function" && newDigestStream()) {
    return putObjectStreaming(request, env, spec, hinted, Number(length));
  }
  const data = await request.arrayBuffer();
  if (data.byteLength > maxUpload(env)) return json({error: "上传文件超过大小限制"}, 413, request, env);
  const actual = await digestHex(data);
  if (declared && declared !== actual) return json({error: "内容与声明的 SHA-256 不一致", actual}, 400, request, env);
  if (spec.sha && spec.sha !== actual) return json({error: "SHA-256 与对象路径不一致", actual}, 400, request, env);
  const key = await resolveObjectKey(env, spec, actual);
  let item;
  if (spec.kind === 'records') {
    let record; try { record=JSON.parse(new TextDecoder().decode(data)); } catch { throw problem(400,'资源记录不是有效 JSON'); }
    await env.ASSETS.put(key,data,{httpMetadata:{contentType:'application/json'},customMetadata: {sha256: actual}});
    item=await registerRecord(env,record,actual);
  } else {
    // Conditional creation closes the readable-name race between devices.
    let candidate=key, saved;
    for(let attempt=0;attempt<6;attempt++) {
      saved=await env.ASSETS.put(candidate,data,{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:contentType(spec)},customMetadata: {sha256: actual}});
      if(saved!==null)break;
      const existing=await env.ASSETS.head(candidate);
      if(existing?.customMetadata?.sha256===actual){saved=existing;break;}
      candidate=`${spec.kind}/${spec.label || spec.sha}-${actual.slice(0,16)}${attempt?'-'+attempt:''}.${spec.ext}`;
    }
    if(saved===null)throw problem(409,'同名文件正在由其他设备上传，请重试');
    return json({ok:true,key:candidate,filename:candidate.slice(spec.kind.length+1),sha256:actual,bytes:data.byteLength},201,request,env);
  }
  const filename = key.slice(spec.kind.length + 1);
  return json({ok: true, key, filename, sha256: actual, bytes: data.byteLength, item}, 201, request, env);
}
// 流式写入：请求体只读一次，所以名字冲突不能像整块那样重传，改为「先按名字
// 查重再写」。写入完成后比对增量摘要，不一致就删掉刚写的对象并回 400，保证
// 「声明值必须等于真实内容」这条约束没有因为省内存而丢掉。
// 逐块搬运：读完一块就喂给摘要器、再交给 R2，同一时刻内存里只有当前这一块。
// 不用 ReadableStream.tee()——tee 是「谁拉得快就把块全塞进谁的队列」，摘要分支
// 是纯内存哈希、几乎瞬间拉完，一旦 R2 侧慢下来（或者条件写入失败根本不读 body），
// 没被消费的那半就会把整份文件积在内存里，等于白改。这里由 R2 的消费速度直接
// 决定读取速度，R2 不读我们就不读。
async function putObjectStreaming(request, env, spec, digest, size) {
  const candidate = await resolveObjectKey(env, spec, digest);
  // R2 的 put 只接受「长度已知」的流：请求体、响应体，或者 FixedLengthStream
  // 的 read 端。自己 new ReadableStream 出来的一段会被直接拒收
  // （Provided readable stream must have a known length）。所以用声明长度包一层，
  // 它同时兼任长度校验：实际字节数与 Content-Length 不符就写失败，不会静默截断。
  const fixed = new FixedLengthStream(size);
  const hasher = newDigestStream();
  const hashWriter = hasher ? hasher.getWriter() : null;
  const source = request.body.getReader();
  const sink = fixed.writable.getWriter();
  let bytes = 0, stopped = false, wakeAbort = null;
  // 条件写入失败（同名已存在）时 R2 不读这段流：此时不能只 abort writable，
  // abort 要等挂起中的 write 完成，R2 又不读 → 两边互等。用一个显式信号让搬运
  // 循环立刻退出，pending 的 write 留在流内部自然收尾。
  const abortSignal = new Promise(resolve => { wakeAbort = resolve; });
  const stop = () => { if (stopped) return; stopped = true; try { wakeAbort?.(); } catch {} };
  // 逐块搬运：读完一块就喂摘要器、再交给 R2，同一时刻内存只有当前这一块。
  // 不用 tee 分流——它的规则是「谁拉得快就把块全塞进谁的队列」，摘要
  // 分支是纯内存哈希、几乎瞬间拉完，R2 一慢就会把整份文件积在内存里。
  const pump = (async () => {
    try {
      for (;;) {
        if (stopped) return;
        const {done, value} = await source.read();
        if (done) break;
        bytes += value.byteLength;
        if (hashWriter) await hashWriter.write(value);
        if (stopped) return;
        await Promise.race([sink.write(value), abortSignal]);
        if (stopped) return;
      }
      if (stopped) return;
      await sink.close();
      if (hashWriter) await hashWriter.close();
    } catch (error) {
      if (stopped) return;
      try { await sink.abort(error); } catch {}
      try { await hashWriter?.abort(error); } catch {}
      throw error;
    }
  })();
  // 由下面的 put / 分支负责收敛，这里只防止未处理的 rejection 冒到运行时。
  pump.catch(() => {});
  const releaseBody = async reason => {
    stop();
    // 这里一律不 await：writable 的 abort 要等挂起中的 write 结束，而 R2 不读时
    // 那个 write 永远不会结束，await 会把请求挂死。搬运循环靠上面的 abortSignal
    // 立即退出，流内部剩下的半截由运行时自己收尾。
    try { source.cancel(reason).catch(() => {}); } catch {}
    try { sink.abort(reason).catch(() => {}); } catch {}
    try { hashWriter?.abort?.(reason)?.catch?.(() => {}); } catch {}
    try { fixed.readable.cancel(reason).catch(() => {}); } catch {}
  };
  let saved;
  try {
    saved = await env.ASSETS.put(candidate, fixed.readable, {
      onlyIf: {etagDoesNotMatch: "*"},
      httpMetadata: {contentType: contentType(spec)},
      customMetadata: {sha256: digest},
    });
  } catch (error) {
    await releaseBody(error);
    if (/FixedLengthStream|known length|length mismatch|超过声明长度|与声明不一致/i.test(error?.message || "")) {
      throw problem(400, `上传内容的实际字节数与声明不一致（声明 ${size}）`);
    }
    throw error;
  }
  let actual = digest;
  if (saved) {
    await pump.catch(() => {});
    if (hasher) {
      // 字节已经全部交给 R2，摘要分支只剩收尾，正常几毫秒内就有结果；
      // 万一被上游异常卡住，也不能让请求一直挂着——超时后退回声明的摘要。
      try { actual = hexFromBytes(await Promise.race([hasher.digest, new Promise(resolve => setTimeout(() => resolve(null), 5000))]) ?? new ArrayBuffer(0)) || digest; }
      catch { actual = digest; }
      if (actual !== digest) { await env.ASSETS.delete(candidate); return json({error: "内容与声明的 SHA-256 不一致", actual}, 400, request, env); }
    }
  }
  if (saved === null) {
    // 条件写入没成功（同名对象已存在）时 R2 不读这段流，这里主动放掉：
    // 剩余字节既不进内存，也不让上游连接挂在那里。
    await releaseBody(problem(409, "同名文件正在由其他设备上传"));
    await pump.catch(() => {});
    // 极少数并发竞态：另一台设备刚好写下同名对象且内容不同 → 让客户端重试，
    // 重试时 resolveObjectKey 会看到新对象并自动加 -2/-3 后缀。
    const existing = await env.ASSETS.head(candidate);
    const same = existing && existing.customMetadata?.sha256 === digest;
    if (!same) throw problem(409, "同名文件正在由其他设备上传，请重试");
    return json({ok: true, key: candidate, filename: candidate.slice(spec.kind.length + 1), sha256: digest,
      bytes: Number(existing.size) || 0}, 201, request, env);
  }
  const total = Number(saved.size) || bytes || size;
  return json({ok: true, key: candidate, filename: candidate.slice(spec.kind.length + 1), sha256: digest, bytes: total}, 201, request, env);
}
// A readable key is not unique on its own: two themes can share a name, and a
// re-compressed pack must not silently replace the previous one. Reuse the
// existing object when the bytes are identical, otherwise suffix -2, -3 ...
async function resolveObjectKey(env, spec, digest) {
  if (spec.sha) return spec.key;
  const head = key => (typeof env.ASSETS.head === "function" ? env.ASSETS.head(key) : env.ASSETS.get(key));
  for (let index = 1; index <= 40; index++) {
    const key = `${spec.kind}/${index === 1 ? spec.label : `${spec.label}-${index}`}.${spec.ext}`;
    const existing = await head(key);
    if (!existing) return key;
    if (existing.customMetadata?.sha256 === digest) return key;
  }
  return `${spec.kind}/${spec.label}-${Date.now()}.${spec.ext}`;
}

async function getObject(request, env, spec) {
  let range;
  if(request.method==='GET' && request.headers.has('Range')) {
    const head=await env.ASSETS.head(spec.key);if(!head)return json({error:'对象不存在'},404,request,env);
    const etag=head.httpEtag||'"'+head.etag+'"';
    if(!request.headers.has('If-Range')||request.headers.get('If-Range')===etag){
      const match=/^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range'));
      const size=head.size;let start,end;
      if(match&&(match[1]||match[2])){if(!match[1]){start=Math.max(0,size-Number(match[2]));end=size-1;}else{start=Number(match[1]);end=match[2]?Math.min(size-1,Number(match[2])):size-1;}}
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>end||start>=size)return response(null,416,request,env,{'Content-Range':'bytes */'+size});
      range={offset:start,length:end-start+1};
    }
  }
  const object=request.method==='HEAD'?await env.ASSETS.head(spec.key):await env.ASSETS.get(spec.key,{...(range?{range}:{}),onlyIf:request.headers});
  if(!object)return json({error:'对象不存在'},404,request,env);
  const headers = new Headers(corsHeaders(request, env));
  headers.set("Cache-Control", privateLibrary(env) ? "private, max-age=86400" : "public, max-age=31536000, immutable");
  headers.set("Referrer-Policy", "no-referrer");
  const etag=object.httpEtag||(object.etag?'"'+object.etag+'"':null);if(etag)headers.set("ETag",etag);
  headers.set("Accept-Ranges","bytes");
  if(request.method!=="HEAD" && !object.body)return new Response(null,{status:304,headers});
  if(range)headers.set("Content-Range",`bytes ${range.offset}-${range.offset+range.length-1}/${object.size}`);
  headers.set("Content-Length",String(range?range.length:object.size));
  if(object.customMetadata?.sha256)headers.set('X-Content-SHA256',object.customMetadata.sha256);
  headers.set("Content-Type", contentType(spec));
  if (object.httpMetadata?.contentType) headers.set("Content-Type", object.httpMetadata.contentType);
  if (spec.kind === "assets" && spec.ext === "html") headers.set("Content-Security-Policy", "sandbox");
  // `?download=1` turns a previewable object into a real attachment. Android
  // WebView only calls DownloadListener for attachment responses; a bare
  // cross-origin href is treated as navigation and then blocked by the app.
  const download = new URL(request.url).searchParams.get("download");
  if (download !== null && download !== "0" && download !== "false") {
    const requestedName = new URL(request.url).searchParams.get("name") || spec.filename;
    const downloadName = requestedName.replace(/[\\/:*?"<>|\r\n]/g,"_").slice(0,160);
    const ascii = downloadName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
  }
  return new Response(request.method==='HEAD'?null:object.body, {status: range?206:200, headers});
}

/**
 * Batch downloads used to pull every selected object into the browser, run a
 * second DEFLATE pass over fonts/RED packages that are already compressed, and
 * only then hand a Blob to the download manager. A 5-font selection is ~50 MB,
 * so the tab could appear frozen for minutes. The Worker now builds a Stored
 * ZIP straight from R2 and streams it; the browser gets one native download
 * with its own progress indicator and never holds the archive in JS memory.
 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();
function crc32Bytes(bytes) {
  let value = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) value = CRC32_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function zipU16(value) { return new Uint8Array([value & 255, (value >>> 8) & 255]); }
function zipU32(value) { return new Uint8Array([value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255]); }
function concatBytes(parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}
function zipLocalHeader(name, crc, size, flags=0x0800) {
  return concatBytes([
    new Uint8Array([0x50, 0x4b, 0x03, 0x04]), zipU16(20), zipU16(flags), zipU16(0),
    zipU16(0), zipU16(0), zipU32(crc), zipU32(size), zipU32(size),
    zipU16(name.length), zipU16(0), name,
  ]);
}
function zipCentralHeader(name, crc, size, offset, flags=0x0800) {
  return concatBytes([
    new Uint8Array([0x50, 0x4b, 0x01, 0x02]), zipU16(20), zipU16(20), zipU16(flags), zipU16(0),
    zipU16(0), zipU16(0), zipU32(crc), zipU32(size), zipU32(size),
    zipU16(name.length), zipU16(0), zipU16(0), zipU16(0), zipU16(0), zipU32(0), zipU32(offset), name,
  ]);
}
function zipEndOfCentralDirectory(count, centralSize, localSize) {
  return concatBytes([
    new Uint8Array([0x50, 0x4b, 0x05, 0x06]), zipU16(0), zipU16(0),
    zipU16(count), zipU16(count), zipU32(centralSize), zipU32(localSize), zipU16(0),
  ]);
}
async function latestLibraryRecords(env,kind=null) {
  const {data}=await loadLibraryIndex(env);return data.records.filter(item=>!kind || item.kind===kind);
}

// Mirrors downloadableFiles() in the front end so the archive layout stays the
// same in remote mode and in the browser-only fallback.
function redDownloadLabel(record) {
  let title=String(record.name||record.source_name||record.file_name||record.id||'主题').replace(/\.red$/i,'').trim();
  const author=String(record.author||'').trim();
  if(author && author!=='作者未记录') {
    const escaped=author.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    title=title.replace(new RegExp('^'+escaped+'\\s*[-–—－]\\s*','i'),'');
    title=author+' - '+title;
  }
  return title.replace(/[\\/:*?"<>|\0\r\n]/g,'_').slice(0,140)||'主题';
}
function downloadFileList(kind, record, extras = kind !== "theme") {
  const raw = String(record?.file_name || record?.name || record?.family || record?.id || "item");
  const label = kind === "theme" ? redDownloadLabel(record) : raw.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|\0]/g, "_").slice(0, 90) || "item";
  const files = [];
  const add = (path, suffix) => { if (path && !files.some(item => item.path === path)) files.push({path, name: label + suffix}); };
  if (kind === "theme") {
    const compressed = record.compressed_url || record.library_url;
    add(compressed || record.original_url, ".red");
    if(!extras)return files;
    if (record.original_url && record.original_url !== compressed) add(record.original_url, ".original.red");
    if (record.preview_light_url) add(record.preview_light_url, ".preview.jpg");
    if (record.preview_dark_url) add(record.preview_dark_url, ".night.jpg");
  } else if (kind === "font") {
    add(record.url || record.view_url, "." + String(record.extension || "ttf").replace(/^\./, ""));
    if (record.preview_url) add(record.preview_url, ".preview.jpg");
  } else {
    add(record.url || record.object_url, "." + String(record.extension || "svg").replace(/^\./, ""));
    if (record.preview_url) add(record.preview_url, ".preview.jpg");
  }
  return files;
}
function downloadObjectSpec(path) {
  let pathname = String(path || "").trim();
  if (/^https?:\/\//i.test(pathname)) {
    try { pathname = new URL(pathname).pathname; } catch { return null; }
  }
  if (!pathname.startsWith("/")) pathname = `/api/objects/${pathname.replace(/^\/?api\/objects\//, "")}`;
  else if (!pathname.startsWith("/api/objects/")) return null;
  const spec = objectSpec(pathname);
  return spec?.key ? spec : null;
}
function downloadEntries(kind, records, extras=kind!=="theme") {
  const entries = [], usedKeys = new Set(), usedNames = new Set();
  for (const record of records) {
    for (const file of downloadFileList(kind, record, extras)) {
      const spec = downloadObjectSpec(file.path);
      if (!spec || usedKeys.has(spec.key)) continue;
      usedKeys.add(spec.key);
      let name = `${kind}/${file.name.replace(/[\\/:*?"<>|]/g, "_")}`;
      if (usedNames.has(name)) {
        let index = 2;
        while (usedNames.has(`${name}-${index}`)) index++;
        name = `${name}-${index}`;
      }
      usedNames.add(name);
      entries.push({name, key: spec.key, path: file.path, record_id: String(record.id), original_name: file.name});
    }
  }
  return entries;
}
function streamZip(request, env, kind, entries, stamp) {
  const encoder = new TextEncoder();
  const manifest = {
    created_at: new Date().toISOString(), kind,
    files: entries.map(item => ({kind, id: item.record_id, name: item.original_name, path: item.name, source: item.path})),
  };
  const pending=[{name:'manifest.json',bytes:encoder.encode(JSON.stringify(manifest,null,2))},...entries];
  const central=[],errors=[];let offset=0,count=0;
  async function* chunks() {
    for(let index=0;index<=pending.length;index++) {
      if(index===pending.length){if(!errors.length)break;pending.push({name:'__errors.json',bytes:encoder.encode(JSON.stringify({skipped:errors},null,2))});errors.length=0;}
      const item=pending[index];let object;
      if(item.key){object=await env.ASSETS.get(item.key);if(!object){errors.push({path:item.path,name:item.name,error:'R2 对象不存在'});continue;}}
      const name=encoder.encode(item.name),start=offset,flags=0x0808;
      if(name.length>65535 || offset>0xffffffff || count>=65535)throw new Error('批量下载超过普通 ZIP 上限，请拆分下载');
      const header=zipLocalHeader(name,0,0,flags);offset+=header.length;yield header;
      let size=0,crc=0xffffffff;
      const update=bytes=>{for(let i=0;i<bytes.length;i++)crc=(crc>>>8)^CRC32_TABLE[(crc^bytes[i])&255];size+=bytes.length;offset+=bytes.length;if(size>0xffffffff)throw new Error('文件超过 ZIP 上限');return bytes;};
      if(object){const reader=object.body.getReader();try{while(true){const part=await reader.read();if(part.done)break;yield update(part.value);}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}}
      else yield update(item.bytes);
      crc=(crc^0xffffffff)>>>0;
      const descriptor=concatBytes([zipU32(0x08074b50),zipU32(crc),zipU32(size),zipU32(size)]);offset+=descriptor.length;yield descriptor;
      central.push(zipCentralHeader(name,crc,size,start,flags));count++;
    }
    const directory=concatBytes(central);yield directory;yield zipEndOfCentralDirectory(count,directory.length,offset);
  }
  const iterator=chunks();
  const stream=new ReadableStream({async pull(controller){try{const part=await iterator.next();if(part.done)controller.close();else controller.enqueue(part.value);}catch(error){controller.error(error);}},async cancel(){await iterator.return();}},{highWaterMark:1});
  const headers = new Headers(corsHeaders(request, env));
  headers.set("Content-Type", "application/zip");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Disposition", `attachment; filename="reeden-${kind}-${stamp}.zip"`);
  headers.set("X-Reeden-Download-Files", String(entries.length));
  return new Response(stream, {status: 200, headers});
}
async function downloadSelected(request, env) {
  if (!originAllowed(request, env)) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  const url = new URL(request.url);
  const kinds = {theme: "theme", themes: "theme", font: "font", fonts: "font", asset: "asset", assets: "asset"};
  const kind = kinds[String(url.searchParams.get("kind") || "").toLowerCase()];
  if (!kind) return json({error: "下载类型必须是 theme / font / asset"}, 400, request, env);
  const ids = [...new Set(String(url.searchParams.get("ids") || "").split(/[,\s]+/).filter(id => /^[A-Za-z0-9_.:-]{1,120}$/.test(id)))].slice(0, 100);
  if (!ids.length) return json({error: "请先选择要下载的项目"}, 400, request, env);
  const records = await latestLibraryRecords(env, kind);
  const chosen = ids.map(id => records.find(record => String(record.id) === id)).filter(Boolean);
  if (!chosen.length) return json({error: "所选记录不存在或已被删除"}, 404, request, env);
  const entries = downloadEntries(kind, chosen, kind!=="theme" || url.searchParams.get("extras")==="1");
  if (!entries.length) return json({error: "所选记录没有可下载的 R2 对象"}, 404, request, env);
  if (url.searchParams.get("probe") === "1") {
    return json({ok: true, kind, records: chosen.length, count: entries.length,
      files: entries.map(item => ({name: item.name, path: item.path}))}, 200, request, env);
  }
  // The archive name should follow the user's calendar. A Worker has no
  // timezone, so the client passes its local date and we only accept a plain
  // YYYY-MM-DD (a 03:00 CST download used to be stamped with yesterday).
  const requested = String(url.searchParams.get("date") || "");
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : new Date().toISOString().slice(0, 10);
  return streamZip(request, env, kind, entries, stamp);
}

async function listRecords(request,env,wantedKind=null) {
  if(!originAllowed(request,env))return json({error:'Origin 不在允许列表中'},403,request,env);
  const {data}=await loadLibraryIndex(env),url=new URL(request.url);
  const etag='"'+data.revision+'"';
  if(request.headers.get('If-None-Match')===etag)return response(null,304,request,env,{ETag:etag});
  const all=data.records.filter(item=>!wantedKind || item.kind===wantedKind);
  // The new client asks for one shared manifest; old clients keep pagination.
  const start=Math.max(0,Number(url.searchParams.get('cursor'))||0),limit=url.searchParams.get('all')==='1'?all.length:MAX_LIST_RECORDS;
  const records=all.slice(start,start+limit);
  return json({records,items:records,cursor:start+limit<all.length?String(start+limit):null,revision:data.revision},200,request,env,{ETag:etag});
}

function normalizeAssetClassification(value) {
  const text = String(value ?? "").trim();
  return text.length > 200 ? text.slice(0, 200) : text;
}

function normalizeAssetTags(value) {
  const values = Array.isArray(value) ? value : [];
  return [...new Set(values.map((item) => String(item ?? "").trim()).filter(Boolean))]
    .map((item) => item.slice(0, 80)).slice(0, 30);
}

// 单条分类更新与批量更新共用同一套字段白名单/校验，避免两条写入路径产生差异。
// 校验失败抛 problem(status,...)，调用方决定是整条失败还是只跳过这一项。
function applyRecordPatch(target, kind, payload) {
  const previewUpdates = {};
  for (const key of ["preview_light_url", "preview_dark_url"]) {
    if (!Object.hasOwn(payload, key)) continue;
    const value = payload[key];
    const spec = typeof value === "string" && value ? objectSpec(value) : null;
    if (kind !== "theme" || (value !== "" && spec?.kind !== "previews")) throw problem(400, "预览地址必须指向本站 previews 对象");
    previewUpdates[key] = value;
  }
  // 收藏（asset）按原包重画、字体（font）把五行样张画成图片后都要能写回
  // 索引——records 是不可变对象，重复写同一个 id 会被当成重放忽略，只能走 PATCH。
  if (Object.hasOwn(payload, "preview_url")) {
    const value = payload.preview_url;
    const spec = typeof value === "string" && value ? objectSpec(value) : null;
    if ((kind !== "asset" && kind !== "font") || (value !== "" && spec?.kind !== "previews")) throw problem(400, "预览地址必须指向本站 previews 对象");
    previewUpdates.preview_url = value;
  }
  if (Object.hasOwn(payload, "preview_kind")) {
    if (!["asset", "font"].includes(kind)) throw problem(400, "预览类型只用于收藏和字体");
    previewUpdates.preview_kind = String(payload.preview_kind || "").slice(0, 24);
  }
  if (Object.hasOwn(payload, "preview_details")) {
    if (!["theme", "asset"].includes(kind) || !payload.preview_details || typeof payload.preview_details !== "object" || Array.isArray(payload.preview_details) || JSON.stringify(payload.preview_details).length > 2048) throw problem(400, "预览信息无效");
    previewUpdates.preview_details = payload.preview_details;
  }
  const reference = String(payload.record_sha256 || "");
  if (reference && !SHA256.test(reference)) throw problem(400, "记录版本无效，请刷新列表");
  if (reference && reference !== target.record_sha256) throw problem(409, "这条记录已被其他设备修改，请刷新资源库后重试");
  // 自动识别的类别（auto_categories / auto_category）平时由入库流程写入。前端删除一个
  // 类别时必须能同时清掉它，否则 themeCategoryList() 会把 auto 分类合并回来，看起来
  // 「删了又复活」。只有显式带这两个字段时才覆盖，旧客户端不带字段时保持原样。
  const hasAutoCategories = Object.hasOwn(payload, "auto_categories");
  const hasAutoCategory = Object.hasOwn(payload, "auto_category");
  const record = {...target}; delete record.record_sha256;
  const displayName = normalizeAssetClassification(payload.name);
  const updated = {
    ...record,
    ...previewUpdates,
    ...(displayName ? {name: displayName} : {}),
    ...Object.fromEntries(["author", "style"].filter(key => Object.hasOwn(payload, key)).map(key => [key, normalizeAssetClassification(payload[key])])),
    tags: normalizeAssetTags(payload.tags ?? record.tags),
    categories: normalizeAssetTags(payload.categories ?? record.categories).map(item => item.slice(0, 24)),
    ...(kind === "theme" && hasAutoCategories ? {auto_categories: normalizeAssetTags(payload.auto_categories).map(item => item.slice(0, 24))} : {}),
    ...(kind === "theme" && hasAutoCategory ? {auto_category: normalizeAssetClassification(payload.auto_category)} : {}),
    // 修好的历史错误不能永远挂在记录上：允许前端把旧的失败提示清空，
    // 只接受字符串并限长，避免有人借 PATCH 注入对象或超大文本。
    ...(Object.hasOwn(payload, "original_baidu_error") ? {original_baidu_error: String(payload.original_baidu_error || "").slice(0, 500)} : {}),
    ...(Object.hasOwn(payload, "original_123_error") ? {original_123_error: String(payload.original_123_error || "").slice(0, 500)} : {}),
    updated_at: new Date().toISOString(),
  };
  return updated;
}

async function writeRecordPatch(env, data, kind, id, updated) {
  const bytes = new TextEncoder().encode(JSON.stringify(updated));
  const sha = await digestHex(bytes);
  await env.ASSETS.put(`records/${sha}.json`, bytes, {httpMetadata: {contentType: "application/json; charset=utf-8"}});
  updated.record_sha256 = sha;
  data.records = data.records.map(item => item.kind === kind && String(item.id) === String(id) ? updated : item);
  return updated;
}

async function updateRecordClassification(request, env, kind, id) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "分类更新接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let payload;
  try { payload = await request.json(); } catch { return json({error: "分类数据不是有效 JSON"}, 400, request, env); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return json({error: "更新数据必须是 JSON 对象"}, 400, request, env);
  let updated, error;
  try {
    await mutateLibraryIndex(env, async data => {
      const target = data.records.find(item => item.kind === kind && String(item.id) === String(id));
      if (!target) throw problem(404, "资源记录不存在");
      const next = applyRecordPatch(target, kind, payload);
      updated = await writeRecordPatch(env, data, kind, id, next);
    });
  } catch (cause) { error = cause; }
  if (error) return json({error: error.message || "更新失败"}, error.status || 500, request, env);
  return json({ok: true, item: updated}, 200, request, env);
}

// 批量改作者/标签/分类：必须在一次索引事务里写完。旧客户端逐条 PATCH，每条都要
// 读-改-写整份 system/library-v1.json 并比对 ETag；十几条并发时互相把对方的 ETag
// 抢走，重试 6 次后大面积 409「其他设备正在修改资源库」，用户看到的就是又慢又失败。
// 一次提交多条变更只做一次 ETag 写入，既省掉 N 轮往返也不会自相冲突。
// 单条冲突（版本被别的设备改过）只跳过那一项，其余照常保存。
async function batchPatchRecords(request, env) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "批量更新接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let payload;
  try { payload = await request.json(); } catch { return json({error: "批量数据不是有效 JSON"}, 400, request, env); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.changes)) return json({error: "changes 必须是数组"}, 400, request, env);
  if (!payload.changes.length || payload.changes.length > 200) return json({error: "一次最多批量修改 200 项"}, 400, request, env);
  const results = [];
  await mutateLibraryIndex(env, async data => {
    results.length = 0;
    for (const change of payload.changes) {
      const kind = String(change?.kind || "");
      const id = String(change?.id ?? "");
      if (!["theme", "font", "asset"].includes(kind) || !id) { results.push({id, error: "记录类型无效"}); continue; }
      try {
        const target = data.records.find(item => item.kind === kind && String(item.id) === id);
        if (!target) throw problem(404, "资源记录不存在");
        const next = applyRecordPatch(target, kind, change);
        const item = await writeRecordPatch(env, data, kind, id, next);
        results.push({kind, id, item});
      } catch (error) {
        results.push({kind, id, error: error?.message || "更新失败"});
      }
    }
  });
  return json({ok: true, results}, 200, request, env);
}

function referencedObjectKeys(value, keys = new Set()) {
  if (Array.isArray(value)) { value.forEach(item => referencedObjectKeys(item, keys)); return keys; }
  if (value && typeof value === "object") { Object.entries(value).forEach(([key, item]) => {
    if (key === "record_sha256" && /^[a-f0-9]{64}$/i.test(String(item || ""))) keys.add(`records/${String(item).toLowerCase()}.json`);
    referencedObjectKeys(item, keys);
  }); return keys; }
  if (typeof value !== "string") return keys;
  let path = value;
  if (/^https?:\/\//i.test(path)) { try { path = new URL(path).pathname; } catch { return keys; } }
  path = path.split(/[?#]/)[0];
  if (/^\/?(originals|compressed|fonts|previews|assets|records)\//.test(path)) path = '/api/objects/' + path.replace(/^\//, '');
  const spec = objectSpec(path);
  if (spec && spec.kind !== 'staging') keys.add(spec.key);
  return keys;
}

async function listAllRecordEntries(env) {
  const {data}=await loadLibraryIndex(env);return data.records.map(record=>({key:`records/${record.record_sha256}.json`,record}));
}

async function scanRecordEntries(env) {
  const entries = [];
  let cursor;
  do {
    const listing = await env.ASSETS.list({prefix: "records/", cursor, limit: MAX_LIST_RECORDS});
    const loaded = await mapConcurrent(listing.objects || [], 16, async item => {
      const object = await env.ASSETS.get(item.key);
      if (!object) return null;
      try {
        const record = JSON.parse(await object.text());
        return record && typeof record === "object" ? {key: item.key, record} : null;
      } catch { return null; }
    });
    entries.push(...loaded.filter(Boolean));
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
  return entries;
}

async function deleteLibraryRecords(request,env) {
  if(!originAllowed(request,env,{write:true}) || !checkWriteToken(request,env))return json({error:'删除需要访问口令'},401,request,env);
  const payload=await request.json(),items=Array.isArray(payload?.items)?payload.items:[];
  if(!items.length || items.length>100)return json({error:'请提供 1–100 个待删除记录'},400,request,env);
  const targets=new Set(items.filter(x=>['theme','font','asset'].includes(x?.kind)&&x.id).map(indexRecordId));
  const result=await mutateLibraryIndex(env,data=>{
    const matched=data.records.filter(x=>targets.has(indexRecordId(x))),remaining=data.records.filter(x=>!targets.has(indexRecordId(x)));
    const refs=new Set();remaining.forEach(x=>referencedObjectKeys(x,refs));
    const keys=new Set();matched.forEach(x=>referencedObjectKeys(x,keys));
    const candidates=[...keys].filter(x=>!refs.has(x));
    // Keep a recovery window. Physical deletion runs only from a reviewed GC plan.
    const at=new Date().toISOString();
    data.garbage=[...(data.garbage||[]),...candidates.map(key=>({key,at}))];data.records=remaining;
    return {ok:true,deleted:matched.map(({kind,id})=>({kind,id})),retainedShared:[...keys].filter(x=>refs.has(x)),deferredObjects:candidates,failed:[]};
  });
  return json(result,200,request,env);
}

/**
 * Prefix-only private RED processing. The image payload is plaintext, so only
 * the authenticated header + encrypted manifest cross the network. The browser
 * keeps every resource byte locally and reassembles the package after the
 * Worker re-seals the manifest with new hashes and offsets.
 */
function requirePrivateWrite(request, env) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "加密目录接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  return null;
}

async function privateDirectory(request, env) {
  const denied = requirePrivateWrite(request, env);
  if (denied) return denied;
  let payload;
  try { payload = await request.json(); } catch { return json({error: "目录请求不是有效 JSON"}, 400, request, env); }
  try {
    const prefix = base64Bytes(payload?.prefix_base64, "prefix_base64");
    // 顺序很重要：先认公开头，再看长度。图集 / 高亮 / 整包加密的新变体，
    // manifestLength 常常等于整个包（3 MB 主题就有 3 MB「前缀」），以前先撞
    // 长度上限回 413，浏览器把它当「解析失败」写进卡片，主题连原包都收不进来。
    // 不支持的协议本来就有优雅降级路径（保留原包），这里必须回 422 那条。
    const header = privatePublicHeader(prefix);
    if (!privateRepackHeaderSupported(header)) return json({error: "此私有 RED 协议尚未支持重封"}, 422, request, env);
    if (prefix.length > PRIVATE_MAX_MANIFEST + 65536 + 8) {
      return json({error: "加密目录超过 1 MB 上限，本次保留原包"}, 413, request, env);
    }
    const {manifest, manifestEnd} = await decryptPrivateManifest(prefix, env);
    if (manifestEnd !== prefix.length) throw new Error("加密目录前缀长度与清单不一致");
    const entries = manifest.entries.map(entry => ({path: entry.path, offset: entry.offset, length: entry.length, sha256: entry.sha256}));
    return json({ok: true, prefix_length: prefix.length, entries,
      permissions: manifest.permissions || {}, can_save_images: manifest.canSaveImages === true,
      restricted_enabled: manifest.restrictedEnabled === true}, 200, request, env);
  } catch (error) { return json({error: error?.message || "加密目录解析失败"}, 422, request, env); }
}

// 高亮规则 / 图集这类私有包的加密目录里放的是配置 JSON 本身，没有图片可扫描，
// 浏览器侧只能停在「暂无预览」。这里在 Worker 里解密目录、抽一份极小的规则摘要
// （关键字 + 配色 + 规则条数），浏览器据此画预览图；不返回任何原始内容。
const PRIVATE_PREVIEW_LIMIT = 8;
function privateColorValue(value) {
  const text = String(value || "").trim();
  if (/^#[0-9a-f]{3,8}$/i.test(text)) return text;
  if (/^(?:rgb|hsl)a?\([^)]*\)$/i.test(text)) return text;
  return "";
}
function privateRuleSummary(rule) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return null;
  const keyword = String(rule.keyword || rule.regex || rule.regexp || rule.text || rule.match || rule.pattern || "").slice(0, 80);
  const name = String(rule.name || rule.title || rule.label || "").slice(0, 40);
  let color = "";
  for (const key of ["styleColor", "color", "bgColor", "backgroundColor", "highlightColor", "spanColor", "textColor", "borderColor", "underlineColor"]) {
    color = privateColorValue(rule[key]);
    if (color) break;
  }
  const palette = String(rule.styleColorType || rule.colorType || rule.palette || rule.styleName || "").slice(0, 24);
  const images = rule.images && typeof rule.images === "object" ? Object.keys(rule.images).length : 0;
  if (!keyword && !name && !color && !palette && !images) return null;
  return {name: name || keyword || "", keyword, color, palette, images};
}
function privatePreviewSummary(manifest, header) {
  const top = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest : {};
  const list = [top.data, top.rules, top.highlights, top.items, top.list].find(Array.isArray) || [];
  const rules = [];
  let images = 0;
  const push = rule => {
    const summary = privateRuleSummary(rule);
    if (!summary) return;
    images += summary.images;
    if (rules.length < PRIVATE_PREVIEW_LIMIT) rules.push(summary);
  };
  list.forEach(push);
  if (!rules.length) {
    // 有的包把规则藏在嵌套结构里（按关键词分组、按白天/夜间分套），再按特征找一层。
    const seen = new Set();
    const walk = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 6 || rules.length >= PRIVATE_PREVIEW_LIMIT) return;
      if (Array.isArray(node)) { node.forEach(item => walk(item, depth + 1)); return; }
      if (seen.has(node)) return;
      seen.add(node);
      if ("keyword" in node || "styleType" in node || "styleColorType" in node) {
        push(node);
        if (rules.length >= PRIVATE_PREVIEW_LIMIT) return;
      }
      for (const value of Object.values(node)) walk(value, depth + 1);
    };
    walk(top, 0);
  }
  const name = String(top.name || top.title || top.themeName || top.highlightName || "").slice(0, 80);
  const author = String(top.author || top.creator || top.designer || "").slice(0, 60);
  const kind = /highlight/i.test(String(header?.resourceType || "")) ? "highlight" : String(header?.resourceType || "");
  return {kind, name, author, rules, rule_count: list.length || rules.length, image_count: images};
}
async function privatePreview(request, env) {
  const denied = requirePrivateWrite(request, env);
  if (denied) return denied;
  let payload;
  try { payload = await request.json(); } catch { return json({error: "预览请求不是有效 JSON"}, 400, request, env); }
  let raw;
  try { raw = base64Bytes(payload?.red_base64, "red_base64"); } catch (error) { return json({error: error.message}, 400, request, env); }
  if (raw.length > maxUpload(env)) return json({error: "RED 超过上传大小限制"}, 413, request, env);
  try {
    const {header, manifest} = await decryptPrivateManifest(raw, env, {anyResourceType: true, assertDirectory: false});
    return json({ok: true, ...privatePreviewSummary(manifest, header)}, 200, request, env);
  } catch (error) {
    return json({error: error?.message || "加密预览解析失败"}, 422, request, env);
  }
}

async function sealPrivatePrefix(request, env) {
  const denied = requirePrivateWrite(request, env);
  if (denied) return denied;
  let payload;
  try { payload = await request.json(); } catch { return json({error: "封包请求不是有效 JSON"}, 400, request, env); }
  const replacements = Array.isArray(payload?.replacements) ? payload.replacements : [];
  const configs = Array.isArray(payload?.configs) ? payload.configs : [];
  if (replacements.length > 3000 || configs.length > 3000) return json({error: "封包请求资源过多"}, 413, request, env);
  try {
    const prefix = base64Bytes(payload.prefix_base64, "prefix_base64");
    const {header, manifest, manifestEnd} = await decryptPrivateManifest(prefix, env);
    if (manifestEnd !== prefix.length) throw new Error("加密目录前缀长度与清单不一致");
    const byPath = new Map(manifest.entries.map(entry => [entry.path, entry]));
    const hashReplacements = new Map();
    const pathReplacements = new Map();
    const extensionReplacements = new Map();
    const changed = new Map();
    for (const item of replacements) {
      if (!item || typeof item !== "object") throw new Error("replacement 格式无效");
      const entry = byPath.get(item.path);
      if (!entry) throw new Error(`找不到待替换资源：${item.path}`);
      const oldSha = String(entry.sha256).toLowerCase();
      if (String(item.old_sha256 || "").toLowerCase() !== oldSha) throw new Error(`资源 SHA-256 校验失败：${item.path}`);
      if (!/^[a-f0-9]{64}$/i.test(String(item.new_sha256 || ""))) throw new Error(`替换资源 SHA-256 无效：${item.path}`);
      if (!Number.isSafeInteger(item.new_length) || item.new_length < 1 || item.new_length > PRIVATE_MAX_RESOURCE) throw new Error(`替换资源长度无效：${item.path}`);
      const extension = String(item.new_extension || "").replace(/^\./, "").toLowerCase();
      if (extension && !["png", "jpg", "jpeg", "webp", "gif"].includes(extension)) throw new Error(`不支持的图片扩展名：${item.path}`);
      const newPath = replacePrivateExtension(entry.path, extension);
      if (newPath !== entry.path) pathReplacements.set(entry.path, newPath);
      const effectiveExtension = newPath === entry.path ? pathExtensionSuffix(entry.path) : extension;
      const newSha = String(item.new_sha256).toLowerCase();
      hashReplacements.set(oldSha, newSha);
      hashReplacements.set(oldSha.toUpperCase(), newSha.toUpperCase());
      if (effectiveExtension) extensionReplacements.set(oldSha, effectiveExtension);
      if (item.old_md5 && item.new_md5) {
        const oldMd5 = String(item.old_md5).toLowerCase(), newMd5 = String(item.new_md5).toLowerCase();
        hashReplacements.set(oldMd5, newMd5);
        hashReplacements.set(oldMd5.toUpperCase(), newMd5.toUpperCase());
        if (effectiveExtension) extensionReplacements.set(oldMd5, effectiveExtension);
      }
      if (changed.has(entry.path)) throw new Error(`资源重复替换：${item.path}`);
      changed.set(entry.path, {newPath, newSha, newLength: item.new_length});
    }
    const configMeta = new Map();
    const outputConfigs = [];
    let mappedTotal = 0;
    for (const item of configs) {
      if (!item || typeof item !== "object" || !byPath.has(item.path)) throw new Error("配置资源路径无效");
      if (!String(item.path).toLowerCase().endsWith(".json")) throw new Error("配置资源不是 JSON");
      if (item.mapped) {
        // 浏览器已经按同一规则改好引用，原始字节留在浏览器本地拼包。这里只登记
        // 长度与 sha256 —— 大配置（reader_schema 单文件可能十几 MB）不再随请求上传，
        // 否则会撞上一处固定字节上限，表现为「配置资源过大」整包重封失败；同时请求体
        // 也不会随主题变大而膨胀，重封不再需要把几 MB 的 JSON 传两遍。
        // 仍兼容旧客户端：带了 bytes_base64 就以真实字节长度为准。
        const sha = String(item.sha256 || "").toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error(`配置资源 SHA-256 无效：${item.path}`);
        let length = Number(item.length);
        if (item.bytes_base64) {
          const bytes = base64Bytes(item.bytes_base64, `configs ${item.path}`);
          if (bytes.length > PRIVATE_MAX_MAPPED_CONFIG) throw new Error(`配置资源过大：${item.path}（${bytes.length} 字节，超过 ${PRIVATE_MAX_MAPPED_CONFIG / 1048576} MB 的单配置上限）`);
          length = bytes.length;
        }
        if (!Number.isSafeInteger(length) || length < 1 || length > PRIVATE_MAX_RESOURCE) throw new Error(`配置资源长度无效：${item.path}`);
        mappedTotal += length;
        if (mappedTotal > PRIVATE_MAX_MAPPED_TOTAL) throw new Error("配置资源总量超过处理上限");
        configMeta.set(item.path, {length, sha256: sha});
        continue;
      }
      const bytes = base64Bytes(item.bytes_base64, `configs ${item.path}`);
      if (bytes.length > PRIVATE_MAX_CONFIG) throw new Error(`配置资源过大：${item.path}（${bytes.length} 字节，超过 1 MB 上限，需由客户端先映射引用后上传）`);
      let document;
      try { document = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error(`配置资源无法解析：${item.path}`); }
      const mapped = mapPrivateRefs(document, hashReplacements, pathReplacements, extensionReplacements, item.path);
      const output = new TextEncoder().encode(JSON.stringify(mapped));
      configMeta.set(item.path, {length: output.length, sha256: await digestHex(output)});
      outputConfigs.push({path: item.path, bytes_base64: base64String(output)});
    }
    const newManifest = cloneJson(manifest);
    const outputEntries = [];
    let cursor = 0;
    const seen = new Set();
    for (const entry of newManifest.entries) {
      const sourcePath = entry.path;
      const sourceOffset = entry.offset;
      const change = changed.get(sourcePath);
      const config = configMeta.get(sourcePath);
      if (change) {
        entry.path = change.newPath;
        entry.length = change.newLength;
        entry.sha256 = change.newSha;
      } else if (config) {
        entry.length = config.length;
        entry.sha256 = config.sha256;
      }
      if (seen.has(entry.path)) throw new Error("重封后的资源路径冲突");
      seen.add(entry.path);
      entry.offset = cursor;
      cursor += entry.length;
      if (!Number.isSafeInteger(cursor) || cursor > 256 * 1024 * 1024) throw new Error("重封后的资源总长越界");
      outputEntries.push({path: entry.path, source_path: sourcePath, source_offset: sourceOffset, offset: entry.offset, length: entry.length, sha256: entry.sha256, config: Boolean(config), replaced: Boolean(change)});
    }
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const nextManifest = new TextEncoder().encode(JSON.stringify(newManifest));
    const key = await importPrivateKey(env);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: nonce}, key, nextManifest));
    const nextHeader = {...header, manifestNonce: base64String(nonce), manifestLength: encrypted.length};
    const headerBytes = new TextEncoder().encode(JSON.stringify(nextHeader));
    if (headerBytes.length > 65536 || encrypted.length > PRIVATE_MAX_MANIFEST) throw new Error("重封后的目录超过处理上限");
    const nextPrefix = new Uint8Array(8 + headerBytes.length + encrypted.length);
    nextPrefix.set(PRIVATE_RED_MAGIC, 0);
    new DataView(nextPrefix.buffer).setUint32(4, headerBytes.length, false);
    nextPrefix.set(headerBytes, 8);
    nextPrefix.set(encrypted, 8 + headerBytes.length);
    return json({ok: true, prefix_base64: base64String(nextPrefix), prefix_length: nextPrefix.length,
      entries: outputEntries, configs: outputConfigs, payload_length: cursor,
      total_length: nextPrefix.length + cursor}, 200, request, env);
  } catch (error) { return json({error: error?.message || "加密 RED 封包失败"}, 422, request, env); }
}

function jobKey(id) { return `${JOBS_PREFIX}${id}.json`; }
function safeJobId(value) { return /^[a-f0-9]{8,64}$/.test(String(value || "")) ? String(value) : ""; }

async function listJobs(request, env) {
  if (!originAllowed(request, env)) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  const listed = await env.ASSETS.list({prefix: JOBS_PREFIX, limit: 200});
  const loaded = await mapConcurrent(listed.objects || [], 16, async item => {
    const object = await env.ASSETS.get(item.key);
    if (!object) return null;
    try { const job = JSON.parse(await object.text()); return job && typeof job === "object" ? job : null; } catch { return null; }
  });
  const items = loaded.filter(Boolean).sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || ""))).slice(0, 100);
  return json({items, ...LOCAL_JOB_NOTICE}, 200, request, env);
}

async function createJob(request, env) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "任务接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let payload;
  try { payload = await request.json(); } catch { return json({error: "任务数据不是有效 JSON"}, 400, request, env); }
  const id = [...crypto.getRandomValues(new Uint8Array(8))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const now = new Date().toISOString();
  const total = Math.max(Number(payload?.total)||0,Array.isArray(payload?.source_keys)?payload.source_keys.length:0,Array.isArray(payload?.items)?payload.items.length:0);
  const job = {
    id, kind: String(payload?.kind || payload?.action || "upload").slice(0, 60),
    title: String(payload?.title || "上传任务").slice(0, 160),
    status: payload?.upload_complete === false ? "uploading" : "queued", stage: "等待处理", completed: 0, failed: 0, total,
    items: Array.isArray(payload?.items) ? payload.items.slice(0, 1000).map(item => String(item).slice(0, 200)) : [],
    source_keys: Array.isArray(payload?.source_keys) ? payload.source_keys.slice(0, 1000).map(item => String(item).slice(0, 600)) : [],
    done_keys: [], upload_complete: payload?.upload_complete !== false,
    uploads: Array.isArray(payload?.uploads) ? payload.uploads.slice(0,1000).map(x=>({name:String(x.name||'').slice(0,200),key:String(x.key||'').slice(0,600)})) : [],
    // The device that staged the batch already accepted "process this later",
    // so the next page load may finish compression without asking again.
    auto_commit: payload?.auto_commit === true,
    device: String(payload?.device || "").slice(0, 80),
    created_at: now, updated_at: now,
  };
  await env.ASSETS.put(jobKey(id), new TextEncoder().encode(JSON.stringify(job)), {httpMetadata: {contentType: "application/json"}});
  return json({ok: true, job}, 201, request, env);
}

async function updateJob(request, env, id, attempt=0) {
  if (!safeJobId(id)) return json({error: "任务编号无效"}, 400, request, env);
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "任务接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  const object = await env.ASSETS.get(jobKey(id));
  if (!object) return json({error: "任务不存在"}, 404, request, env);
  let patch;
  try { patch = await request.json(); } catch { return json({error: "任务更新不是有效 JSON"}, 400, request, env); }
  let job;
  try { job = JSON.parse(await object.text()); } catch { return json({error: "任务记录损坏"}, 409, request, env); }
  if (job.lease?.until > Date.now() && patch.owner !== job.lease.owner) return json({error:'其他设备正在处理此任务，请稍后接管'},409,request,env);
  if(patch.owner)job.lease={owner:String(patch.owner).slice(0,80),until:Date.now()+120000};
  if(patch.release===true || ['completed','partial','failed'].includes(patch.status))delete job.lease;
  const previousDone=job.done_keys||[];
  // `current` carries the item being processed right now (theme/font name);
  // without it the job list only showed "0 / 1" and users could not tell what
  // the device was actually working on.
  for (const key of ["title", "stage", "current", "status", "result", "error"]) {
    if (patch[key] !== undefined) job[key] = typeof patch[key] === "string" ? patch[key].slice(0, 2000) : patch[key];
  }
  for (const key of ["completed", "failed", "total"]) {
    if (Number.isFinite(Number(patch[key]))) job[key] = Math.max(0, Number(patch[key]));
  }
  for(const key of ['items','source_keys','done_keys'])if(Array.isArray(patch[key]))job[key]=patch[key].slice(0,1000).map(x=>String(x).slice(0,600));
  if(Array.isArray(patch.done_keys)) {job.done_keys=[...new Set([...previousDone,...patch.done_keys])];job.completed=Math.max(job.completed||0,job.done_keys.length);}
  if(typeof patch.upload_complete==='boolean')job.upload_complete=patch.upload_complete;
  job.updated_at = new Date().toISOString();
  const saved=await env.ASSETS.put(jobKey(id),new TextEncoder().encode(JSON.stringify(job)),{onlyIf:object.etag?{etagMatches:object.etag}:undefined,httpMetadata:{contentType:'application/json'}});
  if(saved===null){if(attempt<3)return updateJob(new Request(request.url,{method:'PATCH',headers:request.headers,body:JSON.stringify(patch)}),env,id,attempt+1);return json({error:'任务已被其他设备更新，请刷新后重试'},409,request,env);}
  return json({ok: true, job}, 200, request, env);
}

async function deleteJob(request, env, id) {
  if (!safeJobId(id)) return json({error: "任务编号无效"}, 400, request, env);
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "任务接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  if (typeof env.ASSETS.delete !== "function") return json({error: "R2 不支持删除"}, 405, request, env);
  await env.ASSETS.delete(jobKey(id));
  return json({ok: true, deleted: id}, 200, request, env);
}

/** Optional 123 web-protocol backup. The session token comes from the device
 * on each request and is never stored server-side; only the fixed 123 hosts
 * receive it. Presigned transfer URLs must be public HTTPS and never get it. */
function pan123Token(value) {
  const token = String(value || "").trim().replace(/^Bearer\s+/i, "");
  if (!token || token.length > 16384 || /\s/.test(token)) throw new Error("123 会话 Token 无效");
  return token;
}
/** Header values are ISO-8859-1 only, so Chinese theme names and folder names
 * travel percent-encoded. Plain ASCII (and legacy clients that never encoded)
 * decode to themselves; malformed escapes fall back to the raw value. */
function headerText(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  const raw = String(value);
  try { return decodeURIComponent(raw); } catch { return raw; }
}
function safeTransferUrl(value) {
  let url;
  try { url = new URL(String(value || "")); } catch { throw new Error("123 返回了无效的传输地址"); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")
      || host === "localhost" || host.endsWith(".localhost") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    throw new Error("123 返回了不安全的传输地址");
  }
  return url.href;
}
async function pan123Request(token, path, {method = "POST", payload, params, fetchImpl = fetch} = {}) {
  const url = new URL(PAN123_API + path);
  for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, String(value));
  let response;
  try { response = await fetchImpl(url.href, {
    method, redirect: "manual",signal:AbortSignal.timeout(20000),
    headers: {
      "User-Agent": "RedGarden/1.0 (123 web backup)", platform: "web", "app-version": "3",
      Origin: "https://yun.123pan.cn", Referer: "https://yun.123pan.cn/",
      Accept: "application/json", Authorization: `Bearer ${token}`,
      ...(payload === undefined ? {} : {"Content-Type": "application/json"}),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  }); }catch(error){error.stage ||=path;throw error;}
  if (response.status === 401 || response.status === 403) throw Object.assign(new Error("123 登录已过期或被拒绝，请在存储设置重新填写会话 Token"),{httpStatus:response.status,stage:path});
  if (!response.ok) throw Object.assign(new Error(`123 请求失败（HTTP ${response.status}）`),{httpStatus:response.status,stage:path});
  let body;
  try { body = await response.json(); } catch { throw new Error("123 未返回有效接口数据"); }
  if (!body || ![0, 200].includes(body.code)) throw Object.assign(new Error(`123 请求被拒绝（${body?.code ?? "unknown"}）`),{httpStatus:response.status,platformCode:body?.code,stage:path});
  return body.data && typeof body.data === "object" ? body.data : {};
}
async function pan123Find(token, parent, name, fetchImpl) {
  const data = await pan123Request(token, "/file/list/new", {method: "GET", fetchImpl, params: {
    driveId: 0, limit: 100, next: "0", orderBy: "file_id", orderDirection: "desc",
    parentFileId: String(parent), trashed: "false", SearchData: "", Page: 1,
    OnlyLookAbnormalFile: 0, event: "homeListFile", operateType: 4, inDirectSpace: "false",
  }});
  const items = Array.isArray(data.InfoList) ? data.InfoList : [];
  return items.find(item => item && String(item.FileName) === name) || null;
}
async function pan123Folder(token, path, fetchImpl) {
  let parent = 0;
  for (const name of String(path || "").split("/").filter(Boolean)) {
    if (name.length > 240 || name === "." || name === "..") throw new Error("123 备份目录名称无效");
    let found = await pan123Find(token, parent, name, fetchImpl);
    if (!found) {
      await pan123Request(token, "/file/upload_request", {fetchImpl, payload: {
        driveId: 0, etag: "", fileName: name, parentFileId: parent, size: 0, type: 1,
        duplicate: 0, NotReuse: true, event: "newCreateFolder", operateType: 1,
      }});
      found = await pan123Find(token, parent, name, fetchImpl);
    }
    if (!found || Number(found.Type) !== 1) throw new Error(`123 备份目录不可用：${name}`);
    parent = Number(found.FileId);
  }
  return parent;
}
// Read-only variant used by "测试连接": walk the configured folder without
// creating anything, so connecting never leaves a probe file in the account.
async function findPan123Folder(token, path, fetchImpl) {
  let parent = 0;
  for (const name of String(path || "").split("/").filter(Boolean)) {
    if (name.length > 240 || name === "." || name === "..") throw new Error("123 备份目录名称无效");
    const found = await pan123Find(token, parent, name, fetchImpl);
    if (!found || Number(found.Type) !== 1) return {exists: false, parent};
    parent = Number(found.FileId);
  }
  return {exists: true, parent};
}
/** 网页端账号密码登录 123：浏览器既拿不到 123 的跨域响应，也不该把密码交给
 * 一个陌生页面，所以这一次登录请求由 Worker 代发，成功只回会话 Token。
 * 密码只在这次请求的内存里过一遍——不写日志、不落 R2、不写 KV；返回体里也
 * 只有 token 和昵称。手机号与邮箱走 123 自己的两种表单形状。 */
const PAN123_SIGN_IN = "https://login.123pan.com/api/user/sign_in";
async function loginPan123(request, env, fetchImpl = fetch) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "123 登录需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let payload;
  try { payload = await request.json(); } catch { return json({error: "请求体不是有效 JSON"}, 400, request, env); }
  const username = String(payload?.username || "").trim();
  const password = String(payload?.password || "");
  if (!username || !password) return json({error: "请填写 123 云盘账号和密码"}, 400, request, env);
  if (username.length > 120 || password.length > 200) return json({error: "账号或密码过长"}, 400, request, env);
  const isMail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username);
  const body = isMail ? {mail: username, password, type: 2} : {passport: username, password, remember: true};
  let response;
  try {
    response = await fetchImpl(PAN123_SIGN_IN, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", platform: "web", "app-version": "3",
        Origin: "https://yun.123pan.com", Referer: "https://yun.123pan.com/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return json({ok: false, error: "123 登录接口暂时不可达，请稍后重试"}, 502, request, env);
  }
  let data = {};
  try { data = await response.json(); } catch {
    return json({ok: false, error: `123 登录返回了非 JSON 响应（HTTP ${response.status}）`}, 502, request, env);
  }
  const code = Number(data?.code);
  const token = String(data?.data?.token || "");
  if (![0, 200].includes(code) || !token) {
    // Worker 代发时请求从 Cloudflare 出口出去，123 多半按「海外登录」处理并
    // 要求图形验证码，所以这里的失败几乎都不是账号密码本身的问题。说明白，
    // 好让用户改走浏览器直连或扫码。
    const detail = String(data?.message || "").trim();
    const error = detail || "123 没有接受这次登录。Worker 代发使用海外出口 IP，123 通常会要求图形验证码——请改用网页端的「扫码连接」或账号密码浏览器直连登录。";
    return json({ok: false, error, code}, 422, request, env);
  }
  // 顺手取昵称，前端就能只说「已连接 xxx」，不必把文件清单铺出来。
  let nickname = "";
  try {
    const user = await pan123Request(token, "/user/info", {method: "GET", fetchImpl});
    nickname = String(user?.Nickname || user?.nickname || user?.UserName || user?.userName || "");
  } catch {}
  return json({ok: true, provider: "123pan", token, nickname, channel: isMail ? "mail" : "passport"}, 200, request, env);
}
async function verifyPan123(request, env, fetchImpl = fetch) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "123 连接校验需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let token, folder;
  try {
    token = pan123Token(request.headers.get("X-Pan123-Token"));
    const rawFolder = request.headers.get("X-Pan123-Folder");
    folder = rawFolder === null ? "Red-Garden-Backup" : headerText(rawFolder).trim().replace(/^\/+|\/+$/g, "");
  } catch (error) { return json({error: error.message}, 400, request, env); }
  try {
    const data = await pan123Request(token, "/file/list/new", {method: "GET", fetchImpl, params: {
      driveId: 0, limit: 100, next: "0", orderBy: "file_id", orderDirection: "desc",
      parentFileId: "0", trashed: "false", SearchData: "", Page: 1,
      OnlyLookAbnormalFile: 0, event: "homeListFile", operateType: 4, inDirectSpace: "false",
    }});
    const items = Array.isArray(data.InfoList) ? data.InfoList : [];
    const folderInfo = await findPan123Folder(token, folder, fetchImpl);
    let nickname = "";
    try {
      const user = await pan123Request(token, "/user/info", {method: "GET", fetchImpl});
      nickname = String(user?.Nickname || user?.nickname || user?.UserName || user?.userName || "");
    } catch {}
    return json({ok: true, provider: "123pan", connected: true, folder,
      folderExists: folderInfo.exists, rootItems: items.length, nickname}, 200, request, env);
  } catch (error) { return json({ok: false, error: error?.message || "123 连接校验失败"}, 422, request, env); }
}
/** Read-only inventory of the configured 123 backup directory. It never
 * creates a folder or writes a file, and is auth-gated like the write route
 * because it exposes the contents of the user's cloud drive. */
async function listPan123Backups(request, env, fetchImpl = fetch) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "123 备份清单需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let token, folder;
  try {
    token = pan123Token(request.headers.get("X-Pan123-Token"));
    const rawFolder = request.headers.get("X-Pan123-Folder");
    folder = rawFolder === null ? "Red-Garden-Backup" : headerText(rawFolder).trim().replace(/^\/+|\/+$/g, "");
  } catch (error) { return json({error: error.message}, 400, request, env); }
  try {
    const {exists, parent} = await findPan123Folder(token, folder, fetchImpl);
    if (!exists) return json({ok: true, provider: "123pan", connected: true, folder, folderExists: false, items: [], fileCount: 0, totalBytes: 0, truncated: false}, 200, request, env);
    const items = [];
    let next = "0", pages = 0;
    while (pages < 10) {
      const data = await pan123Request(token, "/file/list/new", {method: "GET", fetchImpl, params: {
        driveId: 0, limit: 100, next, orderBy: "file_id", orderDirection: "desc",
        parentFileId: String(parent), trashed: "false", SearchData: "", Page: 1,
        OnlyLookAbnormalFile: 0, event: "homeListFile", operateType: 4, inDirectSpace: "false",
      }});
      const list = Array.isArray(data.InfoList) ? data.InfoList : [];
      for (const item of list) {
        if (!item || !item.FileName) continue;
        items.push({
          name: String(item.FileName), type: Number(item.Type) === 1 ? "folder" : "file",
          bytes: Number(item.Size) || 0, etag: String(item.Etag || ""), fileId: String(item.FileId || ""),
          created_at: String(item.CreateTime || item.CreateAt || ""), updated_at: String(item.UpdateTime || item.UpdateAt || ""),
        });
      }
      const cursor = String(data.Next ?? "-1");
      if (!list.length || cursor === "-1" || cursor === "" || cursor === "0" || cursor === next) break;
      next = cursor;
      pages++;
    }
    const files = items.filter(item => item.type === "file");
    return json({ok: true, provider: "123pan", connected: true, folder, folderExists: true,
      items, fileCount: files.length, totalBytes: files.reduce((sum, item) => sum + item.bytes, 0),
      truncated: pages >= 10}, 200, request, env);
  } catch (error) { return json({ok: false, error: error?.message || "123 备份清单读取失败"}, 422, request, env); }
}
// ── 百度网盘原包备份 ──────────────────────────────────────────────────────────
// 百度官方明确不支持上传接口跨域，字节必须经 Worker 中转；123 那套浏览器直连
// 不能复用。AppKey/SecretKey/应用名只从 Worker secret 读取，绝不写进仓库。
const BAIDU_OAUTH_KEY = "system/baidu-backup-oauth.json";
const BAIDU_APP_DIR_KEY = "system/baidu-backup-app.json";
const BAIDU_FILE_API = "https://pan.baidu.com/rest/2.0/xpan/file";
const BAIDU_UPLOAD_API = "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2";
const BAIDU_TOKEN_API = "https://openapi.baidu.com/oauth/2.0/token";
const BAIDU_AUTHORIZE_API = "https://openapi.baidu.com/oauth/2.0/authorize";
const BAIDU_BLOCK_SIZE = 4 * 1024 * 1024;
function baiduConfig(env) {
  // 百度个人应用只给网盘读权限，上传要企业资质。优先用「已经具备上传权限的客户端参数」
  // （OpenList 等开源工具公开的 OOB 参数，存为 secret），原应用凭据保留为可回退配置。
  const appKey = String(env.BAIDU_UPLOAD_APP_KEY || env.BAIDU_APP_KEY || "").trim();
  const secretKey = String(env.BAIDU_UPLOAD_APP_SECRET || env.BAIDU_SECRET_KEY || "").trim();
  const appName = String(env.BAIDU_APP_NAME || "").trim();
  // 应用名不再是必填项：没配时用授权后的令牌列 /apps 自动认领目录，
  // 少一个必须去控制台抄的字段，也避免抄错大小写导致 403。
  return {appKey, secretKey, appName, configured: Boolean(appKey && secretKey)};
}
function baiduNeedConfig() { throw problem(503, "百度网盘尚未配置：请在 Worker 设置 BAIDU_APP_KEY / BAIDU_SECRET_KEY"); }
async function baiduReadToken(env) {
  const object = await env.ASSETS.get(BAIDU_OAUTH_KEY);
  return object ? JSON.parse(await object.text()) : null;
}
async function baiduWriteToken(env, token) {
  await env.ASSETS.put(BAIDU_OAUTH_KEY, JSON.stringify(token), {httpMetadata: {contentType: "application/json"}});
}
async function baiduFetch(url, options, fetchImpl, timeoutMs = 45000) {
  const response = await fetchImpl(url, {...options, signal: AbortSignal.timeout(timeoutMs)});
  return response;
}
async function baiduResponseJson(response, label) {
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { throw problem(502, `${label} 返回非 JSON：${text.slice(0, 160)}`); }
  const errno = Number(data.errno ?? data.error_code ?? 0);
  if (!response.ok || errno !== 0) {
    // 3 = Unsupported open api：实测最常见原因是 access_token 放进了表单体，
    // 百度写接口只从 URL 查询串读取；给出可定位的中文提示。
    if (errno === 3) throw problem(403, `${label}被百度拒绝（error 3 Unsupported open api）：接口不支持或 access_token 放错了位置（百度写接口只认 URL 查询参数）。`);
    if (errno === -9 || errno === 31066 || errno === 31063) throw problem(404, `${label}失败：网盘目录不存在（${errno}）`);
    throw problem(502, `${label}失败（${errno || response.status}）：${String(data.error_msg || data.error_description || data.error || "").slice(0, 300)}`);
  }
  return data;
}
async function baiduAccessToken(env, fetchImpl, forceRefresh = false) {
  const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
  let token = await baiduReadToken(env);
  if (!token?.access_token) throw problem(401, "尚未授权百度网盘，请先完成授权并回填授权码");
  if (!forceRefresh && Number(token.expires_at) > Date.now() + 5 * 60 * 1000) return token.access_token;
  if (!token.refresh_token) throw problem(401, "百度授权已过期，请重新授权");
  const query = new URLSearchParams({grant_type: "refresh_token", refresh_token: token.refresh_token, client_id: config.appKey, client_secret: config.secretKey});
  let data;
  try { data = await baiduResponseJson(await baiduFetch(`${BAIDU_TOKEN_API}?${query}`, {method: "GET"}, fetchImpl), "百度令牌刷新"); }
  catch (error) { throw problem(401, `百度授权已过期，请重新授权（${error.message}）`); }
  if (!data.access_token) throw problem(401, "百度令牌刷新未返回 access_token，请重新授权");
  token = {...token, access_token: data.access_token, refresh_token: data.refresh_token || token.refresh_token, expires_at: Date.now() + (Number(data.expires_in) || 30 * 86400) * 1000, updated_at: new Date().toISOString()};
  await baiduWriteToken(env, token);
  return token.access_token;
}
function baiduBackupFolder(request) {
  const raw = request.headers.get("X-Baidu-Folder");
  return (raw === null ? "Red-Garden-Backup" : headerText(raw).trim()).replace(/^\/+|\/+$/g, "").slice(0, 120) || "Red-Garden-Backup";
}
// 第三方应用只能写 /apps/<应用名>/。应用名没配成变量时，用令牌列一次 /apps
// 自动认领；结果缓存在 R2，后续请求不再重复列目录。
async function baiduResolveAppName(env, accessToken, fetchImpl) {
  const config = baiduConfig(env);
  if (config.appName) return config.appName;
  const cached = await env.ASSETS.get(BAIDU_APP_DIR_KEY);
  if (cached) {
    try { const saved = JSON.parse(await cached.text()); if (saved?.appName) return String(saved.appName); } catch {}
  }
  const data = await baiduListPage("/apps", 0, accessToken, fetchImpl);
  const dirs = (await baiduPageItems(data)).filter(item => item && Number(item.isdir) === 1);
  const names = dirs.map(item => String(item.server_filename || String(item.path || "").split("/").pop() || "").trim()).filter(Boolean);
  if (!names.length) throw problem(502, "百度网盘 /apps 下没有应用目录：请先在 openapi.baidu.com 创建应用并完成一次授权，或在 Worker 变量 BAIDU_APP_NAME 指定应用名");
  if (names.length > 1) throw problem(409, `百度网盘下有多个应用目录（${names.join("、")}），请在 Worker 变量 BAIDU_APP_NAME 指定要用的那个`);
  const appName = names[0];
  await env.ASSETS.put(BAIDU_APP_DIR_KEY, JSON.stringify({appName, resolved_at: new Date().toISOString()}), {httpMetadata: {contentType: "application/json"}});
  return appName;
}
async function baiduRemoteDir(env, request, accessToken, fetchImpl, folderOverride = "") {
  const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
  const appName = await baiduResolveAppName(env, accessToken, fetchImpl);
  if (/[\/\\]/.test(appName)) throw problem(500, "BAIDU_APP_NAME 不能包含斜杠");
  // 前端把设置里的备份目录放在 JSON 体里（body.folder），以前只读 X-Baidu-Folder 头，
  // 于是自定义目录被静默忽略、原包全落回默认目录。两处都认，体里的优先。
  const explicit = String(folderOverride || "").trim().replace(/^\/+|\/+$/g, "");
  const folder = explicit || baiduBackupFolder(request);
  if (/[\/\\]/.test(folder)) throw problem(400, "备份目录不能包含斜杠");
  return `/apps/${appName}/${folder.slice(0, 120)}`;
}
// 百度 precreate 带 autoinit=1，create 文件时会自动把整条目录链建出来。
// 实测逐级 mkdir 是纯浪费：每传一个原包多打 6 次请求、约 2.4 秒（每次 RTT 200~450ms）。
// 保留这个空实现只为兼容调用点，首次连接脚本（baidu-connect.mjs）仍会主动建正式目录。
async function baiduEnsureDir() {}
// 百度目录接口每页最多 1000 条；库里有两千多个原包，只查第一页会在恢复时
// 漏判已上传文件并重复上传。这里按 start 游标翻页，命中即停。
async function baiduListPage(dir, start, accessToken, fetchImpl) {
  const query = new URLSearchParams({method: "list", access_token: accessToken, dir, start: String(start), limit: "1000", order: "name", desc: "0", web: "0"});
  return baiduResponseJson(await baiduFetch(`${BAIDU_FILE_API}?${query}`, {method: "GET", headers: {"User-Agent": "pan.baidu.com"}}, fetchImpl), "百度目录查询");
}
async function baiduPageItems(data) { return Array.isArray(data.list) ? data.list : []; }
// 备份目录的清单整份存进 R2（system/baidu-index-v1.json），不再只活在 isolate 内存里。
// 以前索引只是 isolate 内的 2 分钟缓存：isolate 一被回收，新请求就得重新翻 2~3 页；
// 目录里几千个原包时每页 200~450ms、响应体几百 KB 还要 Worker 解析，逐条主题叠起来
// 就是十几秒的固定等待，而且每多一次上游调用就多一次「偶发 502 / 限流把整条主题判
// 失败」的机会。现在整个目录只翻一次就落盘，之后每条原包上传前只比对这一份记录：
// 命中直接复用（零百度请求），没有就 precreate 上传；上传成功再把新文件追加进去。
const BAIDU_INDEX_KEY = "system/baidu-index-v1.json";
const BAIDU_INDEX_SCHEMA = 1;
// 清单里每条都记 size + 上传时算好的 sha256，比对的是内容而不是名字：
// 同名同大小但内容不同（重新导出的同名主题）不会被误判成「已备份」。
// 百度 list 只回它自己的「秒传码」（md5 字段，可能含非 hex 字符，不等于文件 MD5），
// 拿不到标准 SHA-256；所以内容依据用我们自己入库时算的那一份。
// 清单不需要过期：这些文件都是本应用自己传上去的，不会自己消失。只有两种情况重翻：
// 这个目录还没有清单（第一次）、以及每天最多核对一次（应对在百度 App 里手动删过
// 这类意外），一次 3 页，一天一次可以忽略。
const BAIDU_INDEX_FRESH_MS = 24 * 60 * 60 * 1000;
// 万一百度目录接口连续几天都翻不了，清单会一直停在旧状态；条目超过这么久没被真实
// 目录确认过，就不再凭它判「已存在」，交给 precreate 去问百度。
const BAIDU_INDEX_TRUST_MS = 3 * 24 * 60 * 60 * 1000;
// 单目录条目上限与整份清单体积上限：2400 个原包约 190 KB，离上限还很远；
// 真超了只丢最旧的条目，后果是最多发一次 precreate，不会误判。
const BAIDU_INDEX_MAX_FILES = 20000;
const BAIDU_INDEX_MAX_BYTES = 1200 * 1024;
// 同一次请求里可能连续查同一个目录（check → begin），两秒内复用刚读到的那份。
// 用 WeakMap 按 env 隔离，避免测试里不同 env 互相污染。
const BAIDU_INDEX_MEMO_MS = 2000;
const baiduIndexMemo = new WeakMap();
function parseBaiduIndex(text) {
  const data = {version: BAIDU_INDEX_SCHEMA, dirs: {}};
  let raw = null;
  try { raw = JSON.parse(text); } catch { return data; }
  const dirs = raw?.dirs;
  if (!dirs || typeof dirs !== "object") return data;
  for (const [dir, entry] of Object.entries(dirs)) {
    if (!entry || typeof entry !== "object" || !entry.files || typeof entry.files !== "object") continue;
    const files = {};
    for (const [name, item] of Object.entries(entry.files)) {
      const size = Number(item?.size);
      if (!name || !Number.isFinite(size)) continue;
      files[name] = {size, fs_id: String(item.fs_id || ""), at: Number(item.at) || 0,
        sha: /^[a-f0-9]{64}$/.test(String(item.sha || "")) ? String(item.sha) : ""};
    }
    data.dirs[dir] = {refreshed_at: Number(entry.refreshed_at) || 0, truncated: Boolean(entry.truncated), files};
  }
  return data;
}
async function loadBaiduIndex(env, {fresh = false} = {}) {
  const memo = baiduIndexMemo.get(env);
  if (!fresh && memo && Date.now() - memo.at < BAIDU_INDEX_MEMO_MS) return memo;
  let data = {version: BAIDU_INDEX_SCHEMA, dirs: {}}, etag = null;
  try {
    const object = await env.ASSETS.get(BAIDU_INDEX_KEY);
    if (object) { etag = object.etag || null; data = parseBaiduIndex(await object.text()); }
  } catch {}
  const saved = {at: Date.now(), data, etag};
  baiduIndexMemo.set(env, saved);
  return saved;
}
function trimBaiduIndex(data) {
  for (const entry of Object.values(data.dirs)) {
    const names = Object.keys(entry.files);
    if (names.length <= BAIDU_INDEX_MAX_FILES) continue;
    names.sort((a, b) => Number(entry.files[b]?.at || 0) - Number(entry.files[a]?.at || 0));
    const kept = {};
    for (const name of names.slice(0, BAIDU_INDEX_MAX_FILES)) kept[name] = entry.files[name];
    entry.files = kept; entry.truncated = true;
  }
  let text = JSON.stringify(data);
  while (text.length > BAIDU_INDEX_MAX_BYTES) {
    // 整份过大时一次丢掉最旧的 1/8，比逐条重排快得多。
    const flat = [];
    for (const [dir, entry] of Object.entries(data.dirs))
      for (const [name, item] of Object.entries(entry.files)) flat.push({dir, name, at: Number(item.at) || 0});
    if (flat.length < 64) break;
    flat.sort((a, b) => a.at - b.at);
    for (const item of flat.slice(0, Math.ceil(flat.length / 8))) {
      delete data.dirs[item.dir].files[item.name];
      data.dirs[item.dir].truncated = true;
    }
    text = JSON.stringify(data);
  }
}
// 清单会有多端同时改（一批主题并发写回、两台设备同时备份）：和共享库索引一样
// 走 ETag 乐观锁 + 递增退避，撞车就重读再合并，绝不用「先读后盲写」覆盖别人的条目。
async function saveBaiduIndex(env, change) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const memo = await loadBaiduIndex(env, {fresh: attempt > 0});
    const next = {version: BAIDU_INDEX_SCHEMA, dirs: {}};
    for (const [dir, entry] of Object.entries(memo.data.dirs)) next.dirs[dir] = entry;
    if (!change(next)) return memo.data;
    trimBaiduIndex(next);
    const saved = await env.ASSETS.put(BAIDU_INDEX_KEY, JSON.stringify(next),
      {onlyIf: memo.etag ? {etagMatches: memo.etag} : {etagDoesNotMatch: "*"}, httpMetadata: {contentType: "application/json"}});
    if (saved !== null) { baiduIndexMemo.set(env, {at: Date.now(), data: next, etag: saved?.etag || null}); return next; }
    await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1) + Math.floor(Math.random() * 20)));
  }
  // 清单写不进去不影响上传本身（下次上传会重新翻一次目录），只是这一批多用点上游调用。
  return null;
}
// 真翻一次目录并把结果落盘。翻页期间刚传进去的文件（at 比这次翻页起点新）会保留，
// 避免「自己刚传的却看不见」。onItem 供「查看备份清单」顺带复用同一趟翻页。
async function baiduIndexRefresh(env, dir, accessToken, fetchImpl, {onItem} = {}) {
  const startedAt = Date.now(), listed = {};
  let truncated = false, failed = null;
  let start = 0;
  for (let page = 0; page < 20; page++) {
    let data;
    try { data = await baiduListPage(dir, start, accessToken, fetchImpl); }
    catch (error) {
      // 目录还没建（首次备份）时百度回 -9/31066，等价于「目录是空的」。
      if (/-9|31066|31063|不存在/.test(error?.message || "")) break;
      failed = error; break;
    }
    const list = await baiduPageItems(data);
    if (onItem) for (const item of list) onItem(item);
    for (const item of list) {
      if (!item || Number(item.isdir) !== 0) continue;
      const name = String(item.server_filename || String(item.path || "").split("/").pop() || "");
      if (name) listed[name] = {size: Number(item.size) || 0, fs_id: String(item.fs_id || ""), at: startedAt};
    }
    if (!list.length || !data?.has_more) break;
    if (page === 19) truncated = true;
    start += list.length;
  }
  // 一页都没读到才算失败；读到一半就用半份清单，但标记 truncated。
  if (failed && !Object.keys(listed).length) throw failed;
  if (failed) truncated = true;
  const saved = await saveBaiduIndex(env, next => {
    const entry = next.dirs[dir] || {refreshed_at: 0, truncated: false, files: {}};
    const keep = {};
    for (const [name, item] of Object.entries(entry.files || {})) if (Number(item.at) > startedAt) keep[name] = item;
    // 百度目录不带 SHA-256，但旧清单里记着：同名同大小就沿用它，
    // 别把「按内容比对」的依据翻一次目录就丢了。
    for (const [name, item] of Object.entries(listed)) {
      const previous = entry.files?.[name];
      if (previous?.sha && Number(previous.size) === Number(item.size)) item.sha = previous.sha;
    }
    next.dirs[dir] = {refreshed_at: startedAt, truncated, files: {...keep, ...listed}};
    return true;
  });
  return saved?.dirs?.[dir] || {refreshed_at: startedAt, truncated, files: listed};
}
// 上传/创建成功后把自己写进清单，紧接着的重复查询不必再回头问百度。
// sha256 就是这次上传内容的校验值：以后同名同大小还要再看一眼 sha 才敢复用。
async function baiduRememberFile(env, dir, name, item) {
  if (!dir || !name) return;
  const at = Date.now(), sha = String(item?.sha256 || "").toLowerCase();
  const entry = {size: Number(item?.size) || 0, fs_id: String(item?.fs_id || ""), at,
    sha: /^[a-f0-9]{64}$/.test(sha) ? sha : ""};
  await saveBaiduIndex(env, next => {
    const current = next.dirs[dir] || {refreshed_at: 0, truncated: false, files: {}};
    next.dirs[dir] = {...current, files: {...current.files, [name]: entry}};
    return true;
  });
}
function baiduIndexEntry(dir, name, found) {
  return found ? {path: `${dir}/${name}`, server_filename: name, isdir: 0, size: found.size, fs_id: found.fs_id, sha256: found.sha || ""} : null;
}
// 查重：只比对 R2 里那份清单。清单缺失或超过一天才翻一次目录，之后不论多少条主题
// 都直接用这份记录。判定依据是「同名 + 同大小 + 同 sha256」；清单里没记 sha 的
// 旧条目退回按大小比（与改造前一致）。
async function baiduFindFile(env, dir, name, accessToken, fetchImpl, {size = 0, sha256 = ""} = {}) {
  const memo = await loadBaiduIndex(env);
  let entry = memo.data.dirs[dir];
  if (!entry || Date.now() - Number(entry.refreshed_at || 0) > BAIDU_INDEX_FRESH_MS) {
    try { entry = await baiduIndexRefresh(env, dir, accessToken, fetchImpl); }
    catch (error) { if (!entry) throw error; }
  }
  const found = entry?.files?.[name];
  if (!found) return null;
  if (size && Number(found.size) !== Number(size)) return null;
  // 同名同大小但 sha 对不上：内容不是这一份，不能当成「已备份」。
  const wanted = String(sha256 || "").toLowerCase();
  if (/^[a-f0-9]{64}$/.test(wanted) && found.sha && found.sha !== wanted) return null;
  if (Date.now() - Number(found.at || 0) > BAIDU_INDEX_TRUST_MS) return null;
  return baiduIndexEntry(dir, name, found);
}
// 不管大小、也不管内容：只回答「这个名字在网盘里占着没有」，用来判断要不要改名。
async function baiduFileExists(env, dir, name, accessToken, fetchImpl) {
  const memo = await loadBaiduIndex(env);
  let entry = memo.data.dirs[dir];
  if (!entry || Date.now() - Number(entry.refreshed_at || 0) > BAIDU_INDEX_FRESH_MS) {
    try { entry = await baiduIndexRefresh(env, dir, accessToken, fetchImpl); }
    catch (error) { if (!entry) throw error; }
  }
  const found = entry?.files?.[name];
  if (!found) return null;
  if (Date.now() - Number(found.at || 0) > BAIDU_INDEX_TRUST_MS) return null;
  return baiduIndexEntry(dir, name, found);
}
// 「文件已存在」这类冲突必须按真实目录核对：清单可能是上传之前翻的，直接查清单
// 会得到「没有这个文件」，于是把一次本已成功的上传判成失败。
async function baiduFindFileFresh(env, dir, name, accessToken, fetchImpl) {
  const entry = await baiduIndexRefresh(env, dir, accessToken, fetchImpl);
  return baiduIndexEntry(dir, name, entry?.files?.[name]);
}
function baiduForm(fields) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== null) body.set(key, String(value));
  return body;
}
async function baiduSaveResult(env, source, result, error, md5) {
  if (!source) return null;
  return mutateLibraryIndex(env, async data => {
    // 只按稳定的 kind+id 定位当前版本。旧实现还要求 original_url 与写回前读到的
    // source 完全一致：并发批次里记录被别的写操作换过版本（或原包从 R2 迁到网盘），
    // 这里就返回 null → 前端拿到 409「记录已变更」→ 明明上传成功却显示未备份。
    const index = data.records.findIndex(item => item.kind === "theme" && String(item.id) === String(source.id));
    if (index < 0) return null;
    const current = data.records[index];
    // 已经备份成功时，任何补记/重试都不能把已写入的 key 抹掉。
    const saved = result && result.ok ? result : current.original_baidu?.key ? current.original_baidu : null;
    const updated = {...current, original_md5: md5 || current.original_md5 || "", original_baidu: saved,
      original_baidu_error: saved ? "" : error || "", updated_at: new Date().toISOString()};
    delete updated.record_sha256;
    const bytes = new TextEncoder().encode(JSON.stringify(updated)), sha = await digestHex(bytes);
    await env.ASSETS.put("records/" + sha + ".json", bytes, {httpMetadata: {contentType: "application/json"}});
    updated.record_sha256 = sha; data.records[index] = updated; return updated;
  });
}
function baiduWriteRoute(request, env, label) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: `${label}需要 SYNC_WRITE_TOKEN`}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  return null;
}
// 原包上传拆成 begin / part / finish 三步。整包一次性 POST 给 Worker 时，Worker 要
// 同时持有整包字节与分片 Blob 副本，40MB+ 原包很容易撞上 Workers 的内存上限——平台
// 直接返回一条没有正文的 503，前端只能显示「百度上传失败（HTTP 503）」；而且浏览器 →
// Cloudflare → 百度两段串行，速度被最长的一段拖住。拆成 4MB 分片后每段都是独立请求，
// 双段同时 4 路并行，既不会撑爆内存，也快得多。
async function baiduPrecreateUpload(env, request, {name, size, md5, sha256, blocks, folder}, fetchImpl) {
  let accessToken = await baiduAccessToken(env, fetchImpl);
  const dir = await baiduRemoteDir(env, request, accessToken, fetchImpl, folder), path = `${dir}/${name}`;
  await baiduEnsureDir(dir, accessToken, fetchImpl);
  const digest = String(sha256 || "").toLowerCase();
  // 比对内容而不是名字：同名 + 同大小 + 同 sha256 才算「已经备份过」。
  // 命中时一个百度请求都不发。
  const found = await baiduFindFile(env, dir, name, accessToken, fetchImpl, {size, sha256: digest});
  if (found && Number(found.size) === size) return {reused: true, accessToken, dir, path: found.path, item: found};
  // 同名但内容不同（重新导出的同名主题）：绝不覆盖网盘里已有的原包，
  // 换成带 MD5 短码的名字；这个新名字若也已是同一份内容，同样直接复用。
  let target = name;
  if (await baiduFileExists(env, dir, name, accessToken, fetchImpl)) target = `${name.replace(/\.red$/i, "")}-${md5.slice(0, 8)}.red`;
  const targetPath = `${dir}/${target}`;
  if (target !== name) {
    const alt = await baiduFindFile(env, dir, target, accessToken, fetchImpl, {size, sha256: digest});
    if (alt && Number(alt.size) === size) return {reused: true, accessToken, dir, path: alt.path, item: alt};
  }
  const fields = {path: targetPath, size: String(size), isdir: "0", block_list: JSON.stringify(blocks), rtype: "2",
    autoinit: "1", "content-md5": md5, local_ctime: Math.floor(Date.now() / 1000), local_mtime: Math.floor(Date.now() / 1000)};
  const precreateUrl = token => `${BAIDU_FILE_API}?${new URLSearchParams({method: "precreate", access_token: token})}`;
  const post = token => baiduFetch(precreateUrl(token), {method: "POST", headers: {"User-Agent": "pan.baidu.com", "Content-Type": "application/x-www-form-urlencoded"}, body: baiduForm(fields)}, fetchImpl)
    .then(response => baiduResponseJson(response, "百度预上传"));
  let precreate;
  try {
    precreate = await post(accessToken);
  } catch (error) {
    // 令牌在长批次中途过期时，上游会回 401/31034；刷新一次再试，避免整批误停。
    if (!/401|31034|过期|expired/i.test(error.message)) throw error;
    accessToken = await baiduAccessToken(env, fetchImpl, true);
    precreate = await post(accessToken);
  }
  const uploadid = String(precreate.uploadid || "");
  if (!uploadid) throw problem(502, "百度预上传未返回 uploadid");
  return {reused: false, accessToken, dir, path: targetPath, uploadid, returnType: Number(precreate.return_type) || 0};
}
async function baiduUploadChunk({accessToken, path, name, uploadid, partseq, bytes, fetchImpl}) {
  const query = new URLSearchParams({method: "upload", access_token: accessToken, type: "tmpfile", path, uploadid, partseq: String(partseq)});
  const label = `百度分片上传 ${partseq + 1}`;
  let lastError = null;
  // 分片是独立请求，百度在高峰期会回 503/429/408；重试一片比整包重传便宜得多。
  for (let attempt = 0; attempt < 3; attempt++) {
    let response, text;
    try {
      const form = new FormData();
      form.set("file", new Blob([bytes], {type: "application/octet-stream"}), name);
      response = await baiduFetch(`${BAIDU_UPLOAD_API}?${query}`, {method: "POST", headers: {"User-Agent": "pan.baidu.com"}, body: form}, fetchImpl, 60000);
      text = await response.text();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1) + Math.random() * 200));
      continue;
    }
    let data = null;
    try { data = JSON.parse(text); } catch {}
    const errno = Number(data?.errno ?? data?.error_code ?? 0);
    if (response.ok && data && errno === 0) return data;
    lastError = problem(502, `${label}失败（${errno || response.status}）：${String(data?.error_msg || data?.error_description || text.slice(0, 160))}`);
    // 只有平台/网盘侧的瞬时故障才值得重试；业务错误（参数、权限、目录）重试无用。
    if (!(response.status >= 500 || response.status === 429 || response.status === 408 || errno === -1 || errno === -3)) throw lastError;
    await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1) + Math.random() * 200));
  }
  throw lastError || problem(502, `${label}失败`);
}
async function baiduCreateFile({accessToken, path, size, uploadid, blocks, fetchImpl}) {
  const fields = {path, size: String(size), isdir: "0", block_list: JSON.stringify(blocks), uploadid, rtype: "2",
    local_ctime: Math.floor(Date.now() / 1000), local_mtime: Math.floor(Date.now() / 1000), mode: "3"};
  const query = new URLSearchParams({method: "create", access_token: accessToken});
  return baiduResponseJson(await baiduFetch(`${BAIDU_FILE_API}?${query}`, {method: "POST", headers: {"User-Agent": "pan.baidu.com", "Content-Type": "application/x-www-form-urlencoded"}, body: baiduForm(fields)}, fetchImpl), "百度创建文件");
}
// create 是幂等的（同一 uploadid + rtype=2 不会覆盖同名文件），但「重发一次」可能
// 收到「文件已存在」：那说明上一次其实建成了、只是响应丢了。这时查一次目录，
// 大小对得上就当成功，别让用户因为一条丢掉的响应重传几十 MB。
async function baiduCreateFileIdempotent(env, {accessToken, path, size, sha256, uploadid, blocks, fetchImpl}) {
  const dir = path.slice(0, path.lastIndexOf("/")) || "/apps";
  const name = path.split("/").pop() || "";
  try {
    const created = await baiduCreateFile({accessToken, path, size, uploadid, blocks, fetchImpl});
    // 新文件立刻进 R2 清单（含内容 SHA256）：同批后续的查重和下一台设备都不用再翻目录。
    await baiduRememberFile(env, dir, name, {size, sha256, fs_id: String(created?.fs_id || "")});
    return created;
  } catch (error) {
    if (!/已存在|31061|31062|31358|conflict/i.test(error?.message || "")) throw error;
    const found = await baiduFindFileFresh(env, dir, name, accessToken, fetchImpl);
    if (found && Number(found.size) === Number(size)) {
      // 救回来的这份就是本次上传的内容（同 uploadid、同 rtype=2 才可能撞「已存在」），
      // 顺手把 sha 记进清单，下次查重不用再问百度。
      await baiduRememberFile(env, dir, name, {size, sha256, fs_id: String(found.fs_id || "")});
      return {path: String(found.path || path), fs_id: String(found.fs_id || ""), recovered: true};
    }
    throw error;
  }
}
async function baiduRoutes(request, env, url, fetchImpl) {
  const path = url.pathname, method = request.method;
  if (path === "/api/backup/baidu/config" && method === "GET") {
    const denied = baiduWriteRoute(request, env, "百度备份配置"); if (denied) return denied;
    const config = baiduConfig(env);
    return json({ok: true, provider: "baidu", configured: config.configured, appName: config.appName,
      appKeyMasked: config.appKey ? `${config.appKey.slice(0, 4)}…${config.appKey.slice(-4)}` : "", redirectUri: "oob"}, 200, request, env);
  }
  if (path === "/api/backup/baidu/authorize" && method === "GET") {
    const denied = baiduWriteRoute(request, env, "百度授权"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    const query = new URLSearchParams({response_type: "code", client_id: config.appKey, redirect_uri: "oob", scope: "basic netdisk", display: "page", state: crypto.randomUUID().slice(0, 8)});
    return json({ok: true, url: `${BAIDU_AUTHORIZE_API}?${query}`}, 200, request, env);
  }
  if (path === "/api/backup/baidu/token" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度授权"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    let payload; try { payload = await request.json(); } catch { throw problem(400, "授权请求不是有效 JSON"); }
    const code = String(payload?.code || "").trim();
    if (!code || code.length > 512) return json({error: "缺少授权码"}, 400, request, env);
    const query = new URLSearchParams({grant_type: "authorization_code", code, client_id: config.appKey, client_secret: config.secretKey, redirect_uri: "oob"});
    const data = await baiduResponseJson(await baiduFetch(`${BAIDU_TOKEN_API}?${query}`, {method: "GET"}, fetchImpl), "百度授权码兑换");
    if (!data.access_token) throw problem(502, "百度未返回 access_token");
    const token = {access_token: data.access_token, refresh_token: data.refresh_token || "", expires_at: Date.now() + (Number(data.expires_in) || 30 * 86400) * 1000,
      name: String(data.baidu_user_name || ""), scope: String(data.scope || ""), updated_at: new Date().toISOString()};
    await baiduWriteToken(env, token);
    return json({ok: true, connected: true, name: token.name, expires_at: token.expires_at}, 200, request, env);
  }
  if (path === "/api/backup/baidu/status" && method === "GET") {
    const denied = baiduWriteRoute(request, env, "百度备份状态"); if (denied) return denied;
    const config = baiduConfig(env), token = await baiduReadToken(env);
    return json({ok: true, provider: "baidu", configured: config.configured, appName: config.appName,
      connected: Boolean(token?.access_token), name: token?.name || "", expires_at: Number(token?.expires_at) || 0,
      expired: Boolean(token?.expires_at && Number(token.expires_at) <= Date.now())}, 200, request, env);
  }
  if (path === "/api/backup/baidu/disconnect" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "断开百度网盘"); if (denied) return denied;
    await env.ASSETS.delete(BAIDU_OAUTH_KEY);
    return json({ok: true, connected: false}, 200, request, env);
  }
  if (path === "/api/backup/baidu/list" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度备份清单"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    const accessToken = await baiduAccessToken(env, fetchImpl);
    const dir = await baiduRemoteDir(env, request, accessToken, fetchImpl);
    await baiduEnsureDir(dir, accessToken, fetchImpl);
    const raw = [];
    // 这一趟翻页顺带把整份目录写进 R2 索引：用户点过一次「查看备份清单」之后，
    // 同目录的原包上传就完全不用再翻目录了。
    const listed = await baiduIndexRefresh(env, dir, accessToken, fetchImpl, {onItem: item => raw.push(item)});
    const truncated = Boolean(listed?.truncated);
    const items = raw.map(item => ({name: String(item.server_filename || String(item.path || "").split("/").pop() || ""),
      type: Number(item.isdir) === 1 ? "folder" : "file", bytes: Number(item.size) || 0,
      fs_id: String(item.fs_id || ""), etag: String(item.md5 || ""),
      created_at: String(item.ctime || ""), updated_at: String(item.mtime || "")})).filter(item => item.name);
    const files = items.filter(item => item.type === "file");
    return json({ok: true, provider: "baidu", connected: true, folder: baiduBackupFolder(request), folderExists: true,
      appName: config.appName, items, fileCount: files.length, totalBytes: files.reduce((sum, item) => sum + item.bytes, 0),
      truncated}, 200, request, env);
  }
  if (path === "/api/backup/baidu/check" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度备份查询"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    let payload; try { payload = await request.json(); } catch { throw problem(400, "查询请求不是有效 JSON"); }
    const name = String(payload?.name || "").trim();
    if (!name || /[\/\\]/.test(name)) return json({error: "文件名无效"}, 400, request, env);
    const accessToken = await baiduAccessToken(env, fetchImpl);
    const dir = await baiduRemoteDir(env, request, accessToken, fetchImpl, String(payload?.folder || ""));
    await baiduEnsureDir(dir, accessToken, fetchImpl);
    const found = await baiduFileExists(env, dir, name, accessToken, fetchImpl);
    const expected = Number(payload?.size) || 0, expectedSha = String(payload?.sha256 || "").toLowerCase();
    // 同名同大小但内容不同（重新导出的同名主题）不能算「已备份」，前端会改名再传；
    // 旧条目没记 sha 时只能按大小判，与改造前一致。
    const sizeOk = Boolean(found && (!expected || Number(found.size) === expected));
    const shaOk = Boolean(!expectedSha || !found?.sha256 || found.sha256 === expectedSha);
    return json({ok: true, path: `${dir}/${name}`, exists: Boolean(found),
      matches: Boolean(sizeOk && shaOk),
      item: found ? {path: found.path, fs_id: String(found.fs_id || ""), size: Number(found.size) || 0, md5: String(found.md5 || ""), sha256: found.sha256 || ""} : null}, 200, request, env);
  }
  if (path === "/api/backup/baidu/begin" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度原包备份"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    let payload; try { payload = await request.json(); } catch { return json({error: "上传参数不是有效 JSON"}, 400, request, env); }
    const name = String(payload?.name || "").trim(), size = Number(payload?.size);
    const md5 = String(payload?.md5 || "").toLowerCase();
    const blocks = Array.isArray(payload?.blocks) ? payload.blocks.map(item => String(item).toLowerCase()) : [];
    if (!name || /[\/\\]/.test(name)) return json({error: "文件名无效"}, 400, request, env);
    if (!/^[a-f0-9]{32}$/.test(md5)) return json({error: "缺少有效的 MD5 校验值"}, 400, request, env);
    const parts = Math.max(1, Math.ceil(size / BAIDU_BLOCK_SIZE));
    if (!size || blocks.length !== parts || !blocks.every(item => /^[a-f0-9]{32}$/.test(item))) return json({error: `分片校验值数量应为 ${parts}`}, 400, request, env);
    const folder = String(payload?.folder || "").trim();
    // sha256 可选（老客户端不发）：有它就按内容比对，没有就退回按名字+大小比。
    const sha256 = String(payload?.sha256 || "").toLowerCase();
    const prepared = await baiduPrecreateUpload(env, request, {name, size, md5, sha256, blocks, folder}, fetchImpl);
    if (prepared.reused) return json({ok: true, provider: "baidu", reused: true, key: prepared.path, path: prepared.path,
      fs_id: String(prepared.item?.fs_id || ""), bytes: size, md5, uploadid: "", parts: 0, return_type: 0}, 200, request, env);
    return json({ok: true, provider: "baidu", reused: false, key: prepared.path, path: prepared.path, bytes: size, md5,
      uploadid: prepared.uploadid, return_type: prepared.returnType, parts: prepared.returnType === 2 ? 0 : parts}, 200, request, env);
  }
  if (path === "/api/backup/baidu/part" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度原包备份"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    const uploadid = headerText(request.headers.get("X-Baidu-Uploadid")).trim();
    const remotePath = headerText(request.headers.get("X-Baidu-Path")).trim();
    const name = headerText(request.headers.get("X-Baidu-Filename")).trim() || remotePath.split("/").pop() || "part";
    const partseq = Number(request.headers.get("X-Baidu-Partseq"));
    if (!uploadid || !remotePath.startsWith("/apps/") || !Number.isInteger(partseq) || partseq < 0) return json({error: "分片参数无效"}, 400, request, env);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length) return json({error: "分片内容为空"}, 400, request, env);
    if (bytes.length > BAIDU_BLOCK_SIZE) return json({error: "分片超过 4 MB 上限"}, 400, request, env);
    const accessToken = await baiduAccessToken(env, fetchImpl);
    const uploaded = await baiduUploadChunk({accessToken, path: remotePath, name, uploadid, partseq, bytes, fetchImpl});
    return json({ok: true, partseq, bytes: bytes.length, md5: String(uploaded.md5 || "")}, 200, request, env);
  }
  if (path === "/api/backup/baidu/finish" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度原包备份"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    let payload; try { payload = await request.json(); } catch { return json({error: "上传参数不是有效 JSON"}, 400, request, env); }
    const size = Number(payload?.size), uploadid = String(payload?.uploadid || ""), remotePath = String(payload?.path || "");
    const sha256 = String(payload?.sha256 || "").toLowerCase();
    const blocks = Array.isArray(payload?.blocks) ? payload.blocks.map(item => String(item).toLowerCase()) : [];
    if (!size || !uploadid || !remotePath.startsWith("/apps/")) return json({error: "上传会话参数无效"}, 400, request, env);
    if (blocks.length !== Math.max(1, Math.ceil(size / BAIDU_BLOCK_SIZE)) || !blocks.every(item => /^[a-f0-9]{32}$/.test(item))) return json({error: "分片校验值数量不匹配"}, 400, request, env);
    const accessToken = await baiduAccessToken(env, fetchImpl);
    const created = await baiduCreateFileIdempotent(env, {accessToken, path: remotePath, size, sha256, uploadid, blocks, fetchImpl});
    return json({ok: true, provider: "baidu", key: String(created.path || remotePath), path: String(created.path || remotePath),
      fs_id: String(created.fs_id || ""), bytes: size, sha256, reused: false, verified: Boolean(created.fs_id)}, 200, request, env);
  }
  if (path === "/api/backup/baidu/upload" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度原包备份"); if (denied) return denied;
    const config = baiduConfig(env); if (!config.configured) baiduNeedConfig();
    const name = headerText(request.headers.get("X-Baidu-Filename")).trim();
    const size = Number(request.headers.get("X-Baidu-Size"));
    const md5 = String(request.headers.get("X-Baidu-MD5") || "").toLowerCase();
    const sha256 = String(request.headers.get("X-Baidu-SHA256") || "").toLowerCase();
    let blocks = [];
    try { blocks = JSON.parse(request.headers.get("X-Baidu-Blocks") || "[]"); } catch { return json({error: "分片校验值格式无效"}, 400, request, env); }
    if (!name || /[\/\\]/.test(name)) return json({error: "文件名无效"}, 400, request, env);
    if (!/^[a-f0-9]{32}$/.test(md5)) return json({error: "缺少有效的 MD5 校验值"}, 400, request, env);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length || bytes.length !== size) return json({error: "原包大小与请求头不一致"}, 400, request, env);
    const expectedParts = Math.max(1, Math.ceil(size / BAIDU_BLOCK_SIZE));
    const validBlocks = Array.isArray(blocks) && blocks.length === expectedParts && blocks.every(item => /^[a-f0-9]{32}$/.test(String(item)));
    if (!validBlocks) return json({error: `分片校验值数量应为 ${expectedParts}`}, 400, request, env);
    // 旧版客户端（已缓存的 APK / 旧页面）仍走整包上传；内部复用同一套 precreate/分片/create。
    const prepared = await baiduPrecreateUpload(env, request, {name, size, md5, sha256, blocks}, fetchImpl);
    if (prepared.reused) {
      return json({ok: true, provider: "baidu", key: prepared.path, path: prepared.path, fs_id: String(prepared.item?.fs_id || ""), bytes: size, sha256, reused: true, verified: true}, 200, request, env);
    }
    const uploadedMd5 = [...blocks];
    if (prepared.returnType !== 2) {
      // 分片彼此独立，串行上传会把 RTT 累加 N 次；并发 4 片能明显缩短大原包时间。
      // 结果按下标写回，顺序不影响最终 block_list。
      let nextPart = 0;
      const uploadNext = async () => {
        while (nextPart < expectedParts) {
          const index = nextPart++;
          const chunk = bytes.subarray(index * BAIDU_BLOCK_SIZE, Math.min(size, (index + 1) * BAIDU_BLOCK_SIZE));
          const uploaded = await baiduUploadChunk({accessToken: prepared.accessToken, path: prepared.path, name, uploadid: prepared.uploadid, partseq: index, bytes: chunk, fetchImpl});
          if (uploaded.md5) uploadedMd5[index] = String(uploaded.md5);
        }
      };
      await Promise.all(Array.from({length: Math.min(4, expectedParts)}, uploadNext));
    }
    const created = await baiduCreateFileIdempotent(env, {accessToken: prepared.accessToken, path: prepared.path, size, sha256, uploadid: prepared.uploadid, blocks: uploadedMd5, fetchImpl});
    return json({ok: true, provider: "baidu", key: String(created.path || prepared.path), path: String(created.path || prepared.path), fs_id: String(created.fs_id || ""), bytes: size, sha256, reused: false, verified: Boolean(created.fs_id)}, 200, request, env);
  }
  if (path === "/api/backup/baidu/result" && method === "POST") {
    const denied = baiduWriteRoute(request, env, "百度备份结果写回"); if (denied) return denied;
    let payload; try { payload = await request.json(); } catch { throw problem(400, "备份结果不是有效 JSON"); }
    const themeId = String(payload?.theme_id || ""), md5 = String(payload?.md5 || "").toLowerCase();
    const error = String(payload?.error || "").slice(0, 500);
    const result = payload?.result && typeof payload.result === "object" ? payload.result : null;
    if (!themeId || !/^[a-f0-9]{32}$/.test(md5)) return json({error: "缺少主题 id 或有效的 MD5 校验值"}, 400, request, env);
    const source = (await latestLibraryRecords(env, "theme")).find(item => String(item.id) === themeId);
    if (!source) return json({error: "主题记录不存在"}, 404, request, env);
    const item = await baiduSaveResult(env, source, result?.ok ? result : null, error || (result?.ok ? "" : "百度直连备份未完成"), md5);
    if (!item) return json({ok: false, error: "备份结果未能写回共享库：记录已变更，请重试"}, 409, request, env);
    return json({ok: true, item}, 200, request, env);
  }
  return null;
}
async function savePan123Result(env,source,result,error,md5) {
  if(!source)return null;
  return mutateLibraryIndex(env,async data=>{
    const current=data.records.find(item=>item.kind==='theme'&&item.id===source.id);
    if(!current||current.original_url!==source.original_url)return null;
    const updated={...current,original_md5:md5,original_123:result||current.original_123||null,original_123_error:result||current.original_123?.key?'':error||'',updated_at:new Date().toISOString()};delete updated.record_sha256;
    const bytes=new TextEncoder().encode(JSON.stringify(updated)),sha=await digestHex(bytes);
    await env.ASSETS.put('records/'+sha+'.json',bytes,{httpMetadata:{contentType:'application/json'}});
    updated.record_sha256=sha;data.records[data.records.indexOf(current)]=updated;return updated;
  });
}
// Browser-direct backup calls this only to persist the RESULT of an upload the
// browser already performed against 123 over the user's own network. No file
// bytes pass through the Worker and no 123 API is proxied here, so there is no
// overseas Cloudflare egress to trigger 123's risk control. The token here is
// the SYNC_WRITE_TOKEN (same as every other library write), never the 123 session.
async function savePan123DirectResult(request, env) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "写回备份结果需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let payload;
  try { payload = await request.json(); } catch { throw problem(400, '备份结果不是有效 JSON'); }
  const themeId = String(payload?.theme_id || "");
  const md5 = String(payload?.md5 || "").toLowerCase();
  const error = String(payload?.error || "").slice(0, 500);
  const result = payload?.result && typeof payload.result === "object" ? payload.result : null;
  if (!themeId || !/^[a-f0-9]{32}$/.test(md5)) return json({error: "缺少主题 id 或有效的 MD5 校验值"}, 400, request, env);
  const source = (await latestLibraryRecords(env, 'theme')).find(item => String(item.id) === themeId);
  if (!source) return json({error: "主题记录不存在"}, 404, request, env);
  const item = await savePan123Result(env, source, result?.ok ? result : null, error || (result?.ok ? "" : "123 直连备份未完成"), md5);
  // savePan123Result 在记录已变更/不存在时返回 null。以前仍回 ok:true，浏览器以为
  // 状态写回成功，库里却一直显示未备份/失败；这里明确让调用方重试或排队补写。
  if (!item) return json({ok: false, error: "备份结果未能写回共享库：记录已变更，请重试"}, 409, request, env);
  return json({ok: true, item}, 200, request, env);
}
async function backupOriginalTo123(request, env, fetchImpl = fetch) {
  if (!originAllowed(request, env, {write: true})) return json({error: "Origin 不在允许列表中"}, 403, request, env);
  if (!checkWriteToken(request, env)) return json({error: "123 备份接口需要 SYNC_WRITE_TOKEN"}, 401, request, env, {"WWW-Authenticate": "Bearer"});
  let token, name, folder, etag,sourceRecord,bytes;
  try {
    token = pan123Token(request.headers.get("X-Pan123-Token"));
    name = headerText(request.headers.get("X-Pan123-Filename")).trim();
    const rawFolder = request.headers.get("X-Pan123-Folder");
    // An explicitly empty folder means the 123 root; an absent header uses
    // the conventional backup directory.
    folder = rawFolder === null ? "Red-Garden-Backup" : headerText(rawFolder).trim().replace(/^\/+|\/+$/g, "");
    etag = String(request.headers.get("X-Pan123-Etag") || "").toLowerCase();
  } catch (error) { return json({error: error.message}, 400, request, env); }
  if((request.headers.get('Content-Type')||'').includes('application/json')) {
    let payload;try{payload=await request.json();}catch{throw problem(400,'备份请求不是有效 JSON');}
    sourceRecord=(await latestLibraryRecords(env,'theme')).find(item=>item.id===payload.theme_id);
    if(!sourceRecord)throw problem(404,'主题记录不存在');
    const spec=downloadObjectSpec(sourceRecord.original_url);
    if(!spec||!['originals','compressed'].includes(spec.kind))throw problem(400,'没有可用于备份的 R2 原包');
    etag=sourceRecord.original_md5||etag;name=name||sourceRecord.source_name||redDownloadLabel(sourceRecord)+'.red';
    if(!/^[a-f0-9]{32}$/.test(etag))throw problem(400,'旧记录缺少 MD5 校验，请先补齐校验再重试');
    const object=await env.ASSETS.get(spec.key);if(!object)throw problem(404,'R2 原包不存在');
    if(object.size>maxUpload(env))throw problem(413,'原包大小超出限制');
    bytes=new Uint8Array(await new Response(object.body).arrayBuffer());
  } else bytes=new Uint8Array(await request.arrayBuffer());
  if (!name || name.length > 240 || name.includes('/') || name.includes('\\') || !/\.red$/i.test(name)) return json({error:'123 备份文件名无效'},400,request,env);
  if(!/^[a-f0-9]{32}$/.test(etag))return json({error:'123 备份缺少原包 MD5 校验值'},400,request,env);
  if(!bytes.length||bytes.length>maxUpload(env))return json({error:'123 备份文件大小超出限制'},413,request,env);
  const reply=async(result,status=200)=>{
    const item=await savePan123Result(env,sourceRecord,status===200?result:null,result.error,etag);
    return json({...result,...(item?{item}:{})},status,request,env);
  };
  try {
    const parent = await pan123Folder(token, folder, fetchImpl);
    const existing = await pan123Find(token, parent, name, fetchImpl);
    if (existing) {
      if (Number(existing.Type) !== 0 || Number(existing.Size) !== bytes.length || String(existing.Etag || "").toLowerCase() !== etag) {
        throw new Error("123 备份目录已有同名但不同的文件，未覆盖");
      }
      return reply({ok: true, provider: "123pan", key: folder ? `${folder}/${name}` : name, fileId: String(existing.FileId), bytes: bytes.length, sha256: await digestHex(bytes), reused: true});
    }
    const info = await pan123Request(token, "/file/upload_request", {fetchImpl, payload: {
      driveId: 0, duplicate: 0, etag, fileName: name, parentFileId: parent, size: bytes.length, type: 0,
    }});
    if (!info.Reuse) {
      if (!info.Bucket || !info.Key || !info.StorageNode || !info.FileId) throw new Error("123 未返回完整上传参数，原包仍保留在 R2");
      const common = {StorageNode: info.StorageNode, bucket: info.Bucket, key: info.Key, uploadId: String(info.UploadId || "")};
      const parts = Math.max(1, Math.ceil(bytes.length / PAN123_CHUNK));
      for (let number = 1; number <= parts; number++) {
        const auth = await pan123Request(token, parts === 1 ? "/file/s3_upload_object/auth" : "/file/s3_repare_upload_parts_batch", {fetchImpl, payload: {...common, partNumberStart: number, partNumberEnd: number + 1}});
        const url = safeTransferUrl(auth?.presignedUrls?.[String(number)]);
        const chunk = bytes.subarray((number - 1) * PAN123_CHUNK, Math.min(bytes.length, number * PAN123_CHUNK));
        const upload = await fetchImpl(url, {method: "PUT", body: chunk, redirect: "manual",signal:AbortSignal.timeout(90000)});
        if (!upload.ok) throw new Error(`123 分块上传失败（HTTP ${upload.status}）`);
      }
      await pan123Request(token, "/file/upload_complete/v2", {fetchImpl, payload: {...common, fileId: info.FileId, fileSize: bytes.length, isMultipart: parts > 1}});
    }
    const stored = await pan123Find(token, parent, name, fetchImpl);
    if (!stored || Number(stored.Type) !== 0 || Number(stored.Size) !== bytes.length || String(stored.Etag || "").toLowerCase() !== etag) {
      throw new Error("123 尚未确认原包落盘，未记为成功；R2 副本仍在");
    }
    return reply({ok: true, provider: "123pan", key: folder ? `${folder}/${name}` : name, fileId: String(stored.FileId), bytes: bytes.length, sha256: await digestHex(bytes), reused: false});
  } catch (error) { return reply({error:error?.message||"123 备份失败",stage:error?.stage||"123-transfer",upstreamStatus:error?.httpStatus,platformCode:error?.platformCode},422); }
}

const LOCAL_PROCESSING_NOTICE = {
  mode: "browser-local",
  // Staged batches survive a closed tab because the queue lives in R2, and the
  // next page load on any device resumes them automatically. Image
  // recompression still needs a real canvas, which the free Workers runtime
  // does not provide, so it stays on the device.
  backgroundJobs: false,
  persistentJobs: true,
  autoResume: true,
  cloudCompression: false,
  message: "批次队列存在共享 R2：关掉页面不会丢，换一台设备或重开页面会自动继续。免费模式没有云端画布，图片压缩由设备浏览器执行。",
};
const LOCAL_JOB_NOTICE = {...LOCAL_PROCESSING_NOTICE};

async function maintenance(request,env) {
  if(!checkWriteToken(request,env))throw problem(401,'维护需要访问口令');
  const input=await request.json(),now=Date.now(),age=7*86400000;
  if(input.action==='plan') {
    const {data}=await loadLibraryIndex(env),refs=new Set();data.records.forEach(record=>referencedObjectKeys(record,refs));
    const explicit=new Map((data.garbage||[]).map(item=>[item.key,Date.parse(item.at)]));
    const candidates=[],held=[];
    for(const prefix of ['records/','previews/','originals/','compressed/','fonts/','assets/']) {
      let cursor;
      do {
        const listing=await env.ASSETS.list({prefix,cursor,limit:1000});
        for(const object of listing.objects||[]) {
          if(refs.has(object.key))continue;
          const uploaded=new Date(object.uploaded).getTime();
          const tracked=explicit.has(object.key),eligible=prefix==='records/'||prefix==='previews/'||tracked;
          if(eligible && Number.isFinite(uploaded) && now-uploaded>age && (!tracked || now-explicit.get(object.key)>age))candidates.push({key:object.key,etag:object.etag,bytes:object.size||0,reason:tracked?'已删除记录的无引用文件':'无引用旧预览或旧版本记录'});
          else held.push({key:object.key,reason:!eligible?'尚未入库的原文件：保留，建议先解析':'未满 7 天或无法确认时间：保留'});
        }
        cursor=listing.truncated?listing.cursor:undefined;
      }while(cursor);
    }
    const plan={id:crypto.randomUUID(),revision:data.revision,created_at:now,items:candidates.slice(0,50),remaining:Math.max(0,candidates.length-50),held:held.slice(0,100),held_count:held.length};
    await env.ASSETS.put('system/cleanup-'+plan.id+'.json',JSON.stringify(plan),{httpMetadata:{contentType:'application/json'}});
    return json(plan,200,request,env);
  }
  if(input.action!=='delete'||!/^[a-f\d-]{36}$/.test(input.id||''))throw problem(400,'清理请求无效');
  const planObject=await env.ASSETS.get('system/cleanup-'+input.id+'.json');if(!planObject)throw problem(404,'核对清单不存在，请重新生成');
  const plan=JSON.parse(await planObject.text());if(now-plan.created_at>1800000)throw problem(409,'清理清单已过期，请重新核对');
  let current=await loadLibraryIndex(env);if(current.data.revision!==plan.revision)throw problem(409,'资源库已有更改，请重新核对');
  if(current.data.maintenance?.until>now)throw problem(423,'其他设备正在清理');
  current.data.maintenance={owner:plan.id,until:now+60000};
  const locked=await env.ASSETS.put(LIBRARY_INDEX_KEY,JSON.stringify(current.data),{onlyIf:current.etag?{etagMatches:current.etag}:undefined,httpMetadata:{contentType:'application/json'},customMetadata:{maintenance_until:String(now+60000)}});
  if(locked===null)throw problem(409,'资源库已有更改，请重新核对');
  const deleted=[],skipped=[];
  try {
    const refs=new Set();current.data.records.forEach(record=>referencedObjectKeys(record,refs));
    await mapConcurrent(plan.items,4,async item=>{
      if(Date.now()>now+50000||refs.has(item.key)){skipped.push(item.key);return;}
      const head=await env.ASSETS.head(item.key);
      if(!head || !item.etag || head.etag!==item.etag || now-new Date(head.uploaded).getTime()<age){skipped.push(item.key);return;}
      await env.ASSETS.delete(item.key);deleted.push(item.key);
    });
  }finally{
    current=await loadLibraryIndex(env);
    if(current.data.maintenance?.owner===plan.id){delete current.data.maintenance;current.data.garbage=(current.data.garbage||[]).filter(item=>!deleted.includes(item.key));current.data.revision=crypto.randomUUID();await env.ASSETS.put(LIBRARY_INDEX_KEY,JSON.stringify(current.data),{onlyIf:current.etag?{etagMatches:current.etag}:undefined,httpMetadata:{contentType:'application/json'},customMetadata:{maintenance_until:'0'}});}
  }
  await env.ASSETS.delete('system/cleanup-'+plan.id+'.json');return json({ok:true,deleted,skipped},200,request,env);
}

async function routeRequest(request, env, fetchImpl = fetch) {
  // Pages 入口历史上把 ExecutionContext 传到这里；那不是 fetch 实现。
  // 兜底成全局 fetch，避免上游请求抛 "fetchImpl is not a function"。
  if (typeof fetchImpl !== "function") fetchImpl = fetch;
  const url = new URL(request.url);
  if (request.method === "OPTIONS") {
    if (!originAllowed(request, env)) return response("", 403, request, env);
    return response("", 204, request, env);
  }
  if (url.pathname === "/healthz" && request.method === "GET") return json({ok: true}, 200, request, env);
  if (url.pathname === "/api/session" && request.method === "GET") {
    if (!originAllowed(request, env)) return json({error: "Origin 不在允许列表中"}, 403, request, env);
    const canWrite = checkWriteToken(request, env);
    return json({ok: canWrite, canWrite, privateLibrary:privateLibrary(env), requiresToken: Boolean(env.SYNC_WRITE_TOKEN), backupProviders:{baidu:baiduConfig(env).configured}, ...(canWrite?await readTicket(env):{})}, canWrite ? 200 : 401, request, env);
  }
  if (['GET','HEAD'].includes(request.method) && url.pathname.startsWith('/api/') && !await mayRead(request,env)) return json({error:'私有资源库，请先在存储设置导入配置或填写访问口令'},401,request,env,{'WWW-Authenticate':'Bearer'});
  if(url.pathname==='/api/maintenance' && request.method==='POST'){if(!originAllowed(request,env,{write:true}))throw problem(403,'Origin 不在允许列表中');return maintenance(request,env);}
  if(url.pathname==='/api/device-config' && ['GET','PUT'].includes(request.method))return deviceConfig(request,env);
  if (url.pathname === "/api/library" && request.method === "GET") return listRecords(request, env);
  if (url.pathname === "/api/themes" && request.method === "GET") return listRecords(request, env, "theme");
  if (url.pathname === "/api/fonts" && request.method === "GET") return listRecords(request, env, "font");
  if (url.pathname === "/api/assets" && request.method === "GET") return listRecords(request, env, "asset");
  if (url.pathname === "/api/download" && request.method === "GET") return downloadSelected(request, env);
  if (url.pathname === "/api/library" && request.method === "DELETE") return deleteLibraryRecords(request, env);
  if (url.pathname === "/api/library/batch-patch" && request.method === "POST") return batchPatchRecords(request, env);
  if (url.pathname === "/api/private/repack" && request.method === "POST") return repackPrivateRed(request, env);
  if (url.pathname === "/api/private/directory" && request.method === "POST") return privateDirectory(request, env);
  if (url.pathname === "/api/private/preview" && request.method === "POST") return privatePreview(request, env);
  if (url.pathname === "/api/private/seal" && request.method === "POST") return sealPrivatePrefix(request, env);
  if (url.pathname === "/api/storage/123/login" && request.method === "POST") return loginPan123(request, env);
  if (url.pathname === "/api/backup/123/verify" && request.method === "POST") return verifyPan123(request, env);
  if (url.pathname === "/api/backup/123/list" && request.method === "POST") return listPan123Backups(request, env);
  if(url.pathname==='/api/backup/123/from-r2'&&request.method==='POST'){
    if(!(request.headers.get('Content-Type')||'').includes('application/json'))return json({error:'此接口仅接受 R2 原包记录 JSON'},400,request,env);
    return backupOriginalTo123(request,env);
  }
  if (url.pathname === "/api/backup/123/result" && request.method === "POST") return savePan123DirectResult(request, env);
  if (url.pathname === "/api/backup/123" && request.method === "POST") return backupOriginalTo123(request, env);
  if (url.pathname.startsWith("/api/backup/baidu/")) return baiduRoutes(request, env, url, fetchImpl);
  const classificationUpdate = url.pathname.match(/^\/api\/(assets|themes|fonts)\/([^/]+)$/);
  if (classificationUpdate && request.method === "PATCH") {
    const kind = classificationUpdate[1] === "assets" ? "asset" : classificationUpdate[1] === "themes" ? "theme" : "font";
    return updateRecordClassification(request, env, kind, decodeURIComponent(classificationUpdate[2]));
  }
  if (url.pathname === "/api/storage" && request.method === "GET") {
    if (!originAllowed(request, env)) return json({error: "Origin 不在允许列表中"}, 403, request, env);
    return json({provider: "cloudflare_r2", shared: true, publicReads: !privateLibrary(env), ...LOCAL_PROCESSING_NOTICE,
      maxUploadBytes: maxUpload(env)}, 200, request, env);
  }
  if (url.pathname === "/api/jobs" && request.method === "GET") return listJobs(request, env);
  if (url.pathname === "/api/jobs" && request.method === "POST") return createJob(request, env);
  const jobRoute = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if(jobRoute && request.method==='GET') {const object=await env.ASSETS.get(jobKey(decodeURIComponent(jobRoute[1])));return object?json({job:JSON.parse(await object.text())},200,request,env):json({error:'任务不存在'},404,request,env);}
  if (jobRoute && request.method === "PATCH") return updateJob(request, env, decodeURIComponent(jobRoute[1]));
  if (jobRoute && request.method === "DELETE") return deleteJob(request, env, decodeURIComponent(jobRoute[1]));
  const spec = objectSpec(url.pathname);
  if (!spec || !["GET", "HEAD", "PUT", "POST", "DELETE"].includes(request.method)) return json({error: "Not found"}, 404, request, env);
  if (spec.kind === "staging" && request.method === "DELETE") return deleteStagingObject(request, env, spec);
  if (request.method === "PUT" || request.method === "POST") return putObject(request, env, spec);
  return getObject(request, env, spec);
}

export async function handle(request,env,fetchImpl = fetch) {
  const fetcher = typeof fetchImpl === "function" ? fetchImpl : fetch;
  try{return await routeRequest(request,env,fetcher);}catch(error){return json({error:error?.message||'请求失败'},error?.status||500,request,env);}
}
export default {fetch: handle};

export const __test = {configuredOrigins, corsHeaders, originAllowed, objectSpec, maxUpload, digestHex, base64Bytes, base64String, decryptPrivateManifest, repackPrivateRed, privateDirectory, sealPrivatePrefix, listJobs, createJob, updateJob, deleteJob, backupOriginalTo123, savePan123DirectResult, verifyPan123, listPan123Backups, loginPan123, downloadSelected, downloadEntries, crc32Bytes, headerText, deleteStagingObject,loadLibraryIndex,mutateLibraryIndex,readTicket,mayRead};
