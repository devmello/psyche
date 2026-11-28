import { activeI18n, t } from "../../i18n/core.ts";

/** Money and token formatting, kept apart from the Usage section so the run timeline need not load it. */
/** US dollars in the region format; amounts under 10 cents keep a third digit. */
export function usd(n: number): string {
  const digits = n < 0.1 && n > 0 ? 3 : 2;
  return activeI18n().number(n, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function tokens(n: number): string {
  const i18n = activeI18n();
  if (n >= 1_000_000)
    return t("settings.usage.millions", {
      n: i18n.number(n / 1_000_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    });
  if (n >= 1000) return t("settings.usage.thousands", { n: i18n.number(Math.round(n / 1000)) });
  return i18n.number(n);
}
