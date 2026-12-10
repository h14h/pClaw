/**
 * Everything this site says about itself: its name, the noun for one entry, the shelf's copy, and the share card's
 * colours. The Pinchy Pages fork (sites/pinchy-pages) keeps the same keys with its own values.
 */
export const BRAND = {
  /** Proper name, for <title> on the shelf, og:site_name and the share card. */
  name: "Grug Artifacts",
  /** The header wordmark, in two parts: the owner, then the shelf. */
  wordmark: ["grug", "artifacts"] as const,
  host: "grug.h14h.com",
  /** One entry on the shelf. */
  noun: { one: "artifact", many: "artifacts", title: "Artifacts" },
  description: "Research reports, comparisons, guides and tools, dug up and checked.",
  tagline: "Reports, comparisons, guides and tools, dug up and checked against sources.",
  empty: "Nothing carved yet. Ask Grug for a report, comparison, guide or tool and it lands here.",
  /** Quiet sign-off at the foot of every page. */
  signoff: "Dug up and checked by Grug",
  /** localStorage keys. */
  themeKey: "grug-theme",
  /** Browser chrome colour on phones, light then dark. */
  themeColor: ["#f6f3ec", "#14120f"] as const,
  og: {
    paper: "#f6f3ec",
    ink: "#1f1b16",
    muted: "#5c544a",
    soft: "#4a4239",
    accent: "#9a4a24",
    hairline: "rgba(31, 27, 22, 0.1)",
    wash: "rgba(31, 27, 22, 0.055)",
  },
} as const;
