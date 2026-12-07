#!/bin/sh
# Mirror the read-only checkout into /work, keeping installed dependencies,
# build outputs and regression reports that exist only inside the volume.
set -eu
rsync -a --delete \
	--exclude node_modules \
	--exclude /built \
	--exclude /packages/backend/built \
	--exclude /packages/sw/built \
	--exclude /.config/default.yml \
	--exclude /.config/test.yml \
	--exclude /.maintenance-regression \
	--exclude /.maintenance-federation \
	--exclude /.maintenance-frontend \
	--exclude /packages/backend/coverage \
	/src/ /work/
git config --global --get-all safe.directory | grep -qx /work || git config --global --add safe.directory /work
