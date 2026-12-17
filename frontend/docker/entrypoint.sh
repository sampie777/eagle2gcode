#!/bin/bash
set -e

# Start Bun API server on port 3001 in background
echo "Starting Bun FlatCAM backend on port 3001..."
PORT=3001 bun run /app/server/index.ts &
BUN_PID=$!

# Trap signals and forward to child processes
trap "kill -TERM \$BUN_PID \$NGINX_PID 2>/dev/null || true" TERM INT

# Start Nginx and monitor both processes
echo "Starting Nginx on port 80..."
nginx -g "daemon off;" &
NGINX_PID=$!

# Exit if either process dies so the container doesn't serve 502s indefinitely
wait -n $BUN_PID $NGINX_PID
EXIT_CODE=$?
echo "A background process exited (code=$EXIT_CODE); shutting down container..." >&2
kill -TERM $BUN_PID $NGINX_PID 2>/dev/null || true
wait || true
exit $EXIT_CODE
