#!/usr/bin/env bash
set -euo pipefail

# Maven arguments are data, including any shell metacharacters.
args="$INPUT_MAVEN_ARGS $INPUT_MAVEN_EXTRA_ARGS"
read -r -a goals <<< "${args//$'\n'/ }"
index_json='"serial"'
if [[ "$SPLIT_INDEX" != serial ]]; then
  [[ "$SPLIT_INDEX" =~ ^(0|[1-9][0-9]*)$ ]] || { echo "Invalid split index" >&2; exit 1; }
  shard="$SHARDS_DIR/shard-$SPLIT_INDEX.txt"
  failsafe="$SHARDS_DIR/failsafe-$SPLIT_INDEX.txt"
  [[ -s "$shard" ]] || { echo "Missing or empty shard $SPLIT_INDEX" >&2; exit 1; }
  echo "shard-file=$shard" >> "$GITHUB_OUTPUT"

  goals+=("-Dsurefire.includesFile=$shard")
  if [[ -f "$failsafe" ]]; then
    [[ -s "$failsafe" && "$APPLY_FAILSAFE" == true ]] || {
      echo "Missing or disabled Failsafe shard $SPLIT_INDEX" >&2
      exit 1
    }
    goals+=("-Dfailsafe.includesFile=$failsafe")
  elif [[ "$APPLY_FAILSAFE" == true ]]; then
    for goal in "${goals[@]}"; do
      case "$goal" in
        integration-test|post-integration-test|verify|install|deploy|failsafe:integration-test)
          echo "Pass the same maven-args to setup and execute for Failsafe." >&2
          exit 1 ;;
      esac
    done
  fi
  index_json="$SPLIT_INDEX"
fi

# Keep reports from an optional pre-built target out of this run's results.
shopt -s nullglob
for provider in surefire failsafe; do
  old=(target/"$provider"-reports/TEST-*.xml)
  if (( ${#old[@]} )); then
    backup=$(mktemp -d "${RESULTS_DIR%/*}/previous-$provider.XXXXXXXX")
    mv "${old[@]}" "$backup/"
  fi
done
start=$(node -p 'Date.now()')
status=0
mvn --batch-mode --no-transfer-progress "${goals[@]}" || status=$?
elapsed=$(( $(node -p 'Date.now()') - start ))

mkdir "$RESULTS_DIR"
count=0
for provider in surefire failsafe; do
  reports=(target/"$provider"-reports/TEST-*.xml)
  if (( ${#reports[@]} )); then
    mkdir -p "$RESULTS_DIR/$provider-reports"
    cp "${reports[@]}" "$RESULTS_DIR/$provider-reports/"
    count=$((count + ${#reports[@]}))
  fi
done
printf '{"index":%s,"exitCode":%s,"startedAtMs":%s,"elapsedMs":%s}\n' "$index_json" "$status" "$start" "$elapsed" > "$RESULTS_DIR/execution.json"
if (( count == 0 )); then
  echo "Shard $SPLIT_INDEX produced no JUnit reports" >&2
  exit 1
fi
# Failed tests can still produce valid reports for discovery. Keep Maven's
# original exit code if discovery also fails.
if [[ "$SPLIT_INDEX" != serial && -f "$SHARDS_DIR/manifest.json" ]]; then
  node "$(dirname "$0")/../scripts/discover.js" "$SHARDS_DIR/manifest.json" "$SPLIT_INDEX" "$RESULTS_DIR" || {
    if (( status == 0 )); then status=1; fi
  }
fi
exit "$status"
