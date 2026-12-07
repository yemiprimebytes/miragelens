#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec ./env/bin/python server.py "$@"
