#!/bin/sh
# Dev/test stand-in for infra/ec2/files/work-status: the work user is signed in
# to claude and codex, but not to agy or GitHub (to exercise the split status).
here="$(dirname "$0")"
case "$1" in
  claude) exec "$here/fake-cli.mjs" auth status ;;
  codex)  exec "$here/fake-cli.mjs" login status ;;
  agy)    echo "Please sign in"; exit 1 ;;
  gh)     echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 1 ;;
  *) exit 64 ;;
esac
