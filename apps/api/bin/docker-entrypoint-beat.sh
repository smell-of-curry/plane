#!/bin/bash
set -e

python manage.py wait_for_db
# Wait for migrations
python manage.py wait_for_migrations
# Docker sends SIGTERM to PID 1. Let Celery receive it and close its scheduler.
exec celery -A plane beat -l info
