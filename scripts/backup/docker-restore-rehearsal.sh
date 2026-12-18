#!/usr/bin/env bash
# QUARANTINED: this legacy Docker workflow can drop/create databases without 09DA ownership proof.
# Use the supported 09DA restore-rehearsal API and its disposable-database harness.
set -eu
echo "REFUSED: legacy Docker restore rehearsal is disabled; use the supported 09DA harness workflow." >&2
exit 78
