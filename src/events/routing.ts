import { matches, type SnowEvent } from "../snowluma/filters.js";
import { telegramMatches, type TelegramEvent } from "../telegram/events.js";
import type { SubscriptionRule } from "./protocol.js";

// Route to the native filter. Never translate one platform's IDs or fields to another's.
export type IncomingEvent = SnowEvent | TelegramEvent;
export function matchesEvent(rule: SubscriptionRule, event: IncomingEvent): boolean {
  return "telegram" in event
    ? "telegram" in rule && telegramMatches(rule, event)
    : !("telegram" in rule) && matches(rule, event);
}
