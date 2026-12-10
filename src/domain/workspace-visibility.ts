const retiredWorkspaces = new Set(["experiments", "media-mix", "models", "scenarios"]);
const retiredRules = new Set(["experiment_ready", "model_stale", "seo_deadline", "journey_delivery"]);
export const retiredJobKinds = ["experiment_design", "experiment_analyse", "model_audit", "model_fit", "scenario_simulate", "scenario_optimise"] as const;
export function isRetiredJob(kind: string) {
  return (retiredJobKinds as readonly string[]).includes(kind);
}

export function isRetiredWorkspace(path: unknown) {
  return typeof path === "string" && retiredWorkspaces.has(path.replace(/^\//, "").split(/[/?#]/, 1)[0]);
}

export function isRetiredAction(data: Record<string, unknown>) {
  return isRetiredWorkspace(data.objectRoute) || data.origin === "experiment" || retiredRules.has(String(data.rule))
    || (data.origin === "rule" && data.objectRoute === "/seo" && data.type === "Publicering" && data.objectKind !== "seo_check");
}

export function isRetiredSetting(data: Record<string, unknown>) {
  return isRetiredWorkspace(data.route)
    || (data.kind === "custom_field" && ["experiment", "experiments", "seo_plan", "seo", "publication_plan", "journey"].includes(String(data.entityType ?? data.entity)))
    || data.kind === "seo_policy" || (data.kind === "rule" && retiredRules.has(String(data.rule)));
}

export function isRetiredReport(data: Record<string, unknown>) {
  return data.template === "experiment" || data.template === "media_mix";
}
