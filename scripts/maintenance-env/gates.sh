#!/bin/sh
# Runs the steps of CI's Maintenance validation workflow inside the
# maintenance-env runner, in CI's order. Not covered here, so check them in CI:
# HTTPS federation (it starts containers and needs Docker), changed-line
# coverage (it merges federation coverage), the determinism jobs (run
# scripts/regression/determinism.mjs separately) and the Screen comparison
# workflow (screen-ab.yml).
#
#   docker compose -f scripts/maintenance-env/compose.yml exec runner sync-source
#   docker compose -f scripts/maintenance-env/compose.yml exec runner gates [step...]
#
# Steps: install harness typecheck build smoke roundtrip unit frontend regression-build
#        regression read-normal read-planner read-timezone read-app-timezone stream write screen
#        config-media-proxy config-object-storage config-redis-default-prefix cluster
# Pass step names to run a subset; the regression, matrix and cluster steps need
# regression-build, and build must run first whenever the sources changed.
# A failed install, build or regression-build stops the run; other failures are
# reported and the remaining steps still run. Exits non-zero if any step failed.
# Logs: /work/.maintenance-regression/gates/<step>.log
set -u
cd /work || exit 1

all='install harness typecheck build smoke roundtrip unit frontend regression-build regression read-normal read-planner read-timezone read-app-timezone stream write screen config-media-proxy config-object-storage config-redis-default-prefix cluster'
steps=${*:-$all}
logs=.maintenance-regression/gates
mkdir -p "$logs" .config
# CI's isolated fixture config, copied on every run as CI does.
cp .github/misskey/test.yml .config/default.yml
cp .github/misskey/test.yml .config/test.yml

# CI runs `git diff --exit-code` after installing and the harness tests, so a
# change to a tracked file fails it. /work mirrors the host checkout, uncommitted
# edits included, so compare against the diff at the start of this run instead.
# The container's root needs safe.directory for /work (owned by the host user);
# sync-source sets it too, but rebuilding the runner drops it.
git config --global --get-all safe.directory | grep -qx /work || git config --global --add safe.directory /work
tracked_state() {
	git diff --no-ext-diff
}
tracked_state > "$logs/tracked-before.txt" || { echo 'git failed in /work; run sync-source first'; exit 1; }

# Jest drops and synchronizes the fixture schema, so migrations need a fresh one.
reset_fixture_schema() {
	(cd packages/backend && node -e '
		const { Client } = require("pg");
		const client = new Client({ host: "127.0.0.1", port: 54312, user: "postgres", database: "test-misskey" });
		client.connect()
			.then(() => client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public"))
			.then(() => client.end())
			.catch(error => { console.error(error); process.exit(1); });
	')
}

run_step() {
	case $1 in
		install)
			node --test scripts/test/normalize-yarn-aliases.test.mjs &&
			node scripts/normalize-yarn-aliases.mjs --check &&
			yarn install --frozen-lockfile --non-interactive ;;
		harness)
			yarn test:regression:harness &&
			tracked_state > "$logs/tracked-after.txt" &&
			cmp -s "$logs/tracked-after.txt" "$logs/tracked-before.txt" || { echo 'harness failed, or install or the harness changed tracked files during this run'; return 1; } ;;
		typecheck) yarn typecheck:backend && yarn typecheck:frontend ;;
		build) yarn build && node scripts/regression/check-build-output.mjs ;;
		smoke) reset_fixture_schema && yarn migrate && yarn exec start-server-and-test start http://127.0.0.1:61812 'node scripts/maintenance-smoke.mjs' ;;
		roundtrip) node scripts/regression/schema-roundtrip.mjs ;;
		unit) node scripts/regression/unit-coverage.mjs ;;
		frontend) yarn test:frontend:inputs && yarn test:frontend:ui && yarn test:frontend:libraries && yarn test:frontend:security ;;
		regression-build) node scripts/regression/build.mjs ;;
		regression) node scripts/regression/run.mjs ;;
		read-normal) node scripts/regression/read-matrix.mjs --variant normal ;;
		read-planner) node scripts/regression/read-matrix.mjs --variant planner ;;
		read-timezone) node scripts/regression/read-matrix.mjs --variant timezone ;;
		read-app-timezone) node scripts/regression/read-matrix.mjs --variant app-timezone ;;
		stream) node scripts/regression/stream-matrix.mjs ;;
		write) node scripts/regression/write-matrix.mjs ;;
		screen) node scripts/regression/screen-matrix.mjs ;;
		config-media-proxy) node scripts/regression/config-variants.mjs --variant media-proxy ;;
		config-object-storage) node scripts/regression/config-variants.mjs --variant object-storage ;;
		config-redis-default-prefix) node scripts/regression/config-variants.mjs --variant redis-default-prefix ;;
		cluster) node scripts/regression/cluster-smoke.mjs ;;
		*) echo "unknown step: $1"; return 2 ;;
	esac
}

failed=''
for step in $steps; do
	start=$(date +%s)
	run_step "$step" > "$logs/$step.log" 2>&1
	code=$?
	echo "$step exit=$code ($(( $(date +%s) - start ))s)"
	[ "$code" -eq 0 ] && continue
	failed="$failed $step"
	grep -m1 -A3 -E 'AssertionError|Error:|error TS|failed|unknown step' "$logs/$step.log" | cut -c1-600
	case $step in install | build | regression-build) echo "stopping: later steps need $step"; break ;; esac
done

if [ -n "$failed" ]; then
	echo "failed:$failed (logs in /work/$logs)"
	exit 1
fi
echo 'all gates passed'
