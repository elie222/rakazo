# The published computer image, for Cloudflare's linux/amd64 hosts. Cloudflare Containers cannot
# pull from ghcr.io, so the deploy copies it into the account's own registry. Pin a release tag or
# digest in production.
ARG COMPUTER_IMAGE=ghcr.io/elie222/rakazo/computer:edge
FROM --platform=linux/amd64 ${COMPUTER_IMAGE}
