# Vendored Meowdown packages

Built from Meowdown fork commit `fd1d45fffc10fab4eb4ad484ed9f6b6efe7b5579`. Source file SHA-256: `926aceca859a1e00094b4786a2207a6679cc4b54c912d71b56cb9b5cd2c5d5b3`. The lockfile pins each archive's integrity.

| Package | SHA-256 |
| --- | --- |
| meowdown-markdown-0.78.0-fd1d45fffc10.tgz | `9056ba7365eb23c755ee72d1bea7f180ae990eb0ed0779652dd25fa83e0c0fb8` |
| meowdown-core-0.85.2-fd1d45fffc10.tgz | `b584c7c95160ff0aef2c4a2aa1531f8fafd96f5e18170bb383ef1889df8cdf07` |
| meowdown-react-0.85.4-fd1d45fffc10.tgz | `98c464e2d630f10f83789010bdce52217075cda3cb333411a39c5b47533a2bac` |

To refresh, run `node apps/desktop/scripts/vendor-meowdown.mjs /path/to/meowdown`, then `pnpm install`. Snapshot mode records local source content without creating a commit.
