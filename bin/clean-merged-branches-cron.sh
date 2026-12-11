#!/bin/sh
set -eu

usage() {
  printf '%s\n' 'Usage: clean-merged-branches-cron.sh [--exclude-repo DIR ...]'
  printf '%s\n' 'Runs the merged-worktree cleanup in apply mode with cron-formatted output.'
  printf '%s\n' 'Excluded repositories are left untouched and are reported in the output.'
}

if [ "$#" -eq 1 ] && { [ "$1" = '--help' ] || [ "$1" = '-h' ]; }; then
  usage
  exit 0
fi

validate_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --exclude-repo)
        if [ "$#" -lt 2 ] || [ -z "$2" ]; then
          printf '%s\n' 'clean-merged-branches-cron.sh: --exclude-repo requires an absolute directory path' >&2
          usage >&2
          return 2
        fi
        case "$2" in
          /*) ;;
          *)
            printf '%s\n' 'clean-merged-branches-cron.sh: --exclude-repo requires an absolute directory path' >&2
            usage >&2
            return 2
            ;;
        esac
        shift 2
        ;;
      *)
        printf 'clean-merged-branches-cron.sh: unexpected argument: %s\n' "$1" >&2
        usage >&2
        return 2
        ;;
    esac
  done
}

if ! validate_args "$@"; then
  exit 2
fi

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

exec "$root/bin/clean-merged-branches.sh" --apply --cron "$@"
