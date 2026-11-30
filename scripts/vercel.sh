#!/usr/bin/env bash
# SEC-009E: Legacy Snaplet preview provisioning retired.
# BRT Scheduler development must use isolated synthetic data.
# Production database cloning is not authorized.
printf '%s\n' "Legacy preview provisioning is disabled." >&2
exit 1
