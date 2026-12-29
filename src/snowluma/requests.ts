import { randomUUID } from "node:crypto";
import { z } from "zod";
import { invalid, PublicError } from "../errors.js";
import { eventTime, qqId } from "./filters.js";
import type { Args } from "./extended/spec.js";

const ttl = 15 * 60_000;
const flag = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\s\x00-\x1f\x7f]+$/);
const subtype = z.enum(["add", "invite"]);
const identity = z.int().nonnegative().optional();
const status = z.enum(["known", "unknown"]).optional();
const request = z.object({
  post_type: z.literal("request"),
  self_id: qqId,
  time: eventTime,
  request_type: z.enum(["friend", "group"]),
  user_id: identity,
  comment: z.string().max(4096).optional(),
  flag,
  group_id: qqId.optional(),
  sub_type: subtype.optional(),
  invited_id: identity,
  request_id: qqId.optional(),
});
const groupRow = z.object({
  group_id: qqId,
  checked: z.boolean(),
  flag,
  request_id: qqId,
  requester_uin: identity,
  target_uin: identity,
  target_status: status,
  invitor_uin: identity,
  invitor_status: status,
});
const doubtRow = z.object({ uid: flag, user_id: identity, reqTime: eventTime });
const inboxReads = new Set([
  "get_doubt_friends_add_request",
  "get_group_system_msg",
  "get_group_ignored_notifies",
  "get_group_ignore_add_request",
]);
const privateFields = new Set(["uid", "flag", "approval_id", "expires_at", "sub_type"]);

// All documented inbox fields are scalar. Keep useful details even if an
// identity is missing, but never surface a native handle or a nested copy.
function visibleFields(row: unknown): Args {
  if (!row || typeof row !== "object" || Array.isArray(row)) return {};
  return Object.fromEntries(
    Object.entries(row).filter(
      ([key, value]) =>
        !privateFields.has(key) &&
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean"),
    ),
  );
}
const actions = {
  friend: "set_friend_add_request",
  group: "set_group_add_request",
  doubt: "set_doubt_friends_add_request",
} as const;
type Observation = {
  kind: keyof typeof actions;
  flag: string;
  target: number;
  // Applicant, invitee, or inviter for a self-invitation. Zero is display-only.
  person: number;
  inviter?: number;
  subType?: "add" | "invite";
  time?: number;
  event?: Args;
};
type Ticket = Observation & {
  blocked: boolean;
  id?: string;
  expires: number;
};

// The native friend flag can be a reusable user UID. Only accept a short-lived
// local handle tied to an authenticated observation, never a model-supplied UID.
export class RequestInbox {
  // Only live events can reconstruct the ordinary friend inbox. Listing group
  // history must not evict them. A canonical group flag still has just one row.
  private readonly live = new Map<string, Ticket>();
  private readonly history = new Map<string, Ticket>();
  private timer?: NodeJS.Timeout;

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.live.clear();
    this.history.clear();
  }
  private prune(now: number) {
    let next = Infinity;
    for (const rows of [this.live, this.history])
      for (const [key, row] of rows) {
        if (row.expires <= now) rows.delete(key);
        else next = Math.min(next, row.expires);
      }
    return next;
  }
  private schedule(delay = ttl) {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = Date.now();
      const next = this.prune(now);
      if (next < Infinity) this.schedule(next - now);
    }, delay);
    this.timer.unref();
  }
  private store(key: string, row: Ticket) {
    this.live.delete(key);
    this.history.delete(key);
    const rows = row.event ? this.live : this.history;
    if (rows.size >= 256) rows.delete(rows.keys().next().value!);
    rows.set(key, row);
    if (!this.timer) this.schedule();
  }
  private remember(item: Observation, handled = false) {
    const now = Date.now();
    this.prune(now);
    const key = item.kind + ":" + item.flag;
    const old = this.live.get(key) ?? this.history.get(key);
    if (old) {
      if (handled) {
        old.id = undefined;
        old.event = undefined;
        old.blocked = true;
        return;
      }
      // Only reusable flags carry a generation timestamp. Canonical group
      // flags already contain the sequence and never rotate on redelivery.
      if (old.blocked || (old.time ?? 0) > (item.time ?? 0)) return;
      if (
        (old.person && item.person && old.person !== item.person) ||
        (old.inviter && item.inviter && old.inviter !== item.inviter) ||
        old.subType !== item.subType
      ) {
        // A native handle bound to conflicting people cannot be trusted again
        // until it has left this short-lived store.
        old.id = undefined;
        old.blocked = true;
        return;
      }
      if (old.time === item.time && !item.person) {
        // An unresolved group participant cannot confirm the earlier ticket.
        if (item.kind === "group") old.id = undefined;
        return;
      }
      if (old.time === item.time && old.person) {
        old.inviter ||= item.inviter;
        if (old.time !== undefined && item.event && old.event && old.event.comment !== item.event.comment)
          old.id = undefined;
        if (old.id && item.event && !old.event) this.store(key, { ...old, event: item.event });
        return old.id;
      }
    }
    const id = !handled && item.person ? randomUUID() : undefined;
    this.store(key, { ...item, id, blocked: handled, expires: now + ttl });
    return id;
  }

  observe(value: unknown, selfId: number) {
    const parsed = request.safeParse(value);
    if (!parsed.success || parsed.data.self_id !== selfId) return;
    const {
      flag,
      request_type: kind,
      group_id,
      sub_type,
      user_id = 0,
      comment,
      time,
      invited_id,
    } = parsed.data;
    const event = { request_type: kind, user_id, time, comment };
    if (kind === "friend") {
      if (group_id || sub_type || invited_id || user_id === selfId) return;
      this.remember({ kind, flag, target: user_id, person: user_id, time, event });
    } else if (group_id && sub_type) {
      const type = groupType(flag, group_id, parsed.data.request_id);
      if (type) {
        if (sub_type !== (type === 1 ? "add" : "invite")) return;
      } else {
        const legacy = /^(add|invite):([1-9]\d*):[^:]+$/.exec(flag);
        if (!legacy || legacy[1] !== sub_type || legacy[2] !== String(group_id)) return;
      }
      this.remember({
        kind,
        flag,
        target: group_id,
        person: livePerson(parsed.data, type),
        inviter: sub_type === "invite" ? user_id : undefined,
        subType: sub_type,
        time: type ? undefined : time,
        event: { ...event, group_id, sub_type, invited_id },
      });
    }
  }

  list({ request_type, user_id, group_id, sub_type, offset, count }: Args) {
    this.prune(Date.now());
    const start = typeof offset === "number" ? offset : 0;
    return [...this.live.values()]
      .reverse()
      .filter(
        (row) =>
          row.event &&
          (!request_type || row.kind === request_type) &&
          (user_id === undefined || row.event.user_id === user_id) &&
          (group_id === undefined || row.event.group_id === group_id) &&
          (sub_type === undefined || row.subType === sub_type),
      )
      .slice(start, start + (typeof count === "number" ? count : 50))
      .map((row) => ({
        ...row.event,
        ...(row.id && { approval_id: row.id }),
        expires_at: new Date(row.expires).toISOString(),
      }));
  }

  decorate(action: string, data: unknown) {
    if (!inboxReads.has(action)) return data;
    if (!Array.isArray(data)) throw new PublicError("SnowLuma 申请列表格式异常，未生成审批编号。");
    const results = data.map<Args>((row) => {
      const visible = visibleFields(row);
      if (action === "get_group_ignore_add_request") return visible;
      if (action === "get_doubt_friends_add_request") {
        const parsed = doubtRow.safeParse(row);
        if (!parsed.success) return visible;
        const { user_id = 0, uid, reqTime } = parsed.data;
        const approval_id = this.remember({
          kind: "doubt",
          target: user_id,
          person: user_id,
          flag: uid,
          time: reqTime,
        });
        return { ...visible, approval_id };
      }
      const parsed = groupRow.safeParse(row);
      if (!parsed.success) return visible;
      const { group_id, request_id, checked, flag } = parsed.data;
      const type = groupType(flag, group_id, request_id);
      if (!type) return visible;
      const sub_type = type === 1 ? "add" : "invite";
      const person = groupPerson(parsed.data, type, action === "get_group_system_msg");
      const approval_id = this.remember(
        {
          kind: "group",
          target: group_id,
          person,
          flag,
          subType: sub_type,
          inviter: type === 22 ? parsed.data.invitor_uin : undefined,
        },
        checked,
      );
      return { ...visible, sub_type, approval_id };
    });
    // A later item in this page can invalidate a previously decorated row.
    const valid = new Set([...this.live.values(), ...this.history.values()].map((row) => row.id));
    for (const result of results)
      if (typeof result.approval_id !== "string" || !valid.has(result.approval_id)) delete result.approval_id;
    return results;
  }

  consume(action: string, params: Args): Args {
    this.prune(Date.now());
    const row = [...this.live.values(), ...this.history.values()].find(
      (t) => t.id !== undefined && t.id === params.approval_id,
    );
    const target = row?.kind === "group" ? params.group_id : params.user_id;
    if (
      !row ||
      !row.person ||
      actions[row.kind] !== action ||
      (row.kind === "group" ? params.user_id : params.group_id) !== undefined ||
      row.target !== target ||
      row.subType !== params.sub_type ||
      typeof params.approve !== "boolean"
    )
      return invalid("申请编号已失效或与处理对象不符。请重新核对申请，未提交。");
    // Consume synchronously before the first wire attempt, even on timeout.
    row.id = undefined;
    row.event = undefined;
    return {
      flag: row.flag,
      approve: params.approve,
      ...(row.kind === "group" && {
        sub_type: row.subType,
        ...(params.reason !== undefined && { reason: params.reason }),
      }),
    };
  }
}

function groupType(flag: string, group: number, sequence?: number) {
  const parts = /^slreq:1:([1-9]\d*):([1-9]\d*):(1|2|22):[01]$/.exec(flag);
  if (
    !parts ||
    !Number.isSafeInteger(Number(parts[1])) ||
    parts[2] !== String(group) ||
    (sequence !== undefined && parts[1] !== String(sequence))
  )
    return;
  return Number(parts[3]);
}

function livePerson(row: z.output<typeof request>, type?: number) {
  const { user_id, invited_id, self_id } = row;
  if (!user_id || user_id === self_id) return 0;
  if (row.sub_type === "add") return invited_id ? 0 : user_id;
  if (type === 2) return !invited_id || invited_id === self_id ? user_id : 0;
  if (!invited_id) return 0;
  if (invited_id === self_id) return type === 22 ? 0 : user_id;
  return invited_id;
}

function groupPerson(row: z.output<typeof groupRow>, type: number, system: boolean) {
  // For a self-invitation, the actor is the inviter. In the filtered list
  // requester_uin always represents the invitee, even for this type.
  if (type === 2) {
    if (row.invitor_status === "unknown") return 0;
    const requester = system ? row.requester_uin : undefined;
    if (row.invitor_uin && requester && row.invitor_uin !== requester) return 0;
    return row.invitor_uin || requester || 0;
  }
  if (row.target_status === "unknown") return 0;
  if (row.target_uin && row.requester_uin && row.target_uin !== row.requester_uin) return 0;
  return row.target_uin ?? row.requester_uin ?? 0;
}
