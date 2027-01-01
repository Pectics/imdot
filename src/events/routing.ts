import { matches, type SnowEvent } from "../snowluma/filters.js";
import { telegramMatches, type TelegramEvent } from "../telegram/events.js";
import { eventName, type SubscriptionRule } from "./protocol.js";

// Route to the native filter. Never translate one platform's IDs or fields to another's.
export type IncomingEvent = SnowEvent | TelegramEvent;
export function matchesEvent(rule: SubscriptionRule, event: IncomingEvent): boolean {
  if ("notification" in rule) return false;
  return "telegram" in event
    ? "telegram" in rule && telegramMatches(rule, event)
    : !("telegram" in rule) && matches(rule, event);
}

export function sourceName(event: IncomingEvent) {
  if ("telegram" in event) return "telegram." + event.telegram;
  if ("text" in event) return eventName({ message_type: "group_id" in event.data ? "group" : "private" });
  return eventName(event.data);
}
