// Shared client-side helpers for cooperation web tabs (extracted from web.js).

export const COOPERATION_TABS = Object.freeze([
  "quota",
  "news",
  "prompts",
  "conversations",
  "queue",
  "changes",
  "preview",
  "mcp",
]);

export function isOptionalTab(tab) {
  return tab === "news" || tab === "mcp";
}
