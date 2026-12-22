# The job service as a container: Node, git, the claude program and Pool Shark, run by a user who is not root.
# The service token comes from POOLSHARK_SERVICE_TOKEN and the Claude login from CLAUDE_CODE_OAUTH_TOKEN (both at run time).
# Mount a settings file at /etc/poolshark/config.json to list the repositories this machine serves (docker/config.json is the default).
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code
COPY package.json package-lock.json LICENSE README.md /opt/poolshark/
COPY src /opt/poolshark/src
RUN cd /opt/poolshark && rm -rf node_modules && npm install -g . \
 && mkdir -p /etc/poolshark /var/lib/poolshark /repos \
 && chown -R node:node /home/node /var/lib/poolshark /repos
COPY docker/config.json /etc/poolshark/config.json
USER node
ENV POOLSHARK_CONFIG=/etc/poolshark/config.json POOLSHARK_STATE_DIR=/var/lib/poolshark
EXPOSE 8000
# Healthy only when git and claude start and the state folder can be written (the service answers 503 otherwise).
HEALTHCHECK --interval=30s --timeout=15s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8000/health').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"
CMD ["poolshark", "serve"]
