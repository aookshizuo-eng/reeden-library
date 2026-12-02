import api from "./worker-api.js";

const API_PREFIXES = ["/healthz", "/api/"];

function isApiPath(pathname) {
  return API_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isApiPath(url.pathname)) {
      // Pages reserves env.ASSETS for static files. The API uses R2_ASSETS.
      // 第三个参数是 fetch 实现，不是 Pages 的 ExecutionContext；传 ctx 会让
      // 百度/123 的上游请求报 "fetchImpl is not a function"。
      return api.fetch(request, { ...env, ASSETS: env.R2_ASSETS }, fetch);
    }
    return env.ASSETS.fetch(request);
  },
};
