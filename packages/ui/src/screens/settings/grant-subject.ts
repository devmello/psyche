import type { Grant } from "@psyche/protocol";
import { t } from "../../i18n/core.ts";
import { parseSendGrantKey, splitRecipients } from "../../lib/send-grant.ts";

/** The trusted-site entry of a grant ("Always for this site"), or null for any other grant. */
export function trustedSiteOf(
  g: Grant,
): { origin: string; display: string; subdomains: boolean } | null {
  const o = (g.subject as Record<string, unknown>).trustedSite;
  if (g.kind !== "new_origin" || typeof o !== "object" || o === null) return null;
  const { origin, subdomains } = o as { origin?: unknown; subdomains?: unknown };
  if (typeof origin !== "string") return null;
  return { origin, display: origin.replace(/^https:\/\//, ""), subdomains: subdomains === true };
}

/**
 * The full executable path of a host-program grant, for a second line under `grantSubject`: the
 * subject shows the basename only, which makes `/tmp/x/git` look like `/usr/bin/git`. Null otherwise.
 */
export function grantExecutable(g: Grant): string | null {
  const hp = g.subject.hostProgram as { executable?: unknown } | null | undefined;
  return g.kind === "exec_host" && hp && typeof hp.executable === "string" ? hp.executable : null;
}

/** One line naming exactly what a grant covers. */
export function grantSubject(g: Grant): string {
  const s = g.subject;
  const text = (k: string) => (typeof s[k] === "string" ? (s[k] as string) : null);
  const trusted = trustedSiteOf(g);
  if (trusted !== null)
    return trusted.subdomains
      ? t("settings.permissions.subject.trustedSiteSubdomains", { origin: trusted.display })
      : trusted.display;
  if (g.kind === "new_origin")
    return t("settings.permissions.subject.origin", {
      origin: (text("origin") ?? g.grantKey).replace(/^https?:\/\//, ""),
      access: text("access") ?? "r",
    });
  // The standing grant for meeting-prep notes covers one title class, so it says so (security §3.5).
  if (g.kind === "connector_action" && text("titlePrefix") === "Prep:")
    return t("settings.permissions.subject.prepNotes");
  if (g.kind === "connector_action" || g.kind === "mcp_tool")
    return text("action") ?? text("tool") ?? g.grantKey;
  // "Always allow <program> in <folder>": the binary's name and the folder it is bound to.
  const hp = s.hostProgram as
    | { executable?: unknown; folder?: unknown; argv?: unknown }
    | null
    | undefined;
  if (g.kind === "exec_host" && hp && typeof hp.executable === "string") {
    const folder = typeof hp.folder === "string" ? hp.folder : "";
    if (Array.isArray(hp.argv)) {
      return t("settings.permissions.subject.hostProgramExact", {
        program: (hp.argv as unknown[]).join(" "),
        folder,
      });
    }
    return t("settings.permissions.subject.hostProgram", {
      program: hp.executable.split("/").pop() ?? hp.executable,
      folder,
    });
  }
  if (g.kind === "exec" && Array.isArray(s.argv)) {
    const argv = (s.argv as unknown[]).join(" ");
    const cwd = text("cwd");
    return cwd ? t("settings.permissions.subject.execIn", { argv, cwd }) : argv;
  }
  if (g.kind === "send_email") {
    // The broker stores `target` (the recipient set) and the account in the grant key; a send
    // grant never reads as "any recipient".
    const target = s.target as { kind?: unknown; value?: unknown } | undefined;
    const key = parseSendGrantKey(g.grantKey);
    const recipients =
      target?.kind === "recipient" && typeof target.value === "string"
        ? splitRecipients(target.value)
        : (key?.recipients ?? []);
    if (recipients.length === 0) return g.grantKey;
    const list = recipients.join(", ");
    const account = text("account") ?? key?.account ?? null;
    return account
      ? t("settings.permissions.subject.emailFrom", { recipients: list, account })
      : t("settings.permissions.subject.emailTo", { recipient: list });
  }
  if (g.kind === "calendar_write") {
    const id = text("calendarId")?.trim();
    return id
      ? t("settings.permissions.subject.calendarNamed", { id })
      : t("settings.permissions.subject.calendar");
  }
  return g.grantKey;
}
