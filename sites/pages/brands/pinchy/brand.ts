/**
 * Everything this site says about itself: its name, the noun for one entry, the shelf's copy, and the share card's
 * colours. Every brand in brands/ has the same keys.
 */
export const BRAND = {
  /** Proper name, for <title> on the shelf, og:site_name and the share card. */
  name: "Pinchy Pages",
  /** The header wordmark, in two parts: the owner, then the shelf. */
  wordmark: ["pinchy", "pages"] as const,
  host: "pinchy.h14h.link",
  /** One entry on the shelf. */
  noun: { one: "page", many: "pages", title: "Pages" },
  description: "Research reports, comparisons, guides and tools Pinchy brought back.",
  tagline: "Reports, comparisons, guides and tools Pinchy went out and brought back.",
  empty: "Nothing washed up yet. Ask Pinchy for a report, comparison, guide or tool and it lands here.",
  /** Quiet sign-off at the foot of every page. */
  signoff: "Found and checked by Pinchy",
  /** localStorage keys. */
  themeKey: "pinchy-theme",
  shelfKey: "pinchy-shelf",
  /** Scratch tally marks beside the shelf's count. */
  tally: false,
  /** Browser chrome colour on phones, light then dark. */
  themeColor: ["#fbf7ef", "#0d1619"] as const,
  /** The second polish pass (POLISH.md): its name, and the goal `page polish` gives it. */
  polish: {
    name: "tighten",
    goal: "Tighten pass: target ~20-35% tighter prose in plain, warm, direct English. Full sentences; no fragments, no telegraphese.",
  },
  og: {
    paper: "#fbf7ef",
    ink: "#18252a",
    muted: "#53636a",
    soft: "#3a4a50",
    accent: "#0b6f80",
    coral: "#d9532f",
    hairline: "rgba(24, 37, 42, 0.1)",
    wash: "rgba(24, 37, 42, 0.055)",
  },
} as const;
