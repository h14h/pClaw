/**
 * Everything this site says about itself: its name, the noun for one entry, the shelf's copy, and the share card's
 * colours. Every brand in brands/ has the same keys.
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
  shelfKey: "grug-shelf",
  /** Scratch tally marks beside the shelf's count. */
  tally: true,
  /** Browser chrome colour on phones, light then dark. */
  themeColor: ["#f6f3ec", "#14120f"] as const,
  /** The second polish pass (POLISH.md): its name, and the goal `page polish` gives it. */
  polish: {
    name: "ultracave",
    goal: "True compression + ultracave voice pass: target ~30-50% tighter prose with crisp grugbrain.dev-style punchy rhythm.",
  },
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
