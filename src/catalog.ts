import type { Config } from "./config.js";
import { eventDefinitions } from "./events/protocol.js";
import { notificationEvent } from "./notifications/event.js";
import { listenTools } from "./notifications/listen-tools.js";
import { notificationTools } from "./notifications/tools.js";
import { toolCatalog } from "./snowluma/tools.js";
import { telegramCatalog } from "./telegram/tools.js";
import { telegramEventDefinitions } from "./telegram/events.js";

export function catalog(config: Config, oauth = false) {
  const tools = [
    ...toolCatalog(config.snowluma),
    ...telegramCatalog(config.telegram),
    ...notificationTools(config),
    ...listenTools(config),
  ];
  const events = [
    ...(config.snowluma?.events ? eventDefinitions : []),
    ...(config.telegram?.events ? telegramEventDefinitions : []),
    ...(config.notifications ? [notificationEvent] : []),
  ];
  const securitySchemes = [{ type: "oauth2", scopes: ["imdot"] }];
  return {
    tools: oauth ? tools.map((tool) => ({ ...tool, _meta: { ...tool._meta, securitySchemes } })) : tools,
    events,
  };
}
