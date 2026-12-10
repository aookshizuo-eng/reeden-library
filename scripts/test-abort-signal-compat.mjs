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

console.log("PASS: 旧版 WebView 无 AbortSignal.any/timeout 时，百度备份超时与暂停信号仍正常工作。");
