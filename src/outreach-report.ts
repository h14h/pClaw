import { loadConfig, paths } from "./config.ts";
import { Outreach, summarize } from "./outreach.ts";

/** `pnpm outreach`: what follow-ups have been doing, and what the limits would have held. */
console.log(summarize(new Outreach({ file: paths.outreach, config: loadConfig().outreach }).records()));
