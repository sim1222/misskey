# mfm-js for the client

This is `sim1222/mfm.js` at `adba7ad3bfbd1779b46314f3eef52f301fd0d6c9`: `mfm-js@0.23.0` and the `dlsite` node, with its
MIT license. `upstream-sha256.json` records the files that Yarn built from that commit and lists the files that differ
from them.

The package is kept here so that an install needs neither another repository nor a build of it. It ships compiled
JavaScript, so the scripts and the development dependencies are left out of `package.json`.

The package version must change whenever the runtime changes, so that Yarn cannot reuse an older copy from its cache.

## Changes

`changes.patch` is the difference in the TypeScript sources. The tree that is read from a text does not change, except
in `0.23.0-misskey-maintain.4`.

- `0.23.0-misskey-maintain.2`: the end of a range is kept for each position passed, and the nodes are made only for the
  ranges that are used.
- `0.23.0-misskey-maintain.3`: only the syntax that can start at the current character is tried.
- `0.23.0-misskey-maintain.4`: a link without a host, as in `[a](https://...)`, is read as text, like in `mfm-js@0.25.0`.
- `0.23.0-misskey-maintain.5`: the end of the url of a link is kept too, because several marks can come before one url.

## Building

Check out `adba7ad3bfbd1779b46314f3eef52f301fd0d6c9` of `sim1222/mfm.js`, apply `changes.patch`, then run `npm ci --ignore-scripts && npx tsc` and copy `built` here. Without
the patch the result is the original package.
