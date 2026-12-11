# Third-party code in this repository

Code that is copied or ported into this repository, rather than installed from
npm, is listed in `vendored.json`, with its license file beside it.
`scripts/gen-third-party-notices.js` and `scripts/generate-sbom.mjs` read that
list, so the shipped notices and the SBOM include it.
