# Vendored Meowdown packages

Built from Meowdown fork commit `c34b01d79c09283a0b656356a10a334511d26236`. Source file SHA-256: `90a380eae8d1b2ca27ecc5d1642826fd6c33069564abda3226347fd465cc8630`. The lockfile pins each archive's integrity.

| Package | SHA-256 |
| --- | --- |
| meowdown-markdown-0.78.0-c34b01d79c09.tgz | `676832d9ed3cebf772d2ff9116a17afe9294b75911d70248872469623d2ea5af` |
| meowdown-core-0.87.1-c34b01d79c09.tgz | `ff18408e743555647f2f5d5d7dc63cec158a38b49891f2e819769ff8c1281754` |
| meowdown-react-0.85.7-c34b01d79c09.tgz | `c9a267b846e7a110480eeae1050decc332f105e70bb3f2272207e6698a35f94a` |

To refresh, run `node apps/desktop/scripts/vendor-meowdown.mjs /path/to/meowdown`, then `pnpm install`. Snapshot mode records local source content without creating a commit.
