import { defineAgent } from "@cursor/bdk";

// The relay calls the Grok Bot extension's tools directly over `bdk serve`'s local
// HTTP API (grokbot__ask / grokbot__check). This agent needs no tools of its own.
export default defineAgent({ tools: [] });
