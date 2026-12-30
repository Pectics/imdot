// Only a server-generated nonce and fixed text enter this page. No credentials,
// upstream identity, OAuth state, request URLs or client-supplied markup.
export function consent(
  nonce: string,
  retry: boolean,
  offline: boolean,
  short = false,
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
  :root{color-scheme:light dark;--bg:#eef4f3;--paper:white;--ink:#142f37;--sub:#4a6369;--edge:#d8e4e4;--brand:#086959;--warn:#a5321e}
  @media(prefers-color-scheme:dark){:root{--bg:#101919;--paper:#192526;--ink:#f0faf6;--sub:#b0c4c4;--edge:#344949;--brand:#8aedd3;--warn:#ffa490}}
  *{box-sizing:border-box}
  body{margin:0;min-height:100svh;display:grid;place-items:center;padding:clamp(1rem,4vw,3rem);font:1rem/1.65 system-ui,sans-serif;background:var(--bg);color:var(--ink)}
  main{width:min(100%,30rem);min-width:0;padding:clamp(1.2rem,5vw,2.25rem);border-radius:1.5rem;border:1px solid var(--edge);background:var(--paper);box-shadow:0 1rem 3rem #0a3d380a}
  header{display:flex;align-items:center;gap:.65rem;font-size:1.3rem;font-weight:740;letter-spacing:-.04em}
  svg{color:var(--brand)}
  h1{font-size:clamp(1.42rem,5vw,1.72rem);margin:1.6rem 0 .55rem;line-height:1.35}
  p,small{margin:0;color:var(--sub);text-wrap:pretty}
  form{margin:1.5rem 0 0;padding-top:1.25rem;border-top:1px solid var(--edge)}
  label{font-weight:650}
  small{display:block;font-size:.9rem}
  code{color:var(--ink);font-size:.95rem}
  .duration{margin-top:1.15rem;display:flex;align-items:center;gap:.65rem;font-weight:500;cursor:pointer}
  [type=checkbox]{width:1.12rem;height:1.12rem;accent-color:var(--brand);flex-shrink:0;margin:0}
  [type=password],button{font:inherit;border:1px solid var(--edge);border-radius:.7rem;color:var(--ink);background:var(--paper);padding:.7rem 1rem;min-width:0}
  [type=password]{width:100%;margin:.8rem 0 .45rem;font-family:ui-monospace,monospace}
  input:focus,button:focus-visible{outline:3px solid var(--brand);outline-offset:2px}
  footer{margin-top:1.35rem;display:flex;gap:.7rem}
  button{font-weight:650;cursor:pointer}
  button:first-child{flex:1;background:var(--brand);color:var(--paper);border-color:transparent}
  button:hover{filter:brightness(1.1)}
  [role=alert]{color:var(--warn);font-size:.9rem;margin:.5rem 0}
</style>
</head>
<body>
<main>
  <header>
    <svg width="34" height="34" viewBox="0 0 34 34" fill="none" aria-hidden="true">
      <rect width="34" height="34" rx="10" fill="currentColor"/>
      <path d="M9 11l6 6-6 6" stroke="var(--paper)" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.6"/>
      <circle cx="22" cy="22" r="2.4" fill="var(--paper)"/>
    </svg>
    imdot
  </header>
  <h1>允许 ChatGPT 连接？</h1>
  <p>ChatGPT 可使用你在终端核准的读取、写入和事件订阅权限。${notifications ? "可查询并修改 Dot 自主通知的免打扰设置，无法更改所有者强制规则。" : ""}${offline ? "授权可续期，最长 90 天。" : ""}仅批准自己发起的连接。</p>
  ${offline ? "" : '<p role="alert">本次仅授权 1 小时，到期后需重新配对。若要自动续期，请先在 ChatGPT 的基础授权范围中同时填写 <code>imdot</code> 和 <code>offline_access</code>，再重新发起连接。</p>'}
  <form action="/oauth/consent" method="post">
    <input type="hidden" name="nonce" value="${nonce}">
    <label for="pair">一次性配对码</label>
    <small>在服务目录运行 <code>pnpm run pair</code> 获取，5 分钟内有效。</small>
    <input type="password" id="pair" name="pair" required autocomplete="one-time-code" spellcheck="false" placeholder="粘贴终端中的配对码" maxlength="64">
    ${retry ? '<p role="alert">配对码无效或已过期，请重新获取。</p>' : ""}
    <small>请勿在聊天中发送配对码。</small>
    ${offline ? `<label class="duration"><input type="checkbox" name="duration" value="short" ${short ? "checked" : ""}>仅授权 1 小时，不自动续期</label>` : ""}
    <footer>
      <button name="decision" value="allow">允许连接</button>
      <button name="decision" value="deny" formnovalidate>拒绝</button>
    </footer>
  </form>
</main>
</body>
</html>`;
}
