# The egress gate for governed computer egress (infra/sandboxes/supervisor/src/governed-egress.ts).
# It runs on the host network with NET_ADMIN and does nothing on its own: the supervisor on the
# same host execs iptables in it to apply the rules its control plane grants.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
  && apt-get install -y --no-install-recommends iptables \
  && rm -rf /var/lib/apt/lists/*
LABEL rakazo.egressGate=true
CMD ["sleep", "infinity"]
