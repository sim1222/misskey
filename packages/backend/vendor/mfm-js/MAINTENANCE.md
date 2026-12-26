# mfm-js for the backend

This is `mfm-js@0.23.0`, with its MIT license. `upstream-sha256.json` records the files of the npm package (with LF
line endings) and lists the files that differ from them.

The client has its own copy in `packages/client/vendor/mfm-js`, because it also reads DLsite product codes. The backend
must not use that copy: it would add a node type to what the server reads and sends.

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

Check out `v0.23.0` of `misskey-dev/mfm.js`, apply `changes.patch`, then run `npm ci --ignore-scripts && npx tsc` and copy `built` here. Without
the patch the result is the original package.
