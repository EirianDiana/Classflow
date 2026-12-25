/**
 * 极简路由：按「方法 + 路径模式」匹配，支持 :param 段。
 * 仅用于本项目内部 /api 路由，不引入任何第三方依赖。
 */
export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const segs = pattern.split("/").filter(Boolean);
    this.routes.push({ method, segs, handler });
    return this;
  }

  get(pattern, handler) {
    return this.add("GET", pattern, handler);
  }

  post(pattern, handler) {
    return this.add("POST", pattern, handler);
  }

  patch(pattern, handler) {
    return this.add("PATCH", pattern, handler);
  }

  /** 返回 { handler, params } 或 null；路径末尾多余斜杠会被忽略 */
  match(method, pathname) {
    const parts = pathname.split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method) continue;
      if (route.segs.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < route.segs.length; i++) {
        const s = route.segs[i];
        if (s.startsWith(":")) {
          params[s.slice(1)] = decodeURIComponent(parts[i]);
        } else if (s !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: route.handler, params };
    }
    return null;
  }
}
