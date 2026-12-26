import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { styleText } from "node:util";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import {
  bearerPattern,
  hostName,
  loadConfig,
  parseConfig,
  port,
  snowTokenPattern,
  wsUrl,
  writes,
  type Config,
  type EmailConfig,
  type SmtpConfig,
} from "./config.js";
import { commit, envPath, localSettings, readLocal, updateEnv, type Update } from "./credentials.js";
import { doctor } from "./doctor.js";
import { PublicError, safeError } from "./errors.js";
import { httpEndpoint } from "./mcp.js";
import { bundledClientId, cacheKeyName, encryptedCache, type Login } from "./microsoft.js";
import { Questions } from "./prompts.js";
import { qqId, type Rule } from "./snowluma/filters.js";

const toId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(qqId);
const toPort = z.string().regex(/^\d+$/).transform(Number).pipe(port);
const writeNames = ["发送群消息", "发送私聊消息", "表态", "撤回消息"];
const randomKey = () => randomBytes(32).toString("base64url");

function heading(title: string) {
  console.log("\n" + styleText(["bold", "cyan"], title));
}

class Draft {
  readonly original: string | undefined;
  readonly config: Config;
  private readonly env: string | undefined;
  private readonly saved: ReturnType<typeof localSettings>;
  private readonly changes = new Map<string, string>();
  login?: Login;

  constructor(readonly file: string) {
    this.original = readLocal(file);
    this.config = this.original === undefined ? parseConfig({ version: 1 }) : loadConfig(file).config;
    this.env = readLocal(envPath(file));
    this.saved = localSettings(this.env ?? "");
  }

  value(name: string) {
    return process.env[name] ?? this.changes.get(name) ?? this.saved[name];
  }

  async credential(
    q: Questions,
    title: string,
    name: string,
    pattern: RegExp,
    hint: string,
    generate = false,
  ) {
    const current = this.value(name);
    const keep = current && pattern.test(current) && current.trim();
    const label = keep ? "回车保留" : generate ? "回车自动生成" : "可直接粘贴";
    const input = await q.credential(title + "（" + label + "）", (v) => {
      if (!v && (keep || generate)) return true;
      return v.trim() && pattern.test(v) ? true : hint;
    });
    if (!input && keep) return;
    this.changes.set(name, input || randomKey());
    if (process.env[name] !== undefined)
      console.log("  当前进程环境已设置 " + name + "，将优先使用该值。新值保存在 .env。");
  }

  save() {
    const config = parseConfig(this.config);
    const { mcp, snowluma, mandatory } = config;
    const email = mandatory?.email;
    const active = [
      mcp.transport === "http" && mcp.bearerEnv,
      snowluma && !snowluma.tokenFile && (snowluma.tokenEnv ?? "IMDOT_SNOWLUMA_TOKEN"),
      email?.provider === "smtp" && email.passwordEnv,
    ];
    const changes = new Map([...this.changes].filter(([name]) => active.includes(name)));
    const updates: Update[] = [];
    if (email?.provider === "microsoft" && this.login) {
      const key = this.value(cacheKeyName) ?? randomKey();
      if (!this.value(cacheKeyName)) changes.set(cacheKeyName, key);
      const dir = join(dirname(this.file), ".imdot");
      updates.push(encryptedCache({ dir, socket: join(dir, "daemon.sock") }, email, this.login.cache, key));
    }
    if (changes.size) updates.push(updateEnv(this.file, this.env, changes));
    updates.push({ path: this.file, before: this.original, after: JSON.stringify(config, null, 2) + "\n" });
    commit(updates);
    console.log("\n✓ 已保存 " + this.file);
    if (changes.size) console.log("✓ 凭证已保存到 " + envPath(this.file));
  }
}

async function ownerRules(q: Questions) {
  const rules: Rule[] = [];
  do {
    const scope = await q.choose(
      "哪些消息需要通知 Dot？",
      [
        { value: "private", name: "私聊" },
        { value: "mention", name: "指定群内 @我" },
        { value: "group", name: "指定群所有消息", description: "可能产生大量邮件。" },
      ],
      "mention",
    );
    const groupId = scope === "private" ? undefined : await q.ask("群号", toId, "请输入正整数群号。");
    const userId = await q.ask("限定发送者 QQ 号", z.union([toId, z.literal("")]), "留空不限发送者。", "");
    const contains = await q.ask(
      "正文须包含",
      z.string().max(200),
      "按字面匹配，区分大小写，留空不限正文。",
      "",
    );
    const common = { ...(userId && { user_id: userId }), ...(contains && { contains }) };
    if (groupId)
      rules.push({
        message_type: "group",
        group_id: groupId,
        ...(scope === "mention" && { at_self: true }),
        ...common,
      });
    else rules.push({ message_type: "private", ...common });
  } while (rules.length < 128 && (await q.yes("继续添加规则？")));
  return rules;
}

function signIn(clientId: string, method: "browser" | "device") {
  const worker = new Worker(new URL("./login-worker.js", import.meta.url), {
    workerData: { clientId, method },
  });
  return new Promise<Login>((resolve, reject) => {
    const cancel = () => reject(new PublicError("已取消本次登录，其他设置已保留。"));
    const timer = setTimeout(cancel, 15 * 60_000);
    process.once("SIGINT", cancel);
    worker.once("message", ({ login, error }) => (login ? resolve(login) : reject(new PublicError(error))));
    worker.once("error", () => reject(new PublicError("无法启动 Microsoft 登录。")));
    worker.once("exit", () => {
      clearTimeout(timer);
      process.off("SIGINT", cancel);
      reject(new PublicError("Microsoft 登录已中断。"));
    });
  }).finally(() => worker.terminate());
}

async function microsoftSetup(q: Questions, draft: Draft, existing?: EmailConfig) {
  const old = existing?.provider === "microsoft" ? existing : undefined;
  let clientId = old?.clientId ?? (draft.value("IMDOT_MICROSOFT_CLIENT_ID")?.trim() || bundledClientId);
  const remote =
    process.env.SSH_CONNECTION ||
    process.env.VSCODE_IPC_HOOK_CLI ||
    (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  for (;;) {
    const ready = z.guid().safeParse(clientId).success;
    if (!ready)
      console.log("  IMDOT_MICROSOFT_CLIENT_ID 格式无效。请选择 imdot 默认应用或输入自己的应用 ID。");
    const action = await q.choose(
      "Microsoft 登录",
      [
        ...(old ? [{ value: "keep" as const, name: "保留 " + old.owner + " 的授权" }] : []),
        ...(ready
          ? [
              { value: "browser" as const, name: "打开本机浏览器登录" },
              {
                value: "device" as const,
                name: "使用设备码登录",
                description: "可在另一台电脑或手机上登录。",
              },
            ]
          : []),
        ...(clientId !== bundledClientId ? [{ value: "default" as const, name: "使用 imdot 默认应用" }] : []),
        { value: "custom", name: "使用自己的 Microsoft 应用" },
        { value: "back", name: "返回邮箱选择" },
      ],
      old?.clientId === clientId ? "keep" : !ready ? "default" : remote ? "device" : "browser",
    );
    if (action === "back") return;
    if (action === "keep" && old) return old;
    if (action === "default") {
      clientId = bundledClientId;
      continue;
    }
    if (action === "custom") {
      clientId = await q.ask(
        "应用程序（客户端）ID",
        z.union([z.guid(), z.literal("")]),
        "从 Entra 应用注册中复制 GUID，留空返回。",
        "",
      );
      if (!clientId) return;
      continue;
    }
    if (action !== "browser" && action !== "device") continue;
    try {
      console.log("  等待 Microsoft 登录并授权 imdot 发送邮件…（Ctrl+C 返回）");
      const login = await signIn(clientId, action);
      console.log("✓ 已授权 " + login.owner);
      draft.login = login;
      const { clientId: id, owner, accountId, provider } = login;
      return { clientId: id, owner, accountId, provider, sentCopy: "provider" as const };
    } catch (error) {
      console.error("✗ " + safeError(error).message);
    }
  }
}

async function smtpSetup(q: Questions, draft: Draft, old?: SmtpConfig) {
  const host = await q.ask("SMTP 主机名", hostName, "例如 smtp.example.com，无需协议或端口。", old?.host);
  const tls = await q.choose(
    "传输加密",
    [
      { value: "implicit", name: "直接 TLS（通常为 465）" },
      { value: "starttls", name: "STARTTLS（通常为 587）" },
    ],
    old?.tls,
  );
  const smtpPort = await q.ask(
    "SMTP 端口",
    toPort,
    "端口范围 1–65535。",
    tls === old?.tls ? String(old.port) : tls === "implicit" ? "465" : "587",
  );
  const owner = await q.ask("你的发件邮箱", z.email(), "填写 Dot 能识别的所有者邮箱。", old?.owner);
  const username = await q.ask(
    "SMTP 登录名",
    z.string().min(1).max(255),
    "通常为完整邮箱名。",
    old?.owner === owner ? (old.username ?? owner) : owner,
  );
  const passwordEnv = old?.passwordEnv ?? "IMDOT_SMTP_PASSWORD";
  await draft.credential(q, "SMTP 密码或授权码", passwordEnv, /^[^\r\n\0]+$/, "请输入单行密码或授权码。");
  return { provider: "smtp" as const, host, port: smtpPort, tls, owner, username, passwordEnv };
}

async function emailSetup(q: Questions, draft: Draft) {
  const previous = draft.config.mandatory;
  const old = previous?.email;
  for (;;) {
    const provider = await q.choose(
      "发件服务商",
      [
        {
          value: "microsoft",
          name: "Microsoft Outlook / Hotmail / Microsoft 365",
          description: "登录 Microsoft，授权通过 Graph 发信。",
        },
        { value: "gmail", name: "Gmail", disabled: "暂未开放" },
        { value: "smtp", name: "其他邮箱 · SMTP", description: "输入服务器设置和密码或授权码。" },
        { value: "skip", name: previous ? "保留原配置" : "暂不启用邮件" },
      ],
      old?.provider,
    );
    if (provider === "skip") return;
    const sender =
      provider === "microsoft"
        ? await microsoftSetup(q, draft, old)
        : await smtpSetup(q, draft, old?.provider === "smtp" ? old : undefined);
    if (!sender) continue;
    const dot = await q.ask(
      "Dot 收件邮箱",
      z.email().refine((v) => v.toLowerCase() !== sender.owner.toLowerCase()),
      "在 Dot 通信设置中核对收件地址，应与发件人不同。",
      old?.dot,
    );
    const delivery =
      sender.provider === "microsoft"
        ? sender
        : {
            ...sender,
            sentCopy: await q.choose(
              "发件副本",
              [
                { value: "provider", name: "由服务商管理" },
                { value: "bcc-owner", name: "额外密送给自己" },
              ],
              old?.sentCopy,
            ),
          };
    const includeText = await q.yes("附带外部消息正文预览？", old?.includeText);
    const rules =
      previous && (await q.yes("保留已有的 " + previous.rules.length + " 条通知规则？", true))
        ? previous.rules
        : await ownerRules(q);
    draft.config.mandatory = { email: { ...delivery, dot, includeText }, rules };
    return;
  }
}

async function setupMcp(q: Questions, draft: Draft) {
  const { mcp } = draft.config;
  mcp.transport = await q.choose(
    "MCP 接入方式",
    [
      { value: "stdio", name: "stdio", description: "由本机 MCP 客户端启动。" },
      {
        value: "http",
        name: "Streamable HTTP",
        description: "pnpm start 自动监听 127.0.0.1，使用独立 Bearer。",
      },
    ],
    mcp.transport,
  );
  if (mcp.transport === "http") {
    mcp.port = await q.ask("本机监听端口", toPort, "范围 1–65535。", String(mcp.port));
    await draft.credential(
      q,
      "HTTP Bearer",
      mcp.bearerEnv,
      bearerPattern,
      "请粘贴至少 32 个随机字符，不含 Bearer 前缀。",
      true,
    );
  }
}

async function setupQQ(q: Questions, draft: Draft) {
  const old = draft.config.snowluma;
  heading("SnowLuma · 正向 WebSocket");
  const url = await q.ask(
    "WS 地址",
    wsUrl,
    "本机可用 ws://127.0.0.1:3001/，远程使用 wss://域名/ws，不含密码、查询参数或片段。",
    old?.url ?? "ws://127.0.0.1:3001/",
  );
  const selfId = await q.ask(
    "SnowLuma 登录的 QQ 号",
    toId,
    "用于核对登录账号及识别 @本人。",
    old?.selfId?.toString(),
  );
  const tokenEnv = old?.tokenEnv ?? "IMDOT_SNOWLUMA_TOKEN";
  const tokenFile =
    old?.tokenFile && (await q.yes("继续使用原有令牌文件？", true)) ? old.tokenFile : undefined;
  if (!tokenFile)
    await draft.credential(
      q,
      "SnowLuma 访问令牌",
      tokenEnv,
      snowTokenPattern,
      "请粘贴不含 Bearer 前缀的访问令牌，长度不超过 4096 个可见 ASCII 字符。",
    );
  const enabled = await q.multi(
    "允许的写操作（不选即只读）",
    writes.map((value, i) => ({ value, name: writeNames[i]! })),
    old?.writes ?? [],
  );
  draft.config.snowluma = {
    url,
    selfId,
    ...(tokenFile ? { tokenFile } : { tokenEnv }),
    writes: enabled,
    timeoutMs: old?.timeoutMs ?? 10_000,
    events: old?.events ?? true,
    callbackHosts: old?.callbackHosts,
  };
}

async function setupEvents(q: Questions, config: Config) {
  const qq = config.snowluma!;
  qq.events = await q.yes("允许 Agent 使用 MCP Events？", qq.events);
  if (!qq.events) return;
  const hosts = await q.ask(
    "限制回调域名",
    z
      .string()
      .transform((v) => (v ? v.split(",").map((h) => h.trim()) : []))
      .pipe(z.array(hostName).max(32)),
    "用半角逗号分隔完整域名，留空允许通过验证的公网 HTTPS 回调。",
    qq.callbackHosts?.join(",") ?? "",
  );
  qq.callbackHosts = hosts.length ? hosts : undefined;
}

async function firstSetup(q: Questions, draft: Draft) {
  heading("接入方式");
  const platform = await q.choose("IM 平台", [
    { value: "qq", name: "QQ · SnowLuma", description: "通过已授权的正向 WebSocket 连接。" },
    { value: "none", name: "暂不接入平台", description: "先验证空 MCP 服务。" },
  ]);
  await setupMcp(q, draft);
  if (platform === "none") return;
  await setupQQ(q, draft);
  heading("独立通知");
  await setupEvents(q, draft.config);
  if (await q.yes("启用所有者指定的邮件通知？")) await emailSetup(q, draft);
}

async function review(q: Questions, draft: Draft): Promise<boolean> {
  const config = draft.config;
  let editing = !!draft.original;
  for (;;) {
    const qq = config.snowluma;
    const email = config.mandatory?.email;
    heading("核对配置");
    console.log(
      "  MCP    " +
        config.mcp.transport +
        (config.mcp.transport === "http" ? " · 127.0.0.1:" + config.mcp.port : ""),
    );
    console.log(
      "  QQ     " +
        (qq
          ? (qq.selfId ?? "自动识别") + " · " + (qq.writes.length ? qq.writes.length + " 项写权限" : "只读")
          : "未接入"),
    );
    console.log("  事件   " + (qq?.events ? "已启用" : "关闭"));
    console.log("  邮件   " + (email ? email.provider + " · " + email.owner + " → " + email.dot : "关闭"));
    const action = await q.choose(
      "下一步",
      [
        { value: "check", name: "保存并检查连接", description: "校验授权，不发消息或邮件。" },
        { value: "save", name: "仅保存配置" },
        { value: "mcp", name: "修改 MCP 接入方式" },
        { value: "qq", name: qq ? "修改 QQ 连接与权限" : "接入 QQ" },
        ...(qq
          ? [
              { value: "events" as const, name: "修改 MCP Events" },
              { value: "email" as const, name: "配置邮件或重新授权" },
            ]
          : []),
        ...(email
          ? [
              { value: "rules" as const, name: "重新设置邮件规则" },
              { value: "disable" as const, name: "关闭邮件通知" },
            ]
          : []),
        { value: "cancel", name: "放弃修改并退出" },
      ],
      editing ? "mcp" : "save",
    );
    editing = false;
    switch (action) {
      case "save":
        return false;
      case "check":
        return true;
      case "mcp":
        await setupMcp(q, draft);
        break;
      case "qq":
        await setupQQ(q, draft);
        break;
      case "events":
        await setupEvents(q, config);
        break;
      case "email":
        await emailSetup(q, draft);
        break;
      case "rules":
        config.mandatory!.rules = await ownerRules(q);
        break;
      case "disable":
        config.mandatory = undefined;
        draft.login = undefined;
        break;
      case "cancel":
        throw new PublicError("已取消，当前修改未保存。");
    }
  }
}

export async function wizard(filename: string) {
  const file = resolve(filename);
  if (file === envPath(file)) throw new PublicError("配置文件不能与 .env 同名。");
  heading("imdot  ·  I'm Dot. Everywhere.");
  console.log("  凭证可直接粘贴，输入时隐藏。文本项输入 ? 查看帮助，Ctrl+C 取消。");
  const q = new Questions();
  try {
    let draft = new Draft(file);
    if (draft.original !== undefined) {
      if (!q.interactive || !(await q.yes("配置已存在，进入修改模式？")))
        throw new PublicError("配置已存在，未覆盖。");
    } else await firstSetup(q, draft);
    for (;;) {
      const probe = q.interactive ? await review(q, draft) : await q.yes("保存后检查连接？");
      draft.save();
      const ctx = loadConfig(file);
      const { snowluma, mcp } = ctx.config;
      const path = "'" + file.replaceAll("'", "'\\''") + "'";
      const configArg = file === resolve("imdot.json") ? "" : " -c " + path;
      if (snowluma || mcp.transport === "http") console.log("启动服务  pnpm start" + configArg);
      if (mcp.transport === "http") {
        console.log("MCP 地址  " + httpEndpoint(mcp.port));
        console.log("客户端认证  Bearer 令牌取自 " + mcp.bearerEnv);
      } else {
        console.log("MCP 客户端启动命令  node dist/cli.js mcp -c " + path);
      }
      if (snowluma) console.log("查看状态  pnpm run status" + configArg);
      console.log("连接检查  pnpm run doctor" + configArg);
      console.log("图文配置见 docs/setup.md，客户端接入和常驻部署见 docs/deployment.md。\n");
      for (;;) {
        try {
          await doctor(ctx, !probe);
          return;
        } catch (error) {
          if (!q.interactive) throw error;
          const action = await q.choose("连接检查未通过，配置已保存", [
            { value: "edit", name: "返回修改" },
            { value: "retry", name: "重试检查" },
            { value: "exit", name: "保留配置并退出" },
          ]);
          if (action === "exit") throw error;
          if (action === "edit") break;
        }
      }
      draft = new Draft(file);
    }
  } catch (error) {
    if (error instanceof Error && error.name === "ExitPromptError")
      throw new PublicError("已取消，当前修改未保存。");
    throw error;
  } finally {
    q.close();
  }
}
