// Visningsnavne for brugere, der logger ind via IAP.
//
// WORKSPACE_USERS="e-mail:navn,e-mail:navn" fx "ane@akvarium.example:Ane Akvarist,akvariet@gmail.example:Akvariet"
// E-mails sammenlignes med små bogstaver og uden mellemrum. Står en bruger ikke på listen,
// vises e-mailadressens lokale del (»ane« for ane@akvarium.example).
// Uden IAP (lokal app, demo og test) bruges WORKSPACE_OWNER_NAME.

import { AppError } from "../db/errors";
import { workspaceConfig } from "./workspace";

type Env = Readonly<Record<string, string | undefined>>;

const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export function parseWorkspaceUsers(value: string | undefined): Map<string, string> {
  const users = new Map<string, string>();
  if (!value?.trim()) return users;
  for (const entry of value.split(",")) {
    const split = entry.indexOf(":");
    const email = (split < 0 ? entry : entry.slice(0, split)).trim().toLowerCase();
    const name = split < 0 ? "" : entry.slice(split + 1).trim();
    if (!emailPattern.test(email) || !name || name.length > 80) {
      throw new AppError("setup_required", "WORKSPACE_USERS skal være en kommasepareret liste af e-mail:navn.", 503);
    }
    users.set(email, name);
  }
  return users;
}

export function displayName(email: string | undefined, env: Env = process.env): string {
  if (!email) return workspaceConfig.ownerName;
  const normalized = email.trim().toLowerCase();
  return parseWorkspaceUsers(env.WORKSPACE_USERS).get(normalized) ?? (normalized.includes("@") ? normalized.slice(0, normalized.lastIndexOf("@")) : normalized);
}
