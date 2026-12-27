export const catalog = [
  { id: "hype", name: "Hype", description: "Turn Markdown into slides." },
  { id: "omacharts", name: "OmaCharts", description: "Explore market charts." },
  { id: "omafeed", name: "OmaFeed", description: "Follow RSS feeds in one inbox." },
  { id: "omadesign", name: "OmaDesign", description: "Draw, paint and edit images." },
] as const;

export type AppId = typeof catalog[number]["id"];
export type AppAction = "add" | "remove" | "open";
export type AppState = "available" | "added" | "conflict";
export type AppStates = Record<AppId, AppState>;

export function isAppId(id: unknown): id is AppId {
  return catalog.some(app => app.id === id);
}
export function isAction(action: unknown): action is AppAction {
  return action === "add" || action === "remove" || action === "open";
}
