# codex-acp (vendored)

`codex-acp.mjs` lets the app talk to the Codex on the user's PC over the Agent Client Protocol. It is `dist/index.js` of
the npm package [@agentclientprotocol/codex-acp 2.16.1](https://www.npmjs.com/package/@agentclientprotocol/codex-acp/v/2.16.1)
([source](https://github.com/agentclientprotocol/codex-acp), Apache-2.0, `LICENSE`), unchanged but for its name:

sha256 `a9ba016bbf8fff2ff4f070bd9937d143660838f0612133dfb73793cc47291df3`

It is here rather than in `package.json` because the package brings a whole Codex (about 500MB) with it, which the app
does not use: `CODEX_PATH` names the user's own. `scripts/release.mjs` checks the hash.

To move to another version, replace the file, and update this page, the hash in `scripts/release.mjs` and the lowest
Codex version in `src/core/providers.ts` (the one the package depends on).
