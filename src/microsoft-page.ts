// MSAL serves the template without a Content-Type header. Start with the HTML
// signature so browsers parse the charset declaration instead of showing text.
// The callback precedes token exchange, so only the terminal can confirm success.
export function microsoftPage(result: "returned" | "error") {
  const returned = result === "returned";
  const title = returned ? "可以关闭此标签页了" : "登录未完成";
  const message = returned
    ? "请返回终端查看授权结果并继续设置。"
    : "请关闭此标签页，返回终端重试或改用设备码登录。";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
  <link rel="icon" href="data:,">
  <title>${title} · imdot</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f3f7f8; --panel: #fff; --edge: #dae4e7; --ink: #183244; --muted: #506674;
      --accent: ${returned ? "#087968" : "#ad4a20"};
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #10171d; --panel: #19242c; --edge: #30414c; --ink: #f0f6f7; --muted: #b4c6d0;
        --accent: ${returned ? "#78e6cc" : "#ffb588"};
      }
    }
    * { box-sizing: border-box }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1rem;
      background: var(--bg); color: var(--ink); font-family: system-ui, "Microsoft YaHei", sans-serif;
    }
    main {
      width: min(100%, 29rem); padding: clamp(1.35rem, 5vw, 2.5rem); background: var(--panel);
      border: 1px solid var(--edge); border-radius: 1.25rem; box-shadow: 0 12px 36px #1026310a;
    }
    header { display: flex; align-items: center; gap: .55rem; color: var(--muted); font-size: .9rem }
    svg { color: var(--accent) }
    strong { color: var(--ink); font-size: 1.2rem; letter-spacing: -.04em }
    span { padding-left: .85rem; margin-left: .3rem; border-left: 1px solid var(--edge) }
    h1 { font-size: clamp(1.35rem, 5vw, 1.75rem); margin: 1.75rem 0 .55rem; line-height: 1.35 }
    p { color: var(--muted); margin: 0; line-height: 1.7; text-wrap: balance }
  </style>
</head>
<body>
  <main>
    <header>
      <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
        <rect width="28" height="28" rx="8" fill="currentColor"/>
        <path d="M7 9l5 5-5 5m7 0h7" stroke="var(--panel)" stroke-width="2.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <strong>imdot</strong><span>Microsoft 登录</span>
    </header>
    <h1>${title}</h1>
    <p>${message}</p>
  </main>
</body>
</html>`;
}
