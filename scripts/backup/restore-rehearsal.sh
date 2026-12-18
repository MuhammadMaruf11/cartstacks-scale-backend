#!/usr/bin/env bash
# QUARANTINED: this legacy workflow cannot prove harness ownership of its target.
# Use the supported 09DA restore-rehearsal API and its disposable-database harness.
set -eu
echo "REFUSED: legacy restore rehearsal is disabled; use the supported 09DA harness workflow." >&2
exit 78
