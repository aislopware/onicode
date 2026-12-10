#!/bin/bash
# What a job leaves outside _work would otherwise reach the next one.
find /tmp -mindepth 1 -maxdepth 1 -user runner -exec rm -rf {} + 2>/dev/null
exit 0
