import type { GrantDuration } from "./store.js";

// Only a server-generated nonce and fixed text enter this page. No credentials,
// upstream identity, OAuth state, request URLs or client-supplied markup.
export function consent(
  nonce: string,
  retry: boolean,
  offline: boolean,
  duration: GrantDuration = "permanent",
  notifications = false,
) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>连接 ChatGPT · imdot</title>
<link rel="icon" href="data:,">
<style>
  :root{color-scheme:light dark;--bg:#fff;--ink:#171717;--muted:#595959;--border:#d4d4d4;--soft:#f5f5f5;--primary:#0d0d0d;--hover:#333}
  @media(prefers-color-scheme:dark){
    :root{--bg:#212121;--ink:#f5f5f5;--muted:#b4b4b4;--border:#555;--soft:#303030;--primary:#fff;--hover:#dedede}
  }
  *{box-sizing:border-box}
  body{margin:0;min-height:100svh;display:grid;place-items:center;padding:clamp(1.25rem,5vw,3rem);font:1rem/1.55 system-ui,sans-serif;background:var(--bg);color:var(--ink)}
  main{width:min(100%,26rem);min-width:0}
  header{display:flex;align-items:center;justify-content:center;gap:.55rem;font-size:1.25rem;font-weight:650;letter-spacing:-.04em}
  h1{font-size:clamp(1.5rem,5vw,1.8rem);font-weight:600;letter-spacing:-.03em;text-align:center;margin:1.4rem 0 .85rem;line-height:1.35}
  p,small{margin:0;color:var(--muted);text-wrap:pretty}
  p{font-size:.9375rem}
  small{display:block;font-size:.875rem}
  code{font:.92em ui-monospace,monospace;color:var(--ink);background:var(--soft);padding:.1em .32em;border-radius:.3em;white-space:nowrap}
  form{margin-top:1.6rem}
  label{display:block;font-size:.9375rem;font-weight:600;margin-bottom:.45rem}
  label[for=duration]{margin-top:1.25rem}
  #pair,select,button{font:inherit;min-width:0;min-height:3rem;border:1px solid var(--border);border-radius:.85rem;color:inherit;background:var(--bg);padding:.65rem .95rem}
  #pair,select{width:100%;margin-bottom:.45rem}
  #pair::placeholder{color:var(--muted);opacity:1}
  #pair:focus,select:focus,button:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
  footer{display:flex;gap:.75rem;margin-top:1.65rem}
  button{cursor:pointer;border-radius:2rem;font-weight:550;flex:1}
  button[value=allow]{flex:2;background:var(--primary);color:var(--bg);border-color:transparent}
  button[value=allow]:hover{background:var(--hover)}
  button[value=deny]:hover{background:var(--soft)}
  #pair[aria-invalid]{border:2px solid var(--ink)}
  [role=alert]{font-size:.875rem;font-weight:600;color:var(--ink);margin-bottom:.25rem}
  @media(forced-colors:active){button[value=allow]{border-color:ButtonText}}
</style>
</head>
<body>
<main>
  <header>
    <svg width="34" height="34" viewBox="0 0 34 34" fill="none" aria-hidden="true">
      <rect width="34" height="34" rx="10" fill="currentColor"/>
      <path d="M9 11l6 6-6 6" stroke="var(--bg)" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.6"/>
      <circle cx="22" cy="22" r="2.4" fill="var(--bg)"/>
    </svg>
    imdot
  </header>
  <h1>允许 ChatGPT 连接？</h1>
  <p>请只批准自己发起的连接。ChatGPT 可使用你在终端核准的读取、写入和事件订阅权限。${notifications ? "它还可以订阅通知中心的入站通知并管理会话免打扰，也能在已订阅会话中等待和按批确认通知。强制邮件规则由所有者独立管理。" : ""}</p>
  <form action="/oauth/consent" method="post">
    <input type="hidden" name="nonce" value="${nonce}">
    <label for="pair">一次性配对码</label>
    <input type="password" id="pair" name="pair" required autocomplete="one-time-code" spellcheck="false" placeholder="粘贴终端中的配对码" maxlength="64" aria-describedby="pair-help${retry ? " pair-error" : ""}"${retry ? ' aria-invalid="true"' : ""}>
    ${retry ? '<p id="pair-error" role="alert">配对码无效或已过期，请重新获取。</p>' : ""}
    <small id="pair-help">在服务目录运行 <code>pnpm run pair</code> 获取配对码，5 分钟内有效。请勿在聊天中发送配对码。</small>
    <label for="duration">授权期限</label>
    <select id="duration" name="duration" aria-describedby="duration-help">
      <option value="permanent"${duration === "permanent" ? " selected" : ""}>长期有效，直到撤销</option>
      ${offline ? `<option value="rotate"${duration === "rotate" ? " selected" : ""}>自动续期，最长 90 天</option>` : ""}
      <option value="short"${duration === "short" ? " selected" : ""}>仅 1 小时</option>
    </select>
    <small id="duration-help">长期令牌不会自动过期。若令牌泄露，请立即运行 <code>pnpm run revoke</code> 撤销所有连接。</small>
    <footer>
      <button name="decision" value="allow">允许连接</button>
      <button name="decision" value="deny" formnovalidate>拒绝</button>
    </footer>
  </form>
</main>
</body>
</html>`;
}
