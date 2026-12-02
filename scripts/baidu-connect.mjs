// 百度网盘授权码 → 令牌落 R2 → 自动识别应用目录 → 真实小文件上传自检。
// 只读仓库外的凭据文件，不打印任何密钥或令牌原文。
//
//   node scripts/baidu-connect.mjs --code=<授权码>
//   node scripts/baidu-connect.mjs --code=<授权码> --app-name=<应用名>
//   node scripts/baidu-connect.mjs --check          (只复查现有令牌/目录)
import {execSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync, readFileSync, writeFileSync, mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map(item => {
  const [key, ...rest] = item.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const APP_FILE = args["app-file"] || "D:/Documents/Codex/.workbuddy/baidu-app.json";
const app = JSON.parse(readFileSync(APP_FILE, "utf8"));
if (!app.appKey || !app.secretKey) { console.error("凭据文件缺少 appKey/secretKey：" + APP_FILE); process.exit(2); }

const TOKEN_KEY = "system/baidu-backup-oauth.json";
const APP_DIR_KEY = "system/baidu-backup-app.json";
const BUCKET = "redsave";
const FILE_API = "https://pan.baidu.com/rest/2.0/xpan/file";
const UPLOAD_API = "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2";
const TOKEN_API = "https://openapi.baidu.com/oauth/2.0/token";
const BLOCK = 4 * 1024 * 1024;

const LOCAL_TOKEN_FILE = args["local-token-file"] || "D:/Documents/Codex/.workbuddy/baidu-token.json";

const md5 = bytes => createHash("md5").update(bytes).digest("hex");
const noProxy = {...process.env};
for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) delete noProxy[key];

// Windows 上 npx 是 npx.cmd，execFile 直调会 ENOENT，必须走 shell。
function shellQuote(value) {
  const text = String(value);
  return /[\s"^&|<>%]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function wrangler(...argv) {
  const command = ["npx", "--yes", "wrangler@4", ...argv].map(shellQuote).join(" ");
  return execSync(command, {env: noProxy, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: true});
}
function r2Put(key, data) {
  const dir = mkdtempSync(join(tmpdir(), "baidu-"));
  const file = join(dir, key.split("/").pop());
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  wrangler("r2", "object", "put", `${BUCKET}/${key}`, "--file=" + file, "--remote", "--content-type=application/json");
}
function r2Get(key) {
  const dir = mkdtempSync(join(tmpdir(), "baidu-"));
  const file = join(dir, key.split("/").pop());
  try { wrangler("r2", "object", "get", `${BUCKET}/${key}`, "--remote", "--file=" + file); }
  catch { return localFallback(key); }
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return localFallback(key); }
}
function localFallback(key) {
  if (key !== TOKEN_KEY || !existsSync(LOCAL_TOKEN_FILE)) return null;
  try { return JSON.parse(readFileSync(LOCAL_TOKEN_FILE, "utf8")); } catch { return null; }
}

async function jsonOf(response, label) {
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`${label} 返回非 JSON：${text.slice(0, 160)}`); }
  const errno = Number(data.errno ?? data.error_code ?? 0);
  if (!response.ok || errno !== 0) {
    if (errno === 3) throw new Error(`${label} 被百度拒绝（error 3 Unsupported open api）：接口不支持或 access_token 放错位置（百度写接口只认 URL 查询参数）。`);
    throw new Error(`${label} 失败（${errno || response.status}）：${String(data.error_msg || data.error_description || data.error || "").slice(0, 200)}`);
  }
  return data;
}

async function exchange(code) {
  const query = new URLSearchParams({grant_type: "authorization_code", code, client_id: app.appKey, client_secret: app.secretKey, redirect_uri: "oob"});
  const data = await jsonOf(await fetch(`${TOKEN_API}?${query}`), "授权码兑换");
  if (!data.access_token) throw new Error("百度未返回 access_token");
  const token = {access_token: data.access_token, refresh_token: data.refresh_token || "", expires_at: Date.now() + (Number(data.expires_in) || 30 * 86400) * 1000,
    name: String(data.baidu_user_name || ""), scope: String(data.scope || ""), updated_at: new Date().toISOString()};
  // 授权码只能用一次：先落本地，再写 R2。写 R2 失败时令牌不会白丢。
  writeFileSync(LOCAL_TOKEN_FILE, JSON.stringify(token, null, 2));
  try { r2Put(TOKEN_KEY, token); }
  catch (error) { console.error("WARN: 令牌已存本地 " + LOCAL_TOKEN_FILE + "，但写 R2 失败：" + String(error.message || error).slice(0, 200)); }
  return token;
}

async function listDir(dir, token) {
  const query = new URLSearchParams({method: "list", access_token: token, dir, start: "0", limit: "1000", order: "name", desc: "0", web: "0"});
  return jsonOf(await fetch(`${FILE_API}?${query}`, {headers: {"User-Agent": "pan.baidu.com"}}), `列目录 ${dir}`);
}

async function resolveAppName(token) {
  if (args["app-name"]) return args["app-name"];
  if (app.appName) return app.appName;
  const cached = r2Get(APP_DIR_KEY);
  if (cached?.appName) return cached.appName;
  const data = await listDir("/apps", token);
  const names = (data.list || []).filter(item => Number(item.isdir) === 1)
    .map(item => String(item.server_filename || String(item.path || "").split("/").pop() || "")).filter(Boolean);
  if (!names.length) throw new Error("/apps 下没有应用目录；请在网盘里确认应用已授权，或用 --app-name 指定");
  if (names.length > 1) throw new Error(`有多个应用目录（${names.join("、")}），请用 --app-name 指定`);
  return names[0];
}

async function ensureDir(dir, token) {
  // 逐级建：应用首次写入前 /apps/<应用名> 并不存在，直接建子目录会 -9。
  const segments = String(dir).split("/").filter(Boolean);
  let current = "";
  for (const segment of segments) {
    current += `/${segment}`;
    // access_token 必须走 URL 查询串，放进表单体百度会回 error 3（Unsupported open api）。
    const query = new URLSearchParams({method: "create", access_token: token});
    const body = new URLSearchParams({path: current, isdir: "1", size: "0", block_list: "[]", rtype: "1"});
    try { await jsonOf(await fetch(`${FILE_API}?${query}`, {method: "POST", headers: {"User-Agent": "pan.baidu.com", "Content-Type": "application/x-www-form-urlencoded"}, body}), `创建目录 ${current}`); }
    catch (error) { if (/error 3/.test(error.message)) throw error; await listDir(current, token); }
  }
}

async function selfTest(remoteDir, token) {
  const bytes = Buffer.from("reeden-baidu-selftest\n", "utf8");
  const name = `_selftest-${Date.now()}.red`;
  const remotePath = `${remoteDir}/${name}`;
  const block = md5(bytes);
  const preQuery = new URLSearchParams({method: "precreate", access_token: token});
  const pre = await jsonOf(await fetch(`${FILE_API}?${preQuery}`, {method: "POST", headers: {"User-Agent": "pan.baidu.com", "Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({path: remotePath, size: String(bytes.length), isdir: "0",
      block_list: JSON.stringify([block]), rtype: "2", autoinit: "1"})}), "预上传");
  const uploadid = String(pre.uploadid || "");
  if (!uploadid) throw new Error("预上传未返回 uploadid");
  const form = new FormData();
  form.set("file", new Blob([bytes], {type: "application/octet-stream"}), name);
  const query = new URLSearchParams({method: "upload", access_token: token, type: "tmpfile", path: remotePath, uploadid, partseq: "0"});
  await jsonOf(await fetch(`${UPLOAD_API}?${query}`, {method: "POST", headers: {"User-Agent": "pan.baidu.com"}, body: form}), "分片上传");
  const createQuery = new URLSearchParams({method: "create", access_token: token});
  const created = await jsonOf(await fetch(`${FILE_API}?${createQuery}`, {method: "POST", headers: {"User-Agent": "pan.baidu.com", "Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({path: remotePath, size: String(bytes.length), isdir: "0",
      block_list: JSON.stringify([block]), uploadid, rtype: "2", mode: "3"})}), "创建文件");
  // 自检文件立刻删掉，不在你的网盘留垃圾；删不掉就如实报告。
  let cleaned = false;
  try {
    const deleteQuery = new URLSearchParams({method: "filemanager", opera: "delete", access_token: token});
    await jsonOf(await fetch(`${FILE_API}?${deleteQuery}`, {method: "POST", headers: {"User-Agent": "pan.baidu.com", "Content-Type": "application/x-www-form-urlencoded"},
      body: new URLSearchParams({async: "0", ondup: "fail", filelist: JSON.stringify([String(created.path || remotePath)])})}), "删除自检文件");
    cleaned = true;
  } catch {}
  return {path: String(created.path || remotePath), fs_id: String(created.fs_id || ""), bytes: bytes.length, cleaned};
}

(async () => {
  let token = null;
  if (args["check"]) {
    token = r2Get(TOKEN_KEY);
    if (!token?.access_token) throw new Error("R2 里还没有百度令牌，请先完成授权");
    if (Number(token.expires_at) < Date.now() + 60000 && token.refresh_token) {
      const query = new URLSearchParams({grant_type: "refresh_token", refresh_token: token.refresh_token, client_id: app.appKey, client_secret: app.secretKey});
      const data = await jsonOf(await fetch(`${TOKEN_API}?${query}`), "令牌刷新");
      token = {...token, access_token: data.access_token, refresh_token: data.refresh_token || token.refresh_token, expires_at: Date.now() + (Number(data.expires_in) || 30 * 86400) * 1000, updated_at: new Date().toISOString()};
      writeFileSync(LOCAL_TOKEN_FILE, JSON.stringify(token, null, 2));
      try { r2Put(TOKEN_KEY, token); } catch (error) { console.error("WARN: 刷新后的令牌写 R2 失败：" + String(error.message || error).slice(0, 200)); }
    }
  } else {
    if (!args.code) throw new Error("缺少 --code=<授权页面显示的授权码>");
    token = await exchange(args.code);
  }
  // 兜底：本地有令牌但 R2 里没有/过期时补写一次。
  try { r2Put(TOKEN_KEY, token); } catch (error) { console.error("WARN: 令牌写 R2 仍失败，网页端会显示未连接：" + String(error.message || error).slice(0, 200)); }
  const appName = await resolveAppName(token.access_token);
  try { r2Put(APP_DIR_KEY, {appName, resolved_at: new Date().toISOString()}); } catch {}
  const remoteDir = `/apps/${appName}/Red-Garden-Backup`;
  await ensureDir(remoteDir, token.access_token);
  const listing = await listDir(remoteDir, token.access_token);
  const tested = args["no-selftest"] ? null : await selfTest(remoteDir, token.access_token);
  console.log(JSON.stringify({ok: true, account: token.name || "(未返回)", appName, remoteDir,
    filesInDir: (listing.list || []).length, selfTest: tested}, null, 2));
})().catch(error => { console.error("FAIL:", error.message); process.exit(1); });
