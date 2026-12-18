#!/bin/sh
set -eu

launcher=$0
case "$launcher" in
  /*) ;;
  *) launcher=$PWD/$launcher ;;
esac

# Resolve package-manager symlinks without relying on optional shell utilities.
if [ -L "$launcher" ]; then
  launcher=$(bun --env-file=/dev/null --eval '
    import { realpathSync } from "node:fs";
    process.stdout.write(realpathSync(process.argv[1]));
  ' -- "$launcher")
fi

# Bun 1.3.0 can ignore --no-env-file; an explicit empty file disables discovery.
exec bun --env-file=/dev/null "${launcher%/*}/cli.ts" "$@"
