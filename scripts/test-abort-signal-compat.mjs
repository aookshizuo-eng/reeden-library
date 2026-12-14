// 回归：百度备份在旧版 Android WebView 上全批失败（截图「无法连接 123 备份接口」）。
// 根因是 transferFetch 无条件调用 AbortSignal.timeout / AbortSignal.any，旧内核没有
// 这两个 API（timeout 需 Chrome 103，any 需 Chrome 116），直接抛 TypeError；备份阶段
// transferState.active=true 带上 outer signal，命中 any 分支。这里把源码里的
// deadlineSignal 原样提取，在「删掉 AbortSignal.any/timeout」的模拟环境里验证：
//   1) 不依赖这两个 API 也能正常构造信号；
//   2) 超时会以 TimeoutError 中止；
//   3) 外部 signal（暂停）中止会透传 reason；
//   4) dispose 后不再影响后续。
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = await readFile(path.join(root, "site", "app.js"), "utf8");

// 从源码中截取 deadlineSignal 函数体，保证测的就是线上那份实现，而不是另写一份。
const start = app.indexOf("function deadlineSignal(");
assert.ok(start >= 0, "site/app.js 缺少 deadlineSignal");
const end = app.indexOf("\nasync function transferFetch(", start);
assert.ok(end > start, "deadlineSignal 后面没有紧跟 transferFetch");
const source = app.slice(start, end);
assert.ok(!/AbortSignal\.(any|timeout)/.test(source), "deadlineSignal 不应再依赖 AbortSignal.any/timeout");

// 在隔离环境里求值：仅提供 AbortController / DOMException / setTimeout（旧 WebView 也有这些）。
const factory = new Function("AbortController", "DOMException", "setTimeout", "clearTimeout",
  `${source}\nreturn deadlineSignal;`);
const deadlineSignal = factory(globalThis.AbortController, globalThis.DOMException, setTimeout, clearTimeout);

// 1) 无 outer、短超时：应以 TimeoutError 中止。
{
  const d = deadlineSignal(15, undefined);
  assert.equal(d.signal.aborted, false, "刚构造时不应立即中止");
  const reason = await new Promise(resolve => {
    d.signal.addEventListener("abort", () => resolve(d.signal.reason), { once: true });
  });
  assert.equal(reason?.name, "TimeoutError", "超时 reason 应为 TimeoutError");
  assert.equal(d.timedOut(), true, "timedOut() 应识别为自己的超时");
  d.dispose();
}

// 2) 有 outer（暂停信号）：外部中止应透传 reason，且不误判为超时。
{
  const outer = new AbortController();
  const pauseReason = new DOMException("已暂停", "AbortError");
  const d = deadlineSignal(5000, outer.signal);
  outer.abort(pauseReason);
  await new Promise(resolve => {
    if (d.signal.aborted) resolve(); else d.signal.addEventListener("abort", resolve, { once: true });
  });
  assert.equal(d.signal.reason, pauseReason, "外部中止应透传原 reason");
  assert.equal(d.timedOut(), false, "外部暂停不应被误判为超时");
  d.dispose();
}

// 3) 已中止的 outer：构造时应立即同步中止。
{
  const outer = new AbortController();
  const pauseReason = new DOMException("已暂停", "AbortError");
  outer.abort(pauseReason);
  const d = deadlineSignal(5000, outer.signal);
  assert.equal(d.signal.aborted, true, "outer 已中止时构造应立即中止");
  assert.equal(d.signal.reason, pauseReason);
  d.dispose();
}

// 4) dispose 后：定时器被清理，不会在之后误触发中止（用长超时 + 短等待近似验证未提前中止）。
{
  const d = deadlineSignal(40, undefined);
  d.dispose();
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(d.signal.aborted, false, "dispose 后定时器应被清除，不再中止");
}

// 5) 源码级断言：高频路径不得直接依赖旧 WebView 缺失的新版 API。
// 这些函数在 setView / 快照保存 / 导入登记里被反复调用，一旦旧内核没有就整段流程中断。
assert.ok(!/structuredClone\(\{records:/.test(app), "快照保存仍直接调用 structuredClone，旧 WebView 会抛 ReferenceError");
assert.ok(app.includes("function cloneSnapshot(") && app.includes('typeof structuredClone === "function"'), "缺少 cloneSnapshot 兼容兜底");
const setViewLine = app.split("\n").find(line => line.includes("Object.hasOwn(viewNames"));
assert.ok(setViewLine && setViewLine.includes('typeof Object.hasOwn === "function"'), "setView 仍无兜底地直接调用 Object.hasOwn，旧 WebView 切视图会抛错");
assert.ok(app.includes("Object.prototype.hasOwnProperty.call(viewNames"), "setView 缺少 hasOwnProperty 兜底");
assert.ok(app.includes("function uid("), "缺少 uid() 兼容函数");
const uuidLines = app.split("\n").filter(line => line.includes("crypto.randomUUID()"));
const unguardedUuid = uuidLines.filter(line => !(line.includes('typeof crypto.randomUUID === "function"')));
assert.equal(unguardedUuid.length, 0, `仍有 ${unguardedUuid.length} 处无兜底地直接调用 crypto.randomUUID()：${unguardedUuid.join(" | ")}`);

// 6) cloneSnapshot 兜底实测：在没有 structuredClone 的环境里深拷贝，且不共享引用。
{
  const csStart = app.indexOf("function cloneSnapshot(");
  const csEnd = app.indexOf("\nfunction saveDeviceSnapshot(", csStart);
  assert.ok(csStart >= 0 && csEnd > csStart, "cloneSnapshot 提取失败");
  const cloneSnapshot = new Function(`${app.slice(csStart, csEnd)}\nreturn cloneSnapshot;`)();
  const src = {records: [{id: "a", meta: {n: 1}}], at: 123, buf: new Uint8Array([1, 2, 3])};
  const copy = cloneSnapshot(src);
  assert.notEqual(copy, src, "应返回新对象");
  assert.notEqual(copy.records[0].meta, src.records[0].meta, "嵌套对象也应深拷贝");
  copy.records[0].meta.n = 99;
  assert.equal(src.records[0].meta.n, 1, "修改副本不应影响原对象");
  assert.deepEqual([...copy.buf], [1, 2, 3], "TypedArray 应正确克隆");
}

// 7) 加密主题重封超时：directory/seal/repack 三个接口的 transferFetch 必须传
// PRIVATE_WORKER_TIMEOUT（3 分钟），不能用默认 45 秒——43MB 主题实测会超时。
assert.ok(/const PRIVATE_WORKER_TIMEOUT\s*=\s*180000/.test(app), "缺少 PRIVATE_WORKER_TIMEOUT 常量（应为 180000ms）");
for (const route of ["/api/private/directory", "/api/private/seal", "/api/private/repack"]) {
  const idx = app.indexOf(`apiUrl("${route}")`);
  assert.ok(idx >= 0, `找不到 ${route} 调用`);
  const tail = app.slice(idx, idx + 400);
  assert.ok(tail.includes("PRIVATE_WORKER_TIMEOUT"), `${route} 未放宽超时，大主题会 45 秒超时（截图 /api/private/seal）`);
}

// 8) 大配置不得再以字节形式上传：43MB 主题的 reader_schema 单文件映射后仍可能
// 超过 Worker 的单配置字节上限，会报「配置资源过大：…/schema.json」整包重封失败。
// 字节留在浏览器本地拼包，请求只带长度与 sha256。
const mappedPushLine = app.split("\n").find(line => line.includes("configs.push({path, mapped: true"));
assert.ok(mappedPushLine, "找不到大配置的 mapped 提交语句");
assert.ok(!mappedPushLine.includes("bytes_base64"), "大配置仍在请求体里传 base64 字节，会撞 Worker 单配置上限");
assert.ok(mappedPushLine.includes("length: item.bytes.length"), "大配置必须上报 length，否则 Worker 无法写入目录长度");
assert.ok(mappedPushLine.includes("sha256: item.sha256"), "大配置必须上报 sha256");
assert.ok(app.includes("async function privateSha256Hex("), "缺少本地 SHA-256 兜底：codec 缺哈希能力时大配置会退回明文上传");
const workerApiForSeal = await readFile(new URL("../pages/worker-api.js", import.meta.url), "utf8");
assert.ok(/configMeta\.set\(item\.path, \{length, sha256: sha\}\)/.test(workerApiForSeal), "Worker 未支持只登记长度与 sha256 的 mapped 配置");
assert.ok(!/const configByPath = new Map\(\)/.test(workerApiForSeal), "Worker 仍在要求 mapped 配置上传字节");

// 9) 原包备份必须分片双段直传，不能再把整包塞进一个 POST：
// 40MB+ 时 Worker 同时持有整包与分片副本，会撞内存上限回一条没有正文的 503，
// 前端只能显示「百度上传失败（HTTP 503）」；整包两段串行也明显更慢。
assert.ok(app.includes("async function baiduBackupRequest("), "缺少 baiduBackupRequest 瞬时故障重试封装");
assert.ok(!app.includes("apiUrl('/api/backup/baidu/upload')"), "客户端仍在整包 POST 上传原包，大文件会撞 Worker 内存上限并 503");
assert.ok(app.includes("/api/backup/baidu/begin") && app.includes("/api/backup/baidu/part") && app.includes("/api/backup/baidu/finish"), "客户端未使用 begin/part/finish 分片上传");
assert.ok(app.includes("上传原包到百度网盘（${finished}/${parts} 片）"), "分片上传缺少进度显示，大原包会被误认为卡死");
assert.ok(/chunkSize=4\*1024\*1024/.test(app.replace(/\s+/g, "")), "分片大小必须与 Worker 的 4MB 对齐");
assert.ok(/constBAIDU_PART_CONCURRENCY=3;/.test(app.replace(/\s+/g, "")), "分片并发档位常量缺失");
assert.ok(/mapConcurrent\(pending,BAIDU_PART_CONCURRENCY,/.test(app.replace(/\s+/g, "")), "分片并发应走 BAIDU_PART_CONCURRENCY（3 路，Worker 内存受限）");
// 分片在 Worker 侧已有 3 次退避重试，客户端再叠 3 次会把一次限流放大成 9 次 4MB 重传。
assert.ok(/\{attempts:2\}/.test(app.replace(/\s+/g, "")), "客户端分片重试必须收紧（Worker 已重试过）");
// finish 必须允许网络重试：Worker 侧 create 幂等，「响应丢了」不该让整条主题白传。
assert.ok(!app.includes("retryNetwork:false"), "finish 仍禁止网络重试，丢一次响应就会整条失败");
for (const route of ['"/api/backup/baidu/begin"', '"/api/backup/baidu/part"', '"/api/backup/baidu/finish"']) {
  assert.ok(workerApiForSeal.includes(`path === ${route}`), `Worker 缺少分片上传路由 ${route}`);
}
assert.ok(workerApiForSeal.includes("X-Baidu-Path,X-Baidu-Partseq"), "CORS 白名单缺少百度分片头，跨域（APK/GitHub Pages）预检会失败");
assert.ok(workerApiForSeal.includes("分片超过 4 MB 上限"), "Worker 未限制单分片大小");
assert.ok(workerApiForSeal.includes("!baiduValidPath(env, remotePath)") && workerApiForSeal.includes('parts[1] === "apps"'), "Worker 未限制分片写入路径，可越界写 /apps 之外");

console.log("PASS: 旧版 WebView 兼容兜底 + 加密主题重封超时放宽 + 大配置元数据重封 + 原包分片双段直传全部生效。");
